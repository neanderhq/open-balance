import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import type { Customer, Invoice } from "@/lib/contracts";
import { decimal, reference } from "@/lib/format";
import { access, type Actor } from "./auth";
import { requireRecipient } from "./config";
import { database, logActivity, one, transaction } from "./db";
import { dispatch, invoiceMail } from "./deliveries";
import { ensurePdf, type Snapshot } from "./documents";
import { HttpError, privateHeaders } from "./http";
import { enqueue } from "./mail";
import { requireAdmission } from "./mail-limits";
import { ensureSchedule } from "./scheduler";
import { createInvoice, customerInput, invoiceAmounts, paymentInput, policyInput, updateInvoice, type InvoiceInput, workspaceInput } from "./validation";

const invoiceSelect = "select i.id,i.customer_id,i.number,i.issue_date::text,i.due_date::text,i.currency," +
  "i.total_minor,i.lines,i.notes,i.version,i.demo,i.sent_at," +
  "coalesce(i.snapshot->>'customer',c.name) as customer,coalesce(i.snapshot->>'recipient',c.billing_email) as recipient," +
  "case when p.invoice_id is not null then 'Paid' when i.sent_at is null then 'Draft' " +
  "when i.due_date < (now() at time zone 'UTC')::date then 'Overdue' else 'Sent' end as status," +
  "delivery.state as delivery,p.paid_on::text,p.method as payment_method,p.reference as payment_reference," +
  "case when p.invoice_id is null and i.sent_at is not null and w.reminders_enabled and not i.demo " +
  "then (i.due_date+(select min(n) from unnest(w.reminder_days) as n where n>coalesce(" +
    "(select max(x.offset_days) from outbox x where x.workspace_id=i.workspace_id and x.invoice_id=i.id " +
    "and x.kind='reminder'),0)))::text end as next_reminder " +
  "from invoices i join customers c on c.workspace_id=i.workspace_id and c.id=i.customer_id " +
  "join workspaces w on w.id=i.workspace_id " +
  "left join payments p on p.workspace_id=i.workspace_id and p.invoice_id=i.id " +
  "left join outbox delivery on delivery.workspace_id=i.workspace_id and delivery.invoice_id=i.id and delivery.kind='invoice' ";

export async function getWorkspace(actor: Actor, workspaceId: string) {
  return await transaction(async client => {
    const workspace = await access(client, actor, workspaceId, false, true);
    const invoices = await client.query<Invoice>(invoiceSelect + "where i.workspace_id=$1 order by i.created_at desc,i.number desc", [workspaceId]);
    const customers = await client.query<Customer>("select id,name,billing_email,billing_address from customers where workspace_id=$1 order by name,id", [workspaceId]);
    return { workspace, invoices: invoices.rows, customers: customers.rows };
  });
}

export async function updateWorkspace(actor: Actor, workspaceId: string, raw: unknown) {
  const data = workspaceInput.parse(raw);
  await transaction(async client => {
    await access(client, actor, workspaceId, true, true);
    await client.query("update workspaces set name=$2,billing_email=$3 where id=$1", [workspaceId, data.name, data.billingEmail]);
    await logActivity(client, workspaceId, null, "billing-settings-updated", actor.email);
  });
  return { saved: true };
}

export async function saveCustomer(actor: Actor, workspaceId: string, raw: unknown, customerId?: string) {
  const data = customerInput.parse(raw);
  return await transaction(async client => {
    await access(client, actor, workspaceId, false, true);
    const inputs = [workspaceId, data.name, data.billingEmail, data.billingAddress];
    const result = customerId
      ? await one<{ id: string }>(client, "update customers set name=$2,billing_email=$3,billing_address=$4 where workspace_id=$1 and id=$5 returning id", [...inputs,customerId])
      : await one<{ id: string }>(client, "insert into customers(workspace_id,name,billing_email,billing_address) values ($1,$2,$3,$4) returning id", inputs);
    if (!result) throw new HttpError(404, "Customer unavailable.");
    await logActivity(client, workspaceId, null, customerId ? "customer-updated" : "customer-created", actor.email, data.name);
    return result;
  });
}

async function customerExists(client: PoolClient, workspaceId: string, id: string) {
  const result = await one(client, "select id from customers where workspace_id=$1 and id=$2", [workspaceId, id]);
  if (!result) throw new HttpError(404, "Select an available customer.");
}

async function draftInputs(client: PoolClient, workspaceId: string, data: InvoiceInput) {
  await customerExists(client, workspaceId, data.customerId);
  const { lines, total } = invoiceAmounts(data);
  return [workspaceId, data.customerId, data.issueDate, data.dueDate, data.currency, total, JSON.stringify(lines), data.notes];
}

export async function saveDraft(actor: Actor, workspaceId: string, raw: unknown) {
  const data = createInvoice.parse(raw);
  const hash = createHash("sha256").update(JSON.stringify(data)).digest("hex");
  return await transaction(async client => {
    await access(client, actor, workspaceId, false, true);
    const values = await draftInputs(client, workspaceId, data);
    const draft = await one<{ id: string }>(client,
      "insert into invoices(workspace_id,customer_id,issue_date,due_date,currency,total_minor,lines,notes,creation_key,creation_hash) " +
      "values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) on conflict(workspace_id,creation_key) do nothing returning id", [...values, data.key, hash]);
    if (draft) {
      await logActivity(client, workspaceId, draft.id, "draft-created", actor.email);
      return draft;
    }
    const existing = await one<{ id: string; creation_hash: string }>(client,
      "select id,creation_hash from invoices where workspace_id=$1 and creation_key=$2", [workspaceId, data.key]);
    if (existing?.creation_hash !== hash) throw new HttpError(409, "This request already saved a different draft. Refresh the invoice list.");
    return { id: existing.id };
  });
}

export async function editDraft(actor: Actor, workspaceId: string, invoiceId: string, raw: unknown) {
  const data = updateInvoice.parse(raw);
  return await transaction(async client => {
    await access(client, actor, workspaceId, false, true);
    const values = await draftInputs(client, workspaceId, data);
    const edited = await one<{ id: string }>(client,
      "update invoices set customer_id=$2,issue_date=$3,due_date=$4,currency=$5,total_minor=$6,lines=$7,notes=$8,version=version+1 " +
      "where workspace_id=$1 and id=$9 and version=$10 and number is null returning id", [...values,invoiceId,data.version]);
    if (!edited) {
      const current = await one(client, "select id from invoices where workspace_id=$1 and id=$2", [workspaceId, invoiceId]);
      if (!current) throw new HttpError(404, "Invoice unavailable.");
      throw new HttpError(409, "The draft has changed or was issued. Reopen it to see the current version.");
    }
    await logActivity(client, workspaceId, invoiceId, "draft-updated", actor.email);
    return edited;
  });
}

export async function invoiceDetail(actor: Actor, workspaceId: string, id: string) {
  return await transaction(async client => {
    await access(client, actor, workspaceId, false, true);
    const invoice = await one<Invoice>(client, invoiceSelect + "where i.workspace_id=$1 and i.id=$2", [workspaceId, id]);
    if (!invoice) throw new HttpError(404, "Invoice unavailable.");
    const activity = await client.query("select id,kind,actor,detail,created_at from activity " +
      "where workspace_id=$1 and invoice_id=$2 order by id desc", [workspaceId,id]);
    const reminders = await client.query("select id,state,offset_days,accepted_at,created_at from outbox " +
      "where workspace_id=$1 and invoice_id=$2 and kind='reminder' order by offset_days desc", [workspaceId,id]);
    return { invoice, activity: activity.rows, reminders: reminders.rows };
  });
}

type Issuable = Pick<Invoice, "id" | "number" | "version" | "customer" | "recipient" | "issue_date" | "due_date" | "currency" | "total_minor" | "lines" | "notes" | "demo"> & { billing_address: string };

export async function issueInvoice(actor: Actor, workspaceId: string, invoiceId: string, version: number, recipient: string) {
  const deliveryId = await transaction(async client => {
    const workspace = await access(client, actor, workspaceId, false, true);
    const selectIssuable = "select i.id,i.number,i.version,i.issue_date::text,i.due_date::text,i.currency,i.total_minor,i.lines,i.notes,i.demo," +
      "c.name as customer,c.billing_email as recipient,c.billing_address from invoices i join customers c on " +
      "c.workspace_id=i.workspace_id and c.id=i.customer_id where i.workspace_id=$1 and i.id=$2";
    let invoice = await one<Issuable>(client, selectIssuable, [workspaceId, invoiceId]);
    if (invoice && invoice.number === null && !invoice.demo) {
      // Draft issuance takes the counter lock first, matching the reminder worker's order.
      await client.query("select id from workspaces where id=$1 for no key update", [workspaceId]);
      invoice = await one<Issuable>(client, selectIssuable + " for update of i", [workspaceId, invoiceId]);
    }
    if (!invoice) throw new HttpError(404, "Invoice unavailable.");
    if (invoice.demo) throw new HttpError(409, "Sample invoices cannot be emailed. Create a new invoice for testing.");

    if (invoice.number !== null) {
      const existing = await one<{ id: string }>(client, "select id from outbox where workspace_id=$1 and invoice_id=$2 and kind='invoice'", [workspaceId, invoiceId]);
      return existing?.id;
    }
    if (invoice.version !== version || invoice.recipient !== recipient) throw new HttpError(409, "The draft or billing contact changed. Reopen it and review before sending.");
    requireRecipient(invoice.recipient);
    await requireAdmission(client, workspaceId, actor.uid);
    const counter = await one<{ number: number }>(client,
      "update workspaces set next_invoice=next_invoice+1 where id=$1 returning next_invoice-1 as number", [workspaceId]);
    const snapshot: Snapshot = { seller: workspace.name, replyTo: workspace.billing_email, customer: invoice.customer, recipient: invoice.recipient,
      address: invoice.billing_address, issueDate: invoice.issue_date, dueDate: invoice.due_date, currency: invoice.currency, total: invoice.total_minor,
      lines: invoice.lines, notes: invoice.notes, number: counter.number };
    await client.query("update invoices set number=$3,snapshot=$4,finalized_at=now(),version=version+1,issued_by=$5 where workspace_id=$1 and id=$2",
      [workspaceId,invoiceId,counter.number,JSON.stringify(snapshot),actor.uid]);
    await logActivity(client, workspaceId, invoiceId, "invoice-queued", actor.email, "Delivery to " + invoice.recipient);
    return await enqueue(client, { key: "invoice:" + workspaceId + ":" + invoiceId, kind: "invoice", workspaceId, initiatorUid: actor.uid, invoiceId, mail: invoiceMail(snapshot) });
  });
  if (deliveryId) await dispatch(deliveryId);
  return await invoiceDetail(actor, workspaceId, invoiceId);
}

export async function retryInvoice(actor: Actor, workspaceId: string, invoiceId: string) {
  const id = await transaction(async client => {
    await access(client, actor, workspaceId, false, true);
    const invoice = await one<{ id: string }>(client, "select id from invoices where workspace_id=$1 and id=$2 for update", [workspaceId,invoiceId]);
    if (!invoice) throw new HttpError(404, "Invoice unavailable.");
    const row = await one<{ id: string }>(client, "update outbox set state='queued',available_at=now(),attempts=0,initiator_uid=$3 " +
      "where workspace_id=$1 and invoice_id=$2 and kind='invoice' and state='rejected' returning id", [workspaceId,invoiceId,actor.uid]);
    if (!row) throw new HttpError(409, "Only a confirmed rejection can be retried.");
    await requireAdmission(client, workspaceId, actor.uid);
    await logActivity(client, workspaceId, invoiceId, "invoice-retry", actor.email);
    return row.id;
  });
  await dispatch(id);
  return await invoiceDetail(actor, workspaceId, invoiceId);
}

export async function recordPayment(actor: Actor, workspaceId: string, invoiceId: string, raw: unknown) {
  const data = paymentInput.parse(raw);
  if (data.paidOn > new Date().toISOString().slice(0,10)) throw new HttpError(400, "Payment date cannot be in the future.");
  await transaction(async client => {
    await access(client, actor, workspaceId, false, true);
    const invoice = await one<{ sent_at: Date | null; issue_date: string }>(client,
      "select sent_at,issue_date::text from invoices where workspace_id=$1 and id=$2 for update", [workspaceId,invoiceId]);
    if (!invoice) throw new HttpError(404, "Invoice unavailable.");
    if (!invoice.sent_at) throw new HttpError(409, "Issue the invoice before recording payment.");
    if (data.paidOn < invoice.issue_date) throw new HttpError(400, "Payment date cannot be before the issue date.");
    const prior = await one<{ paid_on: string; method: string; reference: string }>(client,
      "select paid_on::text,method,reference from payments where workspace_id=$1 and invoice_id=$2", [workspaceId,invoiceId]);
    if (prior) {
      if (prior.paid_on === data.paidOn && prior.method === data.method && prior.reference === data.reference) return;
      throw new HttpError(409, "This invoice already has a recorded settlement.");
    }
    await client.query("insert into payments(workspace_id,invoice_id,paid_on,method,reference,uid) values ($1,$2,$3,$4,$5,$6)",
      [workspaceId,invoiceId,data.paidOn,data.method,data.reference,actor.uid]);
    await client.query("update outbox set state='cancelled' where workspace_id=$1 and invoice_id=$2 " +
      "and kind='reminder' and state in ('queued','processing','submitting')", [workspaceId,invoiceId]);
    await logActivity(client, workspaceId, invoiceId, "payment-recorded", actor.email, data.method + " · " + data.reference);
  });
  return await invoiceDetail(actor, workspaceId, invoiceId);
}

export async function saveReminderPolicy(actor: Actor, workspaceId: string, raw: unknown) {
  const data = policyInput.parse(raw);
  await access(database(), actor, workspaceId, true);
  if (data.enabled) {
    try {
      await ensureSchedule();
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(503, "The scheduler could not be configured. Your old settings are still active.");
    }
  }
  await transaction(async client => {
    await access(client, actor, workspaceId, true, true);
    const days = data.days.sort((left,right) => left - right);
    await client.query("update workspaces set reminder_days=$2,reminders_enabled=$3 where id=$1", [workspaceId,days,data.enabled]);
    await client.query("update outbox set state='cancelled' where workspace_id=$1 and kind='reminder' and state in ('queued','processing') " +
      "and (not $2::boolean or not offset_days=any($3::int[]))", [workspaceId,data.enabled,days]);
    await logActivity(client, workspaceId, null, "reminder-policy-updated", actor.email, data.enabled ? "Days " + days.join(", ") : "Disabled");
  });
  return { saved: true };
}

export async function downloadPdf(actor: Actor, workspaceId: string, id: string) {
  const snapshot = await transaction(async client => {
    await access(client, actor, workspaceId, false, true);
    const record = await one<{ snapshot: Snapshot | null }>(client, "select snapshot from invoices where workspace_id=$1 and id=$2", [workspaceId,id]);
    if (!record?.snapshot) throw new HttpError(404, "Invoice PDF unavailable.");
    return record.snapshot;
  });
  const bytes = await ensurePdf(workspaceId, id, snapshot);
  return new Response(new Uint8Array(bytes), { headers: { ...privateHeaders, "Content-Type": "application/pdf",
    "Content-Disposition": 'attachment; filename="' + reference(snapshot.number) + '.pdf"' } });
}

function csvCell(value: string) {
  const safe = /^[\s\uFEFF]*[+=@\-\t\r\n]/u.test(value) ? "'" + value : value;
  return '"' + safe.replaceAll('"', '""') + '"';
}
export async function exportCsv(actor: Actor, workspaceId: string, type: "invoices" | "payments") {
  const rows = await transaction(async client => {
    await access(client, actor, workspaceId, false, true);
    return (await client.query<Invoice>(invoiceSelect + "where i.workspace_id=$1 and " +
      (type === "payments" ? "p.invoice_id is not null" : "i.sent_at is not null") + " order by i.number", [workspaceId])).rows;
  });
  const heading = type === "invoices"
    ? ["Invoice", "Customer", "Issue date", "Due date", "Currency", "Amount", "Status"]
    : ["Invoice", "Customer", "Payment date", "Currency", "Amount", "Method", "Payment reference"];
  const lines = rows.map(item => type === "invoices"
    ? [reference(item.number), item.customer, item.issue_date, item.due_date, item.currency, decimal(item.total_minor,item.currency), item.status]
    : [reference(item.number), item.customer, item.paid_on!, item.currency, decimal(item.total_minor,item.currency), item.payment_method!, item.payment_reference!]);
  const value = [heading, ...lines].map(line => line.map(csvCell).join(",")).join("\r\n") + "\r\n";
  return new Response(value, { headers: { ...privateHeaders, "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": 'attachment; filename="' + type + '.csv"' } });
}
