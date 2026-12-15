import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { SESv2Client } from "@aws-sdk/client-sesv2";
import pg from "pg";

const serverRoot = new URL("../server/", import.meta.url).href;
const billingURL = new URL("../server/billing.ts", import.meta.url).href;
const httpURL = new URL("../server/http.ts", import.meta.url).href;
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    let target = specifier;
    if (specifier === "@/lib/format") {
      target = new URL("../lib/format.ts", import.meta.url).href;
    } else if (context.parentURL === billingURL && specifier === "./auth") {
      target = 'data:text/javascript,export async function access() { return { name: "Test workspace", billing_email: "billing@example.test" }; }';
    } else if (context.parentURL === billingURL && specifier === "./scheduler") {
      target = 'data:text/javascript,export async function ensureSchedule() { throw new Error("Unexpected scheduler call"); }';
    } else if (specifier === "./mail-limits" && context.parentURL?.startsWith(serverRoot)) {
      target = 'data:text/javascript,export const reserveDispatch = async () => null; export const reserveAdmission = reserveDispatch; export const requireAdmission = reserveDispatch; export const reminderCapacity = "true";';
    } else if (context.parentURL?.startsWith(serverRoot) && specifier.startsWith("./")) {
      target = specifier === "./documents"
        ? 'data:text/javascript,export async function ensurePdf() { return Buffer.from("pdf"); }'
        : specifier + ".ts";
    }
    return nextResolve(target, context);
  },
  load(url, context, nextLoad) {
    if (url !== httpURL) return nextLoad(url, context);
    // The HTTP helper uses a parameter property that Node's default stripping cannot compile.
    const source = stripTypeScriptTypes(readFileSync(new URL(url), "utf8"), { mode: "transform" });
    return { format: "module", source, shortCircuit: true };
  },
});
const { dispatch } = await import("../server/deliveries.ts");
const { enqueue } = await import("../server/mail.ts");
const { issueInvoice, saveReminderPolicy } = await import(billingURL);
hook.deregister();

async function mockClaimedReminder(context) {
  const recipient = "billing@example.test";
  Object.assign(process.env, {
    DATABASE_URL: "postgresql://localhost/unused",
    OPEN_BALANCE_RUNTIME_SECRET: randomUUID(),
    OPEN_BALANCE_TEST_RECIPIENTS: recipient,
    NEANDER_EMAIL_FROM: "sender@example.test",
    AWS_SES_CONFIGURATION_SET: "test",
  });
  const row = {
    id: randomUUID(), workspace_id: randomUUID(), invoice_id: randomUUID(),
    kind: "reminder", initiator_uid: "test-user", offset_days: 3, attempts: 1, state: "queued",
  };
  const snapshot = { number: 1 };
  await enqueue({ query: async (_sql, args) => {
    row.payload = args[2];
    return { rows: [{ id: row.id }] };
  } }, {
    key: row.id, kind: row.kind, workspaceId: row.workspace_id, initiatorUid: row.initiator_uid, invoiceId: row.invoice_id, offset: row.offset_days,
    mail: { recipient, subject: "Reminder", text: "Reminder", html: "<p>Reminder</p>" },
  });

  context.mock.method(pg.Pool.prototype, "query", async (sql, args) => {
    if (sql.startsWith("with candidate")) {
      if (row.state !== "queued") return { rows: [] };
      row.state = "processing";
      return { rows: [{ ...row }] };
    }
    if (sql.startsWith("select snapshot from invoices")) return { rows: [{ snapshot }] };
    assert.match(sql, /where id=\$1 and attempts=\$2 and state=\$4$/);
    if (args[0] !== row.id || args[1] !== row.attempts || args[3] !== row.state) return { rowCount: 0 };
    row.state = args[2];
    return { rowCount: 1 };
  });
  return { row, snapshot };
}

function mockSubmissionStart(sql, args, row) {
  if (sql.startsWith("select o.workspace_id")) {
    assert.deepEqual(args, [row.id, row.attempts]);
    assert.equal(row.state, "processing");
    return { rows: [{ workspace_id: row.workspace_id, uid: row.initiator_uid }] };
  }
  if (sql.startsWith("update outbox set state='submitting'")) {
    assert.deepEqual(args, [row.id]);
    row.state = "submitting";
    return { rowCount: 1 };
  }
}

test("a committed reminder pause cancels a claimed delivery before SES submission", async context => {
  const { row, snapshot } = await mockClaimedReminder(context);
  const send = context.mock.method(SESv2Client.prototype, "send", async () => ({ MessageId: "test" }));

  const workspaceLockRequested = Promise.withResolvers();
  const pauseCommitted = Promise.withResolvers();
  const locks = [];
  let remindersEnabled = true;
  context.mock.method(pg.Pool.prototype, "connect", async () => ({
    release() {},
    async query(sql, args) {
      const submitting = mockSubmissionStart(sql, args, row);
      if (submitting) return submitting;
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

test("a failed reminder workspace lock requeues the claim before SES submission", async context => {
  const { row } = await mockClaimedReminder(context);
  const send = context.mock.method(SESv2Client.prototype, "send", async () => ({ MessageId: "test" }));
  const locks = [];
  context.mock.method(pg.Pool.prototype, "connect", async () => ({
    release() {},
    async query(sql, args) {
      const submitting = mockSubmissionStart(sql, args, row);
      if (submitting) return submitting;
      if (sql === "begin" || sql === "commit" || sql === "rollback" || sql.startsWith("set local")) return;
      assert.equal(sql, "select id from workspaces where id=$1 for share");
      assert.deepEqual(args, [row.workspace_id]);
      locks.push(row.state);
      throw new Error("Workspace lock cancelled");
    },
  }));

  await dispatch(row.id);

  assert.deepEqual(locks, ["submitting"]);
  assert.equal(row.state, "queued");
  assert.equal(send.mock.callCount(), 0);
});

test("a reminder already accepted by SES is held when its database write fails", async context => {
  const { row, snapshot } = await mockClaimedReminder(context);
  const send = context.mock.method(SESv2Client.prototype, "send", async () => ({ MessageId: "accepted-fixture" }));
  const events = [];
  const transaction = context.mock.method(pg.Pool.prototype, "connect", async () => ({
    release() {},
    async query(sql, args) {
      const submitting = mockSubmissionStart(sql, args, row);
      if (submitting) return submitting;
      if (sql === "begin" || sql === "commit" || sql.startsWith("set local")) return;
      if (sql === "rollback") {
        events.push("rolled back");
        return;
      }
      if (sql === "select id from workspaces where id=$1 for share") return { rows: [{ id: row.workspace_id }] };
      if (sql.startsWith("select sent_at from invoices")) return { rows: [{ sent_at: new Date() }] };
      if (sql.startsWith("select i.snapshot")) {
        return { rows: [{ snapshot, sent_at: new Date(), paid: false, reminders_enabled: true, reminder_days: [3] }] };
      }
      if (sql.startsWith("select state,attempts")) {
        return { rows: [{ state: row.state, attempts: row.attempts, valid: true }] };
      }
      assert.match(sql, /^update outbox set state=\$2,provider_id/);
      assert.deepEqual(args, [row.id, "accepted", "accepted-fixture"]);
      events.push("acceptance write failed");
      throw new Error("Controlled persistence failure before acceptance is saved");
    },
  }));

  await dispatch(row.id);
  assert.deepEqual(events, ["acceptance write failed", "rolled back"]);
  assert.equal(row.state, "unknown");
  assert.equal(send.mock.callCount(), 1);

  await dispatch(row.id);
  assert.equal(row.state, "unknown");
  assert.equal(transaction.mock.callCount(), 2);
  assert.equal(send.mock.callCount(), 1);
});

test("a reminder pause waits for the submission transaction to commit", async context => {
  const { row, snapshot } = await mockClaimedReminder(context);
  const actor = { uid: "test-user", email: "operator@example.test" };
  const submissionStarted = Promise.withResolvers();
  const providerResponse = Promise.withResolvers();
  const policyWaiting = Promise.withResolvers();
  const workspaceUnlocked = Promise.withResolvers();
  const events = [];
  let workspaceLockOwner;

  const send = context.mock.method(SESv2Client.prototype, "send", async () => {
    events.push("SES called");
    submissionStarted.resolve();
    return await providerResponse.promise;
  });
  context.mock.method(pg.Pool.prototype, "connect", async () => {
    let policyUpdated = false;
    const client = {
      release() {},
      async query(sql, args) {
        const submitting = mockSubmissionStart(sql, args, row);
        if (submitting) return submitting;
        if (sql === "begin" || sql.startsWith("set local")) return;
        if (sql === "commit" || sql === "rollback") {
          if (workspaceLockOwner === client) {
            events.push("submission " + sql);
            workspaceLockOwner = undefined;
            workspaceUnlocked.resolve();
          }
          if (policyUpdated) events.push("policy " + sql);
          return;
        }
        if (sql === "select id from workspaces where id=$1 for share") {
          assert.deepEqual(args, [row.workspace_id]);
          workspaceLockOwner = client;
          return { rows: [{ id: row.workspace_id }] };
        }
        if (sql.startsWith("select sent_at from invoices")) {
          return { rows: [{ sent_at: new Date() }] };
        }
        if (sql.startsWith("select i.snapshot")) {
          assert.equal(workspaceLockOwner, client);
          events.push("eligibility read");
          return { rows: [{ snapshot, sent_at: new Date(), paid: false, reminders_enabled: true, reminder_days: [3] }] };
        }
        if (sql.startsWith("select state,attempts")) {
          return { rows: [{ state: row.state, attempts: row.attempts, valid: true }] };
        }
        if (sql.startsWith("update workspaces set reminder_days=")) {
          assert.deepEqual(args, [row.workspace_id, [3], false]);
          // Model the conflicting workspace update on a separate connection.
          assert.ok(workspaceLockOwner);
          assert.notEqual(workspaceLockOwner, client);
          events.push("policy waiting");
          policyWaiting.resolve();
          await workspaceUnlocked.promise;
          policyUpdated = true;
          return;
        }
        if (sql.startsWith("update outbox set state='cancelled'") || sql.startsWith("insert into activity")) return;
        assert.match(sql, /^update outbox set state=\$2,provider_id/);
        assert.equal(workspaceLockOwner, client);
        assert.deepEqual(args, [row.id, "accepted", "test"]);
        row.state = args[1];
      },
    };
    return client;
  });

  const worker = dispatch(row.id);
  let pause;
  try {
    await Promise.race([submissionStarted.promise, worker]);
    assert.equal(send.mock.callCount(), 1);

    pause = saveReminderPolicy(actor, row.workspace_id, { enabled: false, days: [3] });
    await Promise.race([policyWaiting.promise, pause, worker]);
    assert.deepEqual(events, ["eligibility read", "SES called", "policy waiting"]);
    assert.equal(row.state, "submitting");

    providerResponse.resolve({ MessageId: "test" });
    await worker;
    assert.equal(events[3], "submission commit");
    assert.deepEqual(await pause, { saved: true });
    assert.deepEqual(events, ["eligibility read", "SES called", "policy waiting", "submission commit", "policy commit"]);
    assert.equal(row.state, "accepted");
    assert.equal(send.mock.callCount(), 1);
  } finally {
    providerResponse.resolve({ MessageId: "test" });
    await worker.catch(() => {});
    workspaceUnlocked.resolve();
    await pause?.catch(() => {});
  }
});

test("issueInvoice locks the workspace counter before the draft invoice", async context => {
  const actor = { uid: "test-user", email: "operator@example.test" };
  const workspaceId = randomUUID();
  const invoiceId = randomUUID();
  const recipient = "billing@example.test";
  const transactions = [];
  context.mock.method(pg.Pool.prototype, "connect", async () => {
    const queries = [];
    transactions.push(queries);
    return {
      release() {},
      async query(sql, args) {
        if (sql.startsWith("set local")) return;
        if (sql === "begin" || sql === "rollback") {
          queries.push(sql);
          return;
        }
        if (sql === "select id from workspaces where id=$1 for no key update") {
          assert.deepEqual(args, [workspaceId]);
          queries.push("workspace lock");
          return { rows: [{ id: workspaceId }] };
        }
        assert.deepEqual(args, [workspaceId, invoiceId]);
        if (sql.endsWith("where i.workspace_id=$1 and i.id=$2")) {
          queries.push("invoice read");
          return { rows: [{ id: invoiceId, number: null, version: 1, recipient, demo: false }] };
        }
        assert.match(sql, /for update of i$/);
        queries.push("invoice lock");
        return { rows: [{ id: invoiceId, number: null, version: 2, recipient, demo: false }] };
      },
    };
  });

  await assert.rejects(issueInvoice(actor, workspaceId, invoiceId, 1, recipient), /draft or billing contact changed/i);
  assert.deepEqual(transactions, [["begin", "invoice read", "workspace lock", "invoice lock", "rollback"]]);
});

test("reissuing a numbered invoice reads its existing delivery without locking the workspace or invoice", async context => {
  process.env.DATABASE_URL = "postgresql://localhost/unused";
  const actor = { uid: "test-user", email: "operator@example.test" };
  const workspaceId = randomUUID();
  const invoice = { id: randomUUID(), number: 1, demo: false };
  const deliveryId = randomUUID();
  const queries = [];

  context.mock.method(pg.Pool.prototype, "connect", async () => ({
    release() {},
    async query(sql, args) {
      if (sql === "begin" || sql === "commit" || sql.startsWith("set local")) return;
      assert.doesNotMatch(sql, /\bfor\s+(?:no key )?update\b/i);
      assert.deepEqual(args, [workspaceId, invoice.id]);
      if (sql.startsWith("select i.id,")) {
        queries.push("invoice read");
        return { rows: [invoice] };
      }
      if (sql.startsWith("select id from outbox")) {
        queries.push("delivery read");
        return { rows: [{ id: deliveryId }] };
      }
      assert.match(sql, /^select id,(?:kind,actor,detail|state,offset_days)\b/);
      return { rows: [] };
    },
  }));
  context.mock.method(pg.Pool.prototype, "query", async (sql, args) => {
    assert.match(sql, /^with candidate/);
    assert.deepEqual(args, [deliveryId]);
    queries.push("delivery claim");
    // A worker already owns the delivery.
    return { rows: [] };
  });

  const result = await issueInvoice(actor, workspaceId, invoice.id, 1, "billing@example.test");

  assert.deepEqual(result, { invoice, activity: [], reminders: [] });
  assert.deepEqual(queries, ["invoice read", "delivery read", "delivery claim", "invoice read"]);
});
