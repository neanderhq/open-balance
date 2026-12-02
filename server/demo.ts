import { randomUUID } from "node:crypto";
import type { Customer, InvoiceState } from "@/lib/contracts";
import type { Currency } from "@/lib/format";
import { access, type Actor } from "./auth";
import { logActivity, one, transaction } from "./db";
import { HttpError } from "./http";
import { invoiceAmounts } from "./validation";
import type { Snapshot } from "./documents";

type Sample = {
  customers: { name: string; email: string; address: string }[];
  invoices: { customer: number; description: string; units: number; unitPrice: string; currency: Currency;
    due: number; state: InvoiceState }[];
};

function relative(days: number) {
  const day = new Date();
  day.setUTCDate(day.getUTCDate() + days);
  return day.toISOString().slice(0,10);
}

export async function loadDemo(actor: Actor, workspaceId: string) {
  if (process.env.OPEN_BALANCE_DEMO !== "1") throw new HttpError(404, "Sample data is unavailable.");
  return await transaction(async client => {
    const workspace = await access(client, actor, workspaceId, true, true);
    const lock = await one<{ demo_loaded: boolean; next_invoice: number }>(client,
      "select demo_loaded,next_invoice from workspaces where id=$1 for update", [workspaceId]);
    if (lock.demo_loaded) return { loaded: true };
    const sample = await one<{ data: Sample }>(client, "select data from demo_catalog where version='v1'");
    if (!sample) throw new HttpError(503, "Run the fictional sample seed before loading examples.");
    const customers: Customer[] = [];
    for (const record of sample.data.customers) {
      customers.push(await one<Customer>(client, "insert into customers(workspace_id,name,billing_email,billing_address) " +
        "values ($1,$2,$3,$4) returning id,name,billing_email,billing_address", [workspaceId,record.name,record.email,record.address]));
    }
    let number = lock.next_invoice;
    for (const row of sample.data.invoices) {
      const customer = customers[row.customer];
      const issueDate = relative(row.due - 30);
      const dueDate = relative(row.due);
      const lines = [{ description: row.description, quantity: row.units, unitPrice: row.unitPrice }];
      const { lines: calculated, total } = invoiceAmounts({ customerId: customer.id, currency: row.currency, issueDate, dueDate, lines, notes: "" });
      const status = row.state;
      const issued = status !== "Draft";
      const ref = issued ? number++ : null;
      const snapshot: Snapshot | null = ref ? { seller:workspace.name, replyTo:workspace.billing_email, customer:customer.name,
        recipient:customer.billing_email,address:customer.billing_address,currency:row.currency,issueDate,dueDate,lines:calculated,total,notes:"",number:ref } : null;
      const issuedAt = issued ? issueDate + "T12:00:00Z" : null;
      const id = randomUUID();
      await client.query("insert into invoices(workspace_id,id,creation_key,creation_hash,customer_id,number," +
        "issue_date,due_date,currency,total_minor,lines,snapshot,finalized_at,sent_at,demo) " +
        "values ($1,$2,$2,'demo',$3,$4,$5,$6,$7,$8,$9,$10,$11,$11,true)",
        [workspaceId,id,customer.id,ref,issueDate,dueDate,row.currency,total,JSON.stringify(calculated),snapshot && JSON.stringify(snapshot),issuedAt]);
      await logActivity(client, workspaceId, id, "sample-loaded", null);
      if (status === "Paid") {
        await client.query("insert into payments(workspace_id,invoice_id,paid_on,method,reference,uid) values ($1,$2,$3,'Bank transfer',$4,$5)",
          [workspaceId,id,relative(row.due + 1),"Fictional bank reference " + ref,actor.uid]);
      }
    }
    await client.query("update workspaces set demo_loaded=true,next_invoice=$2 where id=$1", [workspaceId,number]);
    return { loaded: true };
  });
}
