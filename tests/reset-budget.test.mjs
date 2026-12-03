import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { extname } from "node:path";
import { test } from "node:test";
import { Pool } from "pg";

test("anonymous resets share requester and aggregate budgets and reclaim expired rows", async context => {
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
    K_SERVICE: "reset-fixture",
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
  const rows = new Map();
  const client = {
    release() {},
    async query(sql, [key, prefix] = []) {
      if (sql.startsWith("delete from auth_rates")) {
        assert.match(sql, /requested_at<statement_timestamp\(\)-interval '2 minutes'/);
        for (const [rateKey, requestedAt] of rows) {
          if (requestedAt < now - 120_000) rows.delete(rateKey);
        }
      } else if (sql.startsWith("select count(*)")) {
        const keys = [...rows.keys()];
        return { rows: [{ aggregate: keys.filter(value => value.startsWith(prefix)).length,
          requester: keys.filter(value => value.startsWith(key)).length }] };
      } else if (sql.startsWith("insert into auth_rates")) {
        inserts++;
        if (sql.includes("on conflict") && rows.get(key) >= now - 120_000) return { rows: [] };
        rows.set(key, now);
        return { rows: [{ requested_at: new Date(now) }] };
      } else {
        assert.match(sql, /^(begin|commit|rollback|set local |select pg_advisory_xact_lock)/);
      }
      return { rows: [] };
    },
  };
  context.mock.method(Pool.prototype, "connect", async () => client);

  const { POST } = await import("../app/api/app/[...segments]/route.ts");
  const { calls } = await import(provider);
  let address = 0;
  async function reset(requester) {
    const email = `person-${++address}@example.test`;
    const response = await POST(new Request("https://example.test/api/app/reset", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": `192.0.2.${address}, 198.51.100.${requester}` },
      body: JSON.stringify({ email }),
    }), { params: Promise.resolve({ segments: ["reset"] }) });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { requested: true });
  }

  for (let attempt = 0; attempt < 5; attempt++) await reset(1);
  assert.equal(calls.length, 5);
  const requesterInserts = inserts;
  await reset(1);
  assert.equal(inserts, requesterInserts);
  assert.equal(calls.length, 5);

  for (let attempt = 5; attempt < 30; attempt++) await reset(2 + Math.floor(attempt / 5));
  assert.equal(calls.length, 30);
  const aggregateInserts = inserts;
  await reset(8);
  assert.equal(inserts, aggregateInserts);
  assert.equal(calls.length, 30);

  const expired = [...rows.keys()];
  assert.ok(expired.length > 0);
  now += 120_001;
  await reset(1);
  assert.equal(calls.length, 31);
  assert.ok(expired.every(key => !rows.has(key)));
});
