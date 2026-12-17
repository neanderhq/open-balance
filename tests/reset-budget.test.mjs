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
  const native = "data:text/javascript," + encodeURIComponent(`
    export const authConfig = () => null;
    export const identity = async request => {
      const id = request.headers.get("authorization")?.slice("Bearer fixture-".length);
      const daysAgo = id === "stale-browser" ? 31 : id === "recent-browser" ? 29 : 0;
      return { uid: id, email: "recovery-" + id + "@example.test", verified: id !== "unverified",
        authenticatedAt: Math.floor(Date.now() / 1000) - daysAgo * 86400 };
    };
    export const access = async () => { throw new Error("Unexpected membership check"); };
  `);
  const hooks = registerHooks({
    resolve(specifier, options, nextResolve) {
      if (specifier === "./account-links" && options.parentURL === server + "accounts.ts") {
        return nextResolve(provider, options);
      }
      if (specifier === "@/server/auth") return nextResolve(native, options);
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

  const eligibleRecipients = ["0","1","2","3","4","5","6","7","new","unverified","no-workspace",
    "unrelated-workspace-owner","verified-lane","overlap-first","overlap-second","overlap-third","overlap-fourth","overlap-fifth",
    "stale-browser","recent-browser"]
    .map(device => `recovery-${device}@example.test`);
  const environment = {
    DATABASE_URL: "postgresql://localhost/fixture",
    OPEN_BALANCE_ORIGIN: "https://example.test",
    OPEN_BALANCE_RUNTIME_SECRET: randomBytes(32).toString("hex"),
    OPEN_BALANCE_TEST_RECIPIENTS: undefined,
    OPEN_BALANCE_RECOVERY_RECIPIENTS: eligibleRecipients.join(","),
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
  context.mock.method(Date, "now", () => now);
  let inserts = 0;
  let rows = new Map();
  const sharedInsertError = new Error("Injected shared-budget insert failure");
  let failSharedInsert = false;
  let lockHeld = false;
  let beforeCheckout;
  let checkoutsToHold = 0;
  const workspaceFor = device => {
    const index = Number(device);
    const group = Number.isNaN(index) || index < 4 ? 1 : index < 6 ? 2 : 3;
    return `00000000-0000-4000-8000-00000000000${group}`;
  };
  context.mock.method(Pool.prototype, "query", async (sql, [id, address]) => {
    assert.match(sql, /^select w\.id,w\.name,m\.role/);
    assert.match(sql, /w.created_at <= statement_timestamp\(\) - interval '7 days' and lower\(m.email\) = \$2/);
    assert.equal(address, "recovery-" + id + "@example.test");
    return { rows: id === "no-workspace" ? [] : [
      { id: workspaceFor(id), name: "Fixture ledger", role: "owner", recovery_eligible: id !== "new" },
    ] };
  });
  const checkout = context.mock.method(Pool.prototype, "connect", async () => {
    if (beforeCheckout && checkoutsToHold > 0) {
      checkoutsToHold--;
      await beforeCheckout.promise;
    }
    let inTransaction = false;
    let locked = false;
    let transactionRows;
    return {
      release() { assert.equal(inTransaction, false); },
      async query(sql, [key, workspacePrefix] = []) {
        if (sql === "begin") {
          assert.equal(inTransaction, false);
          inTransaction = true;
        } else if (sql === "commit" || sql === "rollback") {
          assert.equal(inTransaction, true);
          if (sql === "commit" && locked) rows = transactionRows;
          inTransaction = false;
          if (locked) lockHeld = false;
        } else if (sql.startsWith("select m.uid from members")) {
          assert.ok(inTransaction && !locked);
          assert.match(sql, /m.active[\s\S]+for share of m$/);
          return {rows:[{uid:"fixture-member"}]};
        } else if (/^select pg_(?:try_)?advisory_xact_lock\(/.test(sql)) {
          assert.ok(inTransaction && !locked);
          if (lockHeld) {
            if (sql.startsWith("select pg_try_")) return { rows: [{ acquired: false }] };
            throw Object.assign(new Error("Fixture lock timeout"), { code: "55P03" });
          }
          lockHeld = true;
          locked = true;
          transactionRows = new Map(rows);
          return { rows: [{ acquired: true }] };
        } else if (!sql.startsWith("set local ")) {
          assert.ok(inTransaction && locked, "admission must use the locked transaction");
          if (sql.startsWith("delete from auth_rates")) {
            assert.match(sql, /requested_at<statement_timestamp\(\)-interval '2 minutes'/);
            for (const [rateKey, requestedAt] of transactionRows) {
              if (requestedAt < now - 120_000) transactionRows.delete(rateKey);
            }
          } else if (sql.startsWith("select count(*)")) {
            const keys = [...transactionRows.keys()];
            return { rows: [{ aggregate: keys.filter(value => value.startsWith(key)).length,
              workspace: workspacePrefix ? keys.filter(value => value.startsWith(workspacePrefix)).length : 0 }] };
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

  const { GET, POST } = await import("../app/api/app/[...segments]/route.ts");
  const { calls } = await import(provider);
  async function reset(email, cookie = "", status = 200) {
    const response = await POST(new Request("https://example.test/api/app/reset", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ email }),
    }), { params: Promise.resolve({ segments: ["reset"] }) });
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), status === 200 ? { requested: true } :
      { error: "Password reset is busy. Wait a moment and try again." });
  }
  async function recoveryCookie(device, cookie = "") {
    const response = await GET(new Request("https://example.test/api/app/workspaces", {
      headers: { authorization: "Bearer fixture-" + device, cookie },
    }), { params: Promise.resolve({ segments: ["workspaces"] }) });
    assert.equal(response.status, 200);
    const { workspaces } = await response.json();
    assert.deepEqual(workspaces, device === "no-workspace" ? [] : [{ id: workspaceFor(device), name: "Fixture ledger", role: "owner" }]);
    return response.headers.get("set-cookie");
  }

  const recipient = "owner@example.test";
  await reset(recipient);
  await reset(recipient);
  assert.equal(calls.length, 1);
  assert.equal(rows.size, 2, "a cooldown hit consumes no shared slot");

  const resumeCheckout = Promise.withResolvers();
  beforeCheckout = resumeCheckout;
  checkoutsToHold = 2;
  const startCheckouts = checkout.mock.callCount();
  const held = ['waiting-first', 'waiting-second'].map(name => reset(name + '@example.test', "", 429));
  try {
    for (let tries = 0; checkout.mock.callCount() < startCheckouts + 2 && tries < 30; tries++) {
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(checkout.mock.callCount(), startCheckouts + 2);
    await Promise.all(['waiting-third', 'waiting-fourth'].map(name => reset(name + '@example.test', "", 429)));
    assert.equal(checkout.mock.callCount(), startCheckouts + 2);
    assert.ok(await recoveryCookie("unrelated-workspace-owner"));
    lockHeld = true;
  } finally {
    beforeCheckout = undefined;
    resumeCheckout.resolve();
  }
  await Promise.all(held);
  lockHeld = false;
  assert.equal(calls.length, 1, "Another instance holding the lock leaves the provider budget untouched");

  const beforeContended = calls.length;
  const contended = ["public-overlap-first@example.test","public-overlap-second@example.test"];
  const deferred = "public-overlap-third@example.test";
  const beforeCheckoutCount = checkout.mock.callCount();
  lockHeld = true;
  try {
    const requests = contended.map(email=>reset(email));
    for (let turn=0;turn<30&&checkout.mock.callCount()<beforeCheckoutCount+2;turn++) {
      await new Promise(resolve=>setImmediate(resolve));
    }
    assert.equal(checkout.mock.callCount(),beforeCheckoutCount+2);
    assert.equal(calls.length,beforeContended);
    await reset(deferred,"",429);
    lockHeld=false;
    await Promise.all(requests);
    await reset(deferred);
    assert.deepEqual(calls.slice(beforeContended).map(call=>call.email).sort(),[...contended,deferred]);
    // Keep the rest of this fixture's counters aligned with the initial reservation.
    const added=[...rows.keys()].slice(2);
    for(const key of added)rows.delete(key);
    calls.length=beforeContended;
    inserts-=added.length;
  } finally { lockHeld=false; }

  for (let index = 0; index < 34; index++) await reset(`person-${index}@example.test`);
  assert.equal(calls.length, 24);
  assert.equal(rows.size, 48);
  assert.equal(inserts, 49, "requests over the public limit never reach the recipient insert");
  const aggregateInserts = inserts;
  await reset("another@example.test");
  assert.equal(inserts, aggregateInserts);

  assert.equal(await recoveryCookie("unverified"), null);
  assert.equal(await recoveryCookie("no-workspace"), null);
  assert.equal(await recoveryCookie("new"), null);
  assert.equal(await recoveryCookie("aged-self-created"), null);
  assert.equal(await recoveryCookie("stale-browser"), null);
  assert.match(await recoveryCookie("recent-browser"), /Max-Age=86400;/);
  await reset("recovery-aged-self-created@example.test");
  await reset("recovery-new@example.test");
  assert.equal(calls.length, 24);
  const browserProofs = await Promise.all(Array.from({ length: 8 }, (_, index) => recoveryCookie(index)));
  assert.match(browserProofs[0], /Path=\/api\/app; HttpOnly; SameSite=Strict; Secure$/);
  const cookies = browserProofs.map(proof => proof.split(";", 1)[0]);
  process.env.OPEN_BALANCE_RECOVERY_RECIPIENTS = eligibleRecipients.slice(1).join(",");
  await reset("recovery-0@example.test", cookies[0]);
  assert.equal(calls.length,24,"removing an approved address revokes its reserve proof");
  process.env.OPEN_BALANCE_RECOVERY_RECIPIENTS = eligibleRecipients.join(",");
  await reset("unrelated@example.test", cookies[0]);
  const modified = cookies[0].slice(0, -1) + (cookies[0].endsWith("a") ? "b" : "a");
  await reset("recovery-0@example.test", modified);
  assert.equal(calls.length, 24);
  const shared = (await recoveryCookie(1, cookies[0])).split(";", 1)[0];
  await reset("recovery-0@example.test", shared);
  await reset("recovery-1@example.test", shared);
  for (let index = 2; index < 4; index++) await reset(`recovery-${index}@example.test`, cookies[index]);
  assert.equal(calls.length, 26, "one workspace cannot use another workspace's reserve");
  for (let index = 4; index < 8; index++) await reset(`recovery-${index}@example.test`, cookies[index]);
  assert.equal(calls.length, 30);
  assert.equal(rows.size, 60);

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

  const verifiedCookie = (await recoveryCookie("verified-lane")).split(";", 1)[0];
  const recoveryAddress = "recovery-verified-lane@example.test";
  lockHeld = true;
  await reset(recoveryAddress, verifiedCookie, 429);
  lockHeld = false;
  assert.equal(calls.length, providerCalls + 1, "a lock timeout consumes no quota or verified admission slot");

  const unblockPublic = Promise.withResolvers();
  beforeCheckout = unblockPublic;
  checkoutsToHold = 2;
  const startingCheckouts = checkout.mock.callCount();
  const publicRequests = [reset("held-public-one@example.test"), reset("held-public-two@example.test")];
  try {
    for (let tries = 0; checkout.mock.callCount() < startingCheckouts + 2 && tries < 30; tries++) {
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(checkout.mock.callCount(), startingCheckouts + 2);
    await reset(recoveryAddress, verifiedCookie);
    assert.deepEqual(calls.at(-1), { kind: "reset", email: recoveryAddress });
  } finally {
    beforeCheckout = undefined;
    unblockPublic.resolve();
    await Promise.all(publicRequests);
  }

  const holdVerified = Promise.withResolvers();
  beforeCheckout = holdVerified;
  checkoutsToHold = 1;
  const checkedOut = checkout.mock.callCount();
  const firstEmail = "recovery-overlap-first@example.test", secondEmail = "recovery-overlap-second@example.test";
  const firstProof = (await recoveryCookie("overlap-first")).split(";", 1)[0];
  const secondProof = (await recoveryCookie("overlap-second")).split(";", 1)[0];
  const otherEmail = "recovery-4@example.test";
  const excess = await Promise.all(["overlap-third", "overlap-fourth", "overlap-fifth"].map(async name => ({
    email: `recovery-${name}@example.test`, proof: (await recoveryCookie(name)).split(";",1)[0],
  })));
  const startingCalls = calls.length;
  const first = reset(firstEmail, firstProof);
  const waiting = [];
  try {
    for (let tries = 0; checkout.mock.callCount() === checkedOut && tries < 30; tries++) {
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(checkout.mock.callCount(), checkedOut + 1);
    await reset(firstEmail, firstProof);
    waiting.push(reset(secondEmail, secondProof));
    for (const {email, proof} of excess) waiting.push(reset(email, proof, 429));
    waiting.push(reset(otherEmail, cookies[4]));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(checkout.mock.callCount(), checkedOut + 1, "a duplicate and a queued recipient never open another connection early");
  } finally {
    beforeCheckout = undefined;
    holdVerified.resolve();
    await Promise.all([first, ...waiting]);
  }
  assert.deepEqual(calls.slice(startingCalls).map(call => call.email).sort(), [firstEmail, secondEmail, otherEmail].sort());
});
