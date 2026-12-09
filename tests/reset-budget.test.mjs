import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { extname } from "node:path";
import { test } from "node:test";
import { Pool } from "pg";

test("reset admission shares a transactional budget, preserves cooldowns, and expires old rows", async context => {
  const server = new URL("../server/", import.meta.url).href;
  const provider = "data:text/javascript," + encodeURIComponent(`
    export const calls = [];
    export function managedAccountCode(kind, email) { calls.push({ kind, email }); return null; }
  `);
  const hooks = registerHooks({
    resolve(specifier, options, nextResolve) {
      if (specifier === "./account-links" && options.parentURL === server + "accounts.ts") {
        return nextResolve(provider, options);
      }
      if (specifier.startsWith("@/")) {
        return nextResolve(new URL("../" + specifier.slice(2) + ".ts", import.meta.url).href, options);
      }
      if (options.parentURL?.startsWith(server) && specifier.startsWith("./") && !extname(specifier)) {
        return nextResolve(specifier + ".ts", options);
      }
      return nextResolve(specifier, options);
    },
    load(url, options, nextLoad) {
      if (url === server + "http.ts") {
        // HttpError uses a TypeScript parameter property.
        const source = stripTypeScriptTypes(readFileSync(new URL(url), "utf8"), { mode: "transform" });
        return { format: "module", source, shortCircuit: true };
      }
      return nextLoad(url, options);
    },
  });
  context.after(() => hooks.deregister());

  const environment = {
    DATABASE_URL: "postgresql://localhost/fixture",
    OPEN_BALANCE_ORIGIN: "https://example.test",
    OPEN_BALANCE_RUNTIME_SECRET: randomBytes(32).toString("hex"),
    OPEN_BALANCE_TEST_RECIPIENTS: undefined,
  };
  for (const [key, value] of Object.entries(environment)) {
    const original = process.env[key];
    context.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  let now = Date.now();
  let inserts = 0;
  let rows = new Map();
  const sharedInsertError = new Error("Injected shared-budget insert failure");
  let failSharedInsert = false;
  let lockTail = Promise.resolve();
  let activeTransactions = 0;
  let maxActive = 0;
  context.mock.method(Pool.prototype, "connect", async () => {
    let inTransaction = false;
    let locked = false;
    let transactionRows;
    let unlock;
    return {
      release() { assert.equal(inTransaction, false); },
      async query(sql, [key] = []) {
        if (sql === "begin") {
          assert.equal(inTransaction, false);
          inTransaction = true;
          maxActive = Math.max(maxActive, ++activeTransactions);
        } else if (sql === "commit" || sql === "rollback") {
          assert.equal(inTransaction, true);
          if (sql === "commit" && locked) rows = transactionRows;
          inTransaction = false;
          activeTransactions--;
          unlock?.();
        } else if (sql.startsWith("select pg_advisory_xact_lock(")) {
          assert.ok(inTransaction && !locked);
          const previous = lockTail;
          lockTail = new Promise(resolve => { unlock = resolve; });
          await previous;
          locked = true;
          transactionRows = new Map(rows);
        } else if (!sql.startsWith("set local ")) {
          assert.ok(inTransaction && locked, "admission must use the locked transaction");
          if (sql.startsWith("delete from auth_rates")) {
            assert.match(sql, /requested_at<statement_timestamp\(\)-interval '2 minutes'/);
            for (const [rateKey, requestedAt] of transactionRows) {
              if (requestedAt < now - 120_000) transactionRows.delete(rateKey);
            }
          } else if (sql.startsWith("select count(*)")) {
            return { rows: [{ aggregate: [...transactionRows.keys()].filter(value => value.startsWith(key)).length }] };
          } else if (sql.startsWith("insert into auth_rates")) {
            inserts++;
            if (sql.includes("on conflict")) {
              assert.match(sql, /^insert into auth_rates\(rate_key,requested_at\) values \(\$1,statement_timestamp\(\)\)/);
              assert.match(sql, /on conflict\(rate_key\) do update set requested_at=excluded\.requested_at where auth_rates\.requested_at<excluded\.requested_at-interval '2 minutes' returning requested_at$/);
              if (transactionRows.get(key) >= now - 120_000) return { rows: [] };
            } else {
              assert.ok(key.startsWith("reset-budget:"));
              if (failSharedInsert) {
                assert.equal(transactionRows.size, rows.size + 1, "recipient reservation precedes the shared insert");
                failSharedInsert = false;
                throw sharedInsertError;
              }
            }
            transactionRows.set(key, now);
            return { rows: [{ requested_at: new Date(now) }] };
          } else {
            assert.fail(`Unexpected query ${sql}`);
          }
        }
        return { rows: [] };
      },
    };
  });

  const { POST } = await import("../app/api/app/[...segments]/route.ts");
  const { calls } = await import(provider);
  async function reset(email) {
    const response = await POST(new Request("https://example.test/api/app/reset", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email }),
    }), { params: Promise.resolve({ segments: ["reset"] }) });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { requested: true });
  }

  const recipient = "owner@example.test";
  await reset(recipient);
  await reset(recipient);
  assert.equal(calls.length, 1);
  assert.equal(rows.size, 2, "a cooldown hit consumes no shared slot");

  await Promise.all(Array.from({ length: 34 }, (_, index) => reset(`person-${index}@example.test`)));
  assert.ok(maxActive > 1);
  assert.equal(calls.length, 30);
  assert.equal(rows.size, 60);
  assert.equal(inserts, 61, "requests over the shared limit never reach the recipient insert");
  const aggregateInserts = inserts;
  await reset("another@example.test");
  assert.equal(inserts, aggregateInserts);
  assert.equal(calls.length, 30);

  const expired = [...rows.keys()];
  assert.ok(expired.length > 0);
  now += 120_001;
  await reset(recipient);
  assert.equal(calls.length, 31);
  assert.equal(rows.size, 2);
  assert.equal(expired.filter(key => rows.has(key)).length, 1, "only the renewed recipient key remains");

  const { sendAccountEmail } = await import("../server/accounts.ts");
  const retryRecipient = "retry@example.test";
  const committedRows = new Map(rows);
  const providerCalls = calls.length;
  failSharedInsert = true;
  await assert.rejects(sendAccountEmail("reset", { email: retryRecipient }), error => error === sharedInsertError);
  assert.deepEqual(rows, committedRows, "the failed transaction leaves no new reservations");
  assert.equal(calls.length, providerCalls, "the failed request never reaches the provider");

  await reset(retryRecipient);
  assert.equal(rows.size, committedRows.size + 2, "the retry commits both reservations");
  assert.deepEqual(calls.slice(providerCalls), [{ kind: "reset", email: retryRecipient }]);
});
