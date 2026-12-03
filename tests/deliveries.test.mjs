import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { SESv2Client } from "@aws-sdk/client-sesv2";
import pg from "pg";

const serverRoot = new URL("../server/", import.meta.url).href;
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    let target = specifier;
    if (specifier === "@/lib/format") {
      target = new URL("../lib/format.ts", import.meta.url).href;
    } else if (context.parentURL?.startsWith(serverRoot) && specifier.startsWith("./")) {
      target = specifier === "./documents"
        ? 'data:text/javascript,export async function ensurePdf() { return Buffer.from("pdf"); }'
        : specifier + ".ts";
    }
    return nextResolve(target, context);
  },
});
const { dispatch } = await import("../server/deliveries.ts");
const { enqueue } = await import("../server/mail.ts");
hook.deregister();

test("a committed reminder pause cancels a claimed delivery before SES submission", async context => {
  const recipient = "billing@example.test";
  Object.assign(process.env, {
    DATABASE_URL: "postgresql://localhost/unused",
    OPEN_BALANCE_RUNTIME_SECRET: randomUUID(),
    OPEN_BALANCE_TEST_RECIPIENTS: recipient,
    NEANDER_EMAIL_FROM: "sender@example.test",
    AWS_SES_CONFIGURATION_SET: "test",
  });
  const send = context.mock.method(SESv2Client.prototype, "send", async () => ({ MessageId: "test" }));
  const row = {
    id: randomUUID(), workspace_id: randomUUID(), invoice_id: randomUUID(),
    kind: "reminder", offset_days: 3, attempts: 1, state: "queued",
  };
  const snapshot = { number: 1 };
  await enqueue({ query: async (_sql, args) => {
    row.payload = args[2];
    return { rows: [{ id: row.id }] };
  } }, {
    key: row.id, kind: row.kind, workspaceId: row.workspace_id, invoiceId: row.invoice_id, offset: row.offset_days,
    mail: { recipient, subject: "Reminder", text: "Reminder", html: "<p>Reminder</p>" },
  });

  const workspaceLockRequested = Promise.withResolvers();
  const pauseCommitted = Promise.withResolvers();
  const locks = [];
  let remindersEnabled = true;
  context.mock.method(pg.Pool.prototype, "query", async (sql, args) => {
    if (sql.startsWith("with candidate")) {
      row.state = "processing";
      return { rows: [{ ...row }] };
    }
    if (sql.startsWith("select snapshot from invoices")) return { rows: [{ snapshot }] };
    assert.match(sql, /where id=\$1 and attempts=\$2 and state='processing'$/);
    row.state = args[2];
    return { rowCount: 1 };
  });
  context.mock.method(pg.Pool.prototype, "connect", async () => ({
    release() {},
    async query(sql, args) {
      if (sql === "begin" || sql === "commit" || sql.startsWith("set local")) return;
      if (sql === "select id from workspaces where id=$1 for share") {
        locks.push("workspace");
        workspaceLockRequested.resolve();
        await pauseCommitted.promise;
        return { rows: [{ id: row.workspace_id }] };
      }
      if (sql.startsWith("select sent_at from invoices")) {
        locks.push("invoice");
        return { rows: [{ sent_at: new Date() }] };
      }
      if (sql.startsWith("select i.snapshot")) {
        return { rows: [{ snapshot, sent_at: new Date(), paid: false, reminders_enabled: remindersEnabled, reminder_days: [3] }] };
      }
      if (sql.startsWith("select state,attempts")) {
        locks.push("outbox");
        return { rows: [{ state: row.state, attempts: row.attempts, valid: true }] };
      }
      assert.match(sql, /^update outbox set state=\$2,provider_id/);
      row.state = args[1];
    },
  }));

  const worker = dispatch(row.id);
  await Promise.race([workspaceLockRequested.promise, worker]);
  const stateAtPause = row.state;
  remindersEnabled = false;
  pauseCommitted.resolve();
  await worker;

  assert.equal(stateAtPause, "submitting");
  assert.deepEqual(locks, ["workspace", "invoice", "outbox"]);
  assert.equal(row.state, "cancelled");
  assert.equal(send.mock.callCount(), 0);
});
