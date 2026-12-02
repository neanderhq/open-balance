import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { accountLinkFixture } from "./account-links-fixture.mjs";

const unavailable = "Managed account link generation is unavailable";

test("the real preview SDK exchanges its executable assertion and requests the scoped ID token", async context => {
  const fixture = await accountLinkFixture(context);
  assert.equal((await fixture.request("preview")).value, "fixture-account-code");
  assert.deepEqual(fixture.events, [
    "sts", "iam", { action: { purpose: "verify", email: "owner@example.test" } },
  ]);

  fixture.fail("");
  fixture.respond({ status: "no_action" });
  assert.equal((await fixture.request("preview", "reset", "missing@example.test")).value, null);
  assert.deepEqual(fixture.events, [
    "sts", "iam", { action: { purpose: "reset", email: "missing@example.test" } },
  ]);

  fixture.fail("");
  fixture.respond({ status: "issued", code: "hostile\nprovider-value" });
  assert.equal((await fixture.request("preview")).error, unavailable);
  assert.equal(fixture.events.filter(value => typeof value === "object").length, 1);

  fixture.fail("");
  fixture.respond({ error: "private example payload" }, 503);
  assert.equal((await fixture.request("preview")).error, unavailable);
  assert.equal(fixture.events.length, 3);

  fixture.fail("account-redirect");
  assert.equal((await fixture.request("preview")).error, unavailable);
  assert.deepEqual(fixture.events, [
    "sts", "iam", { action: { purpose: "verify", email: "owner@example.test" } },
  ]);
});

test("preview IAM denial and connection reset never reach account-link issuance", async context => {
  const fixture = await accountLinkFixture(context);
  fixture.fail("iam-denied");
  assert.equal((await fixture.request("preview", "reset")).error, unavailable);
  assert.deepEqual(fixture.events, ["sts", "iam"]);

  fixture.fail("iam-reset");
  assert.equal((await fixture.request("preview", "reset")).error, unavailable);
  assert.deepEqual(fixture.events, ["sts", "iam"]);
});

test("Cloud Run uses attached metadata and fails closed on metadata denial", async context => {
  const fixture = await accountLinkFixture(context);
  assert.equal((await fixture.request("published", "reset")).value, "fixture-account-code");
  assert.deepEqual(fixture.events, [
    "metadata", { action: { purpose: "reset", email: "owner@example.test" } },
  ]);

  fixture.fail("metadata-denied");
  assert.equal((await fixture.request("published", "reset")).error, unavailable);
  assert.deepEqual(fixture.events, ["metadata"]);
});

test("stalled Google credential requests return a bounded unavailable result", { concurrency: true, timeout: 22_000 }, async context => {
  await Promise.all([
    context.test("preview STS has an app deadline", async subtest => {
      const fixture = await accountLinkFixture(subtest);
      fixture.fail("sts-stall");
      const outcome = await fixture.request("preview", "reset");
      assert.equal(outcome.error, unavailable);
      assert.ok(outcome.elapsed < 13_500);
      assert.deepEqual(fixture.events, ["sts"]);
    }),
    context.test("preview IAM honors the SDK transport deadline", async subtest => {
      const fixture = await accountLinkFixture(subtest);
      fixture.fail("iam-stall");
      const outcome = await fixture.request("preview", "reset");
      assert.equal(outcome.error, unavailable);
      assert.ok(outcome.elapsed < 11_500);
      assert.deepEqual(fixture.events, ["sts", "iam"]);
    }),
    context.test("published metadata has an app deadline", async subtest => {
      const fixture = await accountLinkFixture(subtest);
      fixture.fail("metadata-stall");
      const attempts = await fixture.request("published", "reset", "owner@example.test", 3);
      assert.equal(attempts.length, 4);
      for (const outcome of attempts) {
        assert.equal(outcome.error, unavailable);
        assert.ok(outcome.elapsed < 13_500);
      }
      assert.ok(attempts[3].elapsed < 500);
      assert.deepEqual(fixture.events, ["metadata"]);
    }),
  ]);
});

test("credential recovery works in the same process after a deadline", { concurrency: true, timeout: 22_000 }, async context => {
  await Promise.all([
    ["preview", "sts-stall", ["sts"], ["sts", "iam"], "verify"],
    ["published", "metadata-stall", ["metadata"], ["metadata"], "reset"],
  ].map(([mode, fault, stalled, recovered, purpose]) => context.test(mode, async subtest => {
    const fixture = await accountLinkFixture(subtest);
    fixture.fail(fault);
    const app = fixture.persistentClient(mode);
    const expired = await app.request("reset", "stalled@example.test");
    assert.equal(expired.error, unavailable);
    assert.ok(expired.elapsed < 13_500);
    assert.deepEqual(fixture.events, stalled);
    fixture.recover();

    const until = performance.now() + 2_000;
    let next;
    do {
      next = await app.request(purpose, "recovered@example.test");
      if (!next.error) break;
      assert.equal(next.error, unavailable);
      await delay(25);
    } while (performance.now() < until);
    assert.equal(next.value, "fixture-account-code");
    assert.deepEqual(fixture.events, [
      ...recovered, { action: { purpose, email: "recovered@example.test" } },
    ]);
  })));
});
