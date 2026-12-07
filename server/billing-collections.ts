import type { PoolClient } from "pg";
import type { Customer, Invoice } from "@/lib/contracts";
import { decimal, reference } from "@/lib/format";

const pageSize = 100;
const csvBatchSize = 100;

export type CollectionCursors = { invoice: string | null; customer: [string, string] | null };

export const invoiceSelect = "select i.id,i.customer_id,i.number,i.issue_date::text,i.due_date::text,i.currency," +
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

export async function readCollections(client: PoolClient, workspaceId: string, cursors: CollectionCursors) {
  const invoices = (await client.query<Invoice>(invoiceSelect +
    "where i.workspace_id=$1 and ($2::uuid is null or (i.created_at,i.id)<" +
    "(select created_at,id from invoices where workspace_id=$1 and id=$2)) " +
    "order by i.created_at desc,i.id desc limit $3", [workspaceId, cursors.invoice, pageSize + 1])).rows;
  const [name, id] = cursors.customer ?? [null, null];
  const customers = (await client.query<Customer>(
    "select id,name,billing_email,billing_address from customers where workspace_id=$1 " +
    "and ($3::uuid is null or (name,id)>($2,$3)) order by name,id limit $4",
    [workspaceId, name, id, pageSize + 1])).rows;
  const lastCustomer = customers[pageSize - 1];
  return {
    invoices: invoices.slice(0, pageSize),
    customers: customers.slice(0, pageSize),
    invoiceCursor: invoices.length > pageSize ? invoices[pageSize - 1].id : null,
    customerCursor: customers.length > pageSize ? JSON.stringify([lastCustomer.name, lastCustomer.id]) : null,
  };
}

type CsvType = "invoices" | "payments";
type CsvRow = Pick<Invoice, "customer" | "currency" | "total_minor"> & { number: number };
type InvoiceCsvRow = CsvRow & Pick<Invoice, "issue_date" | "due_date" | "status">;
type PaymentCsvRow = CsvRow & { paid_on: string; method: string; reference: string };

export async function readCsvBatch(client: PoolClient, workspaceId: string, type: CsvType, after: number, through: number) {
  const columns = type === "invoices"
    ? "i.issue_date::text,i.due_date::text,case when p.invoice_id is not null then 'Paid' " +
      "when i.due_date < (now() at time zone 'UTC')::date then 'Overdue' else 'Sent' end as status"
    : "p.paid_on::text,p.method,p.reference";
  return (await client.query<InvoiceCsvRow | PaymentCsvRow>(
    "select i.number,coalesce(i.snapshot->>'customer',c.name) as customer,i.currency,i.total_minor," + columns +
    " from invoices i join customers c on c.workspace_id=i.workspace_id and c.id=i.customer_id " +
    (type === "invoices" ? "left join" : "join") + " payments p on p.workspace_id=i.workspace_id and p.invoice_id=i.id " +
    "where i.workspace_id=$1 and i.number>$2 and i.number<=$3 " +
    (type === "invoices" ? "and i.sent_at is not null " : "") +
    "order by i.number limit $4", [workspaceId, after, through, csvBatchSize])).rows;
}

function csvCell(value: string) {
  const safe = /^[\s\uFEFF]*[+=@\-\t\r\n]/u.test(value) ? "'" + value : value;
  return '"' + safe.replaceAll('"', '""') + '"';
}

export function streamCsv(type: CsvType, first: (InvoiceCsvRow | PaymentCsvRow)[],
  next: (after: number) => Promise<(InvoiceCsvRow | PaymentCsvRow)[]>) {
  const heading = type === "invoices"
    ? ["Invoice", "Customer", "Issue date", "Due date", "Currency", "Amount", "Status"]
    : ["Invoice", "Customer", "Payment date", "Currency", "Amount", "Method", "Payment reference"];
  const encoder = new TextEncoder();
  const line = (cells: string[]) => cells.map(csvCell).join(",") + "\r\n";
  let firstBatch: typeof first | undefined = first;
  let after = 0;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(line(heading)));
    },
    async pull(controller) {
      const rows = firstBatch ?? await next(after);
      firstBatch = undefined;
      if (rows.length) {
        after = rows[rows.length - 1].number;
        controller.enqueue(encoder.encode(rows.map(row => {
          const invoice = reference(row.number);
          const amount = decimal(row.total_minor, row.currency);
          return line("paid_on" in row
            ? [invoice, row.customer, row.paid_on, row.currency, amount, row.method, row.reference]
            : [invoice, row.customer, row.issue_date, row.due_date, row.currency, amount, row.status]);
        }).join("")));
      }
      if (rows.length < csvBatchSize) controller.close();
    },
  }, { highWaterMark: 0 });
}
