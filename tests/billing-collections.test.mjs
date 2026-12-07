import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    const target = specifier === "@/lib/format" ? new URL("../lib/format.ts", import.meta.url).href : specifier;
    return nextResolve(target, context);
  },
});
const { readCollections, readCsvBatch, streamCsv } = await import("../server/billing-collections.ts");
hook.deregister();

const workspace = "workspace-a";
const id = index => "a0000000-0000-4000-8000-" + String(index).padStart(12, "0");
const records = Array.from({ length: 205 }, (_, index) => ({
  id: id(index + 1), workspace, number: index + 1, name: "Same name",
  customer: "Fictional customer", currency: "USD", total_minor: "1250",
  issue_date: "2026-04-10", due_date: "2026-04-30", status: "Paid",
  paid_on: "2026-04-20", method: "Bank transfer", reference: "Fictional reference",
}));
const fixtures = [...records, {
  ...records[50], workspace: "workspace-b", customer: "Other workspace",
}];

test("workspace collections cap responses and traverse ties without dropping or repeating rows", async () => {
  const client = {
    async query(sql, [scope, ...params]) {
      assert.equal(scope, workspace);
      const scoped = fixtures.filter(record => record.workspace === scope);
      if (sql.includes("from invoices i")) {
        const [after, limit] = params;
        assert.match(sql, /where i\.workspace_id=\$1 .*select created_at,id from invoices where workspace_id=\$1 and id=\$2/);
        assert.match(sql, /order by i\.created_at desc,i\.id desc limit \$3$/);
        assert.equal(limit, 101);
        return { rows: scoped.reverse().filter(row => !after || row.id < after).slice(0, limit) };
      }
      const [name, after, limit] = params;
      assert.match(sql, /where workspace_id=\$1 .*\(name,id\)>\(\$2,\$3\).*order by name,id limit \$4$/);
      assert.equal(limit, 101);
      if (after) assert.equal(name, "Same name");
      return { rows: scoped.filter(row => !after || row.id > after).slice(0, limit) };
    },
  };

  const invoices = [];
  const customers = [];
  let cursors = { invoice: null, customer: null };
  for (const size of [100, 100, 5]) {
    const page = await readCollections(client, workspace, cursors);
    assert.equal(page.invoices.length, size);
    assert.equal(page.customers.length, size);
    invoices.push(...page.invoices.map(row => row.id));
    customers.push(...page.customers.map(row => row.id));
    cursors = {
      invoice: page.invoiceCursor,
      customer: page.customerCursor && JSON.parse(page.customerCursor),
    };
  }
  assert.deepEqual(cursors, { invoice: null, customer: null });
  assert.deepEqual(customers, records.map(row => row.id));
  assert.deepEqual(invoices, customers.toReversed());
});

for (const type of ["invoices", "payments"]) {
  test(type + " CSV streams each workspace row once in bounded batches", async () => {
    const batches = [];
    const client = {
      async query(sql, [scope, after, through, limit]) {
        assert.equal(scope, workspace);
        assert.equal(limit, 100);
        assert.match(sql, /join customers c on c\.workspace_id=i\.workspace_id and c\.id=i\.customer_id/);
        assert.match(sql, /join payments p on p\.workspace_id=i\.workspace_id and p\.invoice_id=i\.id/);
        assert.match(sql, /where i\.workspace_id=\$1 and i\.number>\$2 and i\.number<=\$3 .*order by i\.number limit \$4$/);
        assert.doesNotMatch(sql, /i\.lines|i\.notes|w\.reminder|billing_email|select \*/i);
        const rows = fixtures.filter(row => row.workspace === scope && row.number > after && row.number <= through)
          .slice(0, limit);
        batches.push([after, rows.length]);
        return { rows: rows.map(row => {
          const { number, customer, currency, total_minor, issue_date, due_date, status, paid_on, method, reference } = row;
          const common = { number, customer, currency, total_minor };
          return type === "invoices" ? { ...common, issue_date, due_date, status } : { ...common, paid_on, method, reference };
        }) };
      },
    };

    const load = after => readCsvBatch(client, workspace, type, after, records.length);
    const stream = streamCsv(type, await load(0), load);
    assert.deepEqual(batches, [[0, 100]]);
    const csv = await new Response(stream).text();
    const [heading, ...lines] = csv.trimEnd().split("\r\n");
    assert.match(heading, type === "invoices" ? /"Issue date"/ : /"Payment reference"/);
    assert.deepEqual(lines.map(line => line.split(",")[0]),
      records.map(row => '"INV-' + String(row.number).padStart(5, "0") + '"'));
    assert.ok(lines.every(line => line.includes('"Fictional customer"')));
    assert.deepEqual(batches, [[0, 100], [100, 100], [200, 5]]);
  });
}
