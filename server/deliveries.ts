import type { PoolClient } from "pg";
import { dateLabel, money, reference } from "@/lib/format";
import { allowRecipient } from "./config";
import { database, logActivity, one, transaction } from "./db";
import { ensurePdf, type Snapshot } from "./documents";
import { composeMail, enqueue, readPayload, submitMail, type Outbound } from "./mail";

type InvoiceRow = { snapshot: Snapshot; sent_at: Date | null; paid: boolean; reminders_enabled: boolean; reminder_days: number[] };

export function invoiceMail(snapshot: Snapshot, reminder = false) {
  const ref = reference(snapshot.number);
  const sender = snapshot.seller;
  return composeMail({
    recipient: snapshot.recipient,
    replyTo: snapshot.replyTo,
    subject: reminder ? "Overdue invoice " + ref + " · " + sender : "Invoice " + ref + " · " + sender,
    preview: reminder ? "Payment is overdue. The invoice is attached." : "Your itemized invoice is attached.",
    heading: reminder ? "Payment reminder" : "Your invoice is ready",
    paragraphs: [
      "Hello " + snapshot.customer + ",",
      reminder ? sender + " has an outstanding invoice for your attention." : sender + " has issued the attached invoice.",
    ],
    facts: [["Invoice", ref], ["Amount", money(snapshot.total, snapshot.currency)], ["Due date", dateLabel(snapshot.dueDate)]],
    footer: "This message was sent for " + sender + " using Neander Invoicing & Collections. Reply to this email with a billing question.",
  });
}

async function claim(id?: string, mailClass?: "account" | "workspace") {
  const db = database();
  return await one<Outbound>(db, "with candidate as (" +
    "select id from outbox where state='queued' and available_at<=now() and (expires_at is null or expires_at>now()) " +
    "and ($1::uuid is null or id=$1) and ($2::boolean is null or (workspace_id is null)=$2) " +
    "order by (workspace_id is null) desc,available_at,created_at,id limit 1 for update skip locked" +
    ") update outbox o set state='processing',attempts=attempts+1,claimed_at=now() from candidate c where o.id=c.id returning o.*",
    [id ?? null, mailClass === undefined ? null : mailClass === "account"]);
}

async function transitionClaim(row: Outbound, state: "cancelled" | "rejected" | "queued" | "unknown",
  from: "processing" | "submitting" = "processing") {
  await database().query("update outbox set state=$3,available_at=" +
    "case when $3='queued' then now()+make_interval(secs=>30*attempts) else available_at end " +
    "where id=$1 and attempts=$2 and state=$4", [row.id, row.attempts, state, from]);
}

async function reserveSubmission(row: Outbound) {
  // Commit the debit before calling SES, even if recording its response later fails.
  const current = await one<{ state: string }>(database(), `with claim as materialized (
    select id, workspace_id, initiator_uid from outbox where id=$1 and attempts=$2 and state='processing' for update
  ), budget as materialized (
    select id, reserve_mail_budget('dispatch',workspace_id,initiator_uid) as allowed from claim
  )
  update outbox o set state=case when budget.allowed then 'submitting' else 'queued' end,
    attempts=case when budget.allowed then o.attempts else o.attempts-1 end,
    available_at=case when budget.allowed then o.available_at else now()+interval '1 minute' end,
    claimed_at=case when budget.allowed then now() else null end
  from budget where o.id=budget.id returning o.state`, [row.id, row.attempts]);
  return current?.state === "submitting";
}

function rejectedByProvider(error: unknown) {
  const failure = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  const status = failure?.$metadata?.httpStatusCode;
  if (status === 429) return "temporary";
  if (status === 400 || status === 403 || status === 404) return "rejected";
  return "unknown";
}

async function lockInvoice(client: PoolClient, row: Outbound) {
  if (!row.invoice_id) return undefined;
  // Fetch payment in a second statement after the lock. A SELECT that waited
  // for a settlement may still have taken its snapshot before it committed.
  const invoice = await one<{ sent_at: Date | null }>(client,
    "select sent_at from invoices where workspace_id=$1 and id=$2 for update", [row.workspace_id, row.invoice_id]);
  if (!invoice) return undefined;
  return await one<InvoiceRow>(client, "select i.snapshot,i.sent_at,w.reminders_enabled,w.reminder_days," +
    "exists(select 1 from payments p where p.workspace_id=i.workspace_id and p.invoice_id=i.id) as paid " +
    "from invoices i join workspaces w on w.id=i.workspace_id where i.workspace_id=$1 and i.id=$2",
    [row.workspace_id, row.invoice_id]);
}

async function finish(client: PoolClient, row: Outbound, state: string, messageId?: string) {
  await client.query("update outbox set state=$2,provider_id=$3," +
    "available_at=case when $2='queued' then now()+make_interval(secs=>30*attempts) else available_at end," +
    "accepted_at=case when $2='accepted' then now() else null end where id=$1", [row.id, state, messageId ?? null]);
  if (row.invoice_id && row.workspace_id && !["queued", "cancelled"].includes(state)) {
    await logActivity(client, row.workspace_id, row.invoice_id, row.kind + "-" + state, null,
      row.offset_days === null ? undefined : "Day " + row.offset_days + " after due date");
  }
}

async function sendClaim(row: Outbound) {
  let attachment: { name: string; bytes: Buffer } | undefined;
  let mail;
  try {
    mail = readPayload(row.payload);
    if (!allowRecipient(mail.recipient)) {
      await transitionClaim(row, "cancelled");
      return;
    }
    if (row.invoice_id && row.workspace_id) {
      const invoice = await one<{ snapshot: Snapshot }>(database(), "select snapshot from invoices where workspace_id=$1 and id=$2",
        [row.workspace_id, row.invoice_id]);
      if (!invoice) {
        await transitionClaim(row, "cancelled");
        return;
      }
      const bytes = await ensurePdf(row.workspace_id, row.invoice_id, invoice.snapshot);
      attachment = { name: reference(invoice.snapshot.number) + ".pdf", bytes };
    }
  } catch (error) {
    const cause = error as { name?: string; code?: string | number };
    console.error("Open Balance mail preparation failed", cause?.name ?? "Error", cause?.code ?? "");
    await transitionClaim(row, row.attempts < 4 ? "queued" : "rejected");
    return;
  }
  if (!(await reserveSubmission(row))) return;
  let submissionStarted = false;
  try {
    await transaction(async client => {
      // Keep policy stable from the final eligibility read through submission.
      if (row.kind === "reminder" && row.workspace_id) {
        await client.query("select id from workspaces where id=$1 for share", [row.workspace_id]);
      }
      const invoice = await lockInvoice(client, row);
      const invite = row.invite_id ? await one(client,
        "select id from invites where id=$1 and revoked_at is null and used_at is null and expires_at>now() for share",
        [row.invite_id]) : undefined;
      const current = await one<{ state: string; attempts: number; valid: boolean }>(client,
        "select state,attempts,(expires_at is null or expires_at>now()) as valid from outbox where id=$1 for update", [row.id]);
      if (current?.state !== "submitting" || current.attempts !== row.attempts) return;
      const reminderEligible = invoice?.sent_at && !invoice.paid && invoice.reminders_enabled &&
        invoice.reminder_days.includes(row.offset_days ?? 0);
      if (!current.valid || (row.kind === "invite" && !invite) || (row.kind === "invoice" && !invoice) ||
          (row.kind === "reminder" && !reminderEligible)) {
        await finish(client, row, "cancelled");
        return;
      }

      let providerId: string;
      try {
        submissionStarted = true;
        providerId = await submitMail(mail, attachment);
      } catch (error) {
        const outcome = rejectedByProvider(error);
        const state = outcome === "temporary" && row.attempts < 4 ? "queued" :
          outcome === "unknown" ? "unknown" : "rejected";
        await finish(client, row, state);
        return;
      }
      if (row.kind === "invoice") {
        await client.query("update invoices set sent_at=now() where workspace_id=$1 and id=$2 and sent_at is null",
          [row.workspace_id, row.invoice_id]);
      }
      await finish(client, row, "accepted", providerId);
    });
  } catch {
    // Once submission starts, a connection loss may follow provider acceptance.
    // The attempt and state guards preserve any committed outcome.
    await transitionClaim(row, submissionStarted ? "unknown" : row.attempts < 4 ? "queued" : "rejected", "submitting");
  }
}

export async function dispatch(id?: string) {
  const row = await claim(id);
  if (row) await sendClaim(row);
}

type ReminderCandidate = { workspace_id: string; id: string };
type Eligible = ReminderCandidate & { offset: number; snapshot: Snapshot; initiator_uid: string };
const eligibleReminderInvoices =
    "from invoices i join workspaces w on w.id=i.workspace_id " +
    "cross join lateral (select max(days) as offset from unnest(w.reminder_days) as days " +
      "where i.due_date+days<=current_date) o " +
    "where i.sent_at is not null and not i.demo and w.reminders_enabled and o.offset is not null " +
    "and i.sent_at <= now()-interval '30 seconds' " +
    "and (i.reminder_retry_at is null or i.reminder_retry_at<=now()) " +
    "and not exists(select 1 from payments p where p.workspace_id=i.workspace_id and p.invoice_id=i.id) " +
    "and not exists(select 1 from outbox x where x.workspace_id=i.workspace_id and x.invoice_id=i.id " +
      "and x.kind='reminder' and (x.offset_days>=o.offset or x.state in ('queued','processing','submitting','unknown'))) ";

async function queueReminders() {
  // Take each workspace's oldest eligible invoice before any workspace's second.
  const { rows } = await database().query<ReminderCandidate>(
    "select i.workspace_id,i.id " + eligibleReminderInvoices +
    "order by row_number() over (partition by i.workspace_id order by i.due_date,i.id),i.due_date,i.id limit 40");
  for (const candidate of rows) {
    // Release admission counters per invoice. Concurrent requests may need
    // the same account counter in a different workspace.
    await transaction(async client => {
      const keys = [candidate.workspace_id, candidate.id];
      const locked = await one(client, "select id from invoices where workspace_id=$1 and id=$2 for update skip locked", keys);
      if (!locked) return;
      const invoice = await one<Eligible>(client,
        "select i.workspace_id,i.id,i.snapshot,o.offset,coalesce(i.issued_by,w.created_by) as initiator_uid " +
        eligibleReminderInvoices + "and i.workspace_id=$1 and i.id=$2", keys);
      if (!invoice || !allowRecipient(invoice.snapshot.recipient)) return;
      const queued = await enqueue(client, { key: "reminder:" + invoice.workspace_id + ":" + invoice.id + ":" + invoice.offset,
        kind: "reminder", workspaceId: invoice.workspace_id, initiatorUid: invoice.initiator_uid, invoiceId: invoice.id,
        offset: invoice.offset, mail: invoiceMail(invoice.snapshot, true) });
      if (queued) {
        await logActivity(client, invoice.workspace_id, invoice.id, "reminder-queued", null, "Day " + invoice.offset + " after due date");
      } else {
        // Wait before retrying admission for this invoice.
        await client.query("update invoices set reminder_retry_at=now()+interval '5 minutes' where workspace_id=$1 and id=$2", keys);
      }
    });
  }
}

export async function runScheduler() {
  const db = database();
  // Processing only reads or prepares data. Submitting may have reached SES.
  await db.query("update outbox set state=case when attempts>=4 then 'rejected' else 'queued' end, available_at=now() " +
    "where state='processing' and claimed_at<now()-interval '5 minutes'");
  await db.query("update outbox set state='unknown' where state='submitting' and claimed_at<now()-interval '5 minutes'");
  await db.query("update outbox set state='cancelled' where state in ('queued','processing') and expires_at<=now()");
  await queueReminders();
  // Reserve a claim for each class, then let either class use the remaining slots.
  const reserved = (await Promise.all([claim(undefined, "account"), claim(undefined, "workspace")]))
    .filter(row => row !== undefined);
  await Promise.all([
    ...reserved.map(sendClaim),
    ...Array.from({ length: 4 - reserved.length }, () => dispatch()),
  ]);
}
