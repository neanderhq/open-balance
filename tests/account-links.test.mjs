import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Compute, ExternalAccountClient, Impersonated } from "google-auth-library";

test("preview uses the assigned workload and sends only the recipient and purpose", async context => {
  const directory = await mkdtemp(join(tmpdir(), "open-balance-workload-test-"));
  const path = join(directory, "preview.json");
  const endpoint = "https://managed.example.test/cloud/auth/account-link";
  const account = "preview-fixture@project-fixture.iam.gserviceaccount.com";
  const env = { ...process.env };
  context.after(async () => {
    delete process.env.NEANDER_AUTH_ACCOUNT_LINK_URL;
    delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
    Object.assign(process.env, env);
    await rm(directory, { recursive: true, force: true });
  });
  delete process.env.K_SERVICE;
  process.env.GOOGLE_APPLICATION_CREDENTIALS = path;
  process.env.NEANDER_AUTH_ACCOUNT_LINK_URL = endpoint;
  await writeFile(path, JSON.stringify({
    type: "external_account",
    audience: "//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/preview/providers/fixture",
    subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
    token_url: "https://sts.googleapis.com/v1/token",
    service_account_impersonation_url: "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/" + account + ":generateAccessToken",
    service_account_impersonation: { token_lifetime_seconds: 600 },
    credential_source: { executable: { command: "/fixture/never-executed", timeout_millis: 30_000 } },
  }));
  const federated = context.mock.method(ExternalAccountClient, "fromJSON", descriptor => {
    assert.equal(descriptor.service_account_impersonation_url, undefined);
    assert.equal(descriptor.service_account_impersonation, undefined);
    assert.equal(descriptor.credential_source.executable.command, "/fixture/never-executed");
    return new Compute();
  });
  const payload = Buffer.from(JSON.stringify({ aud: endpoint, exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url");
  const token = "fixture." + payload + ".signature";
  const mint = context.mock.method(Impersonated.prototype, "fetchIdToken", function (audience) {
    assert.equal(audience, endpoint);
    assert.equal(this.targetPrincipal, account);
    return token;
  });
  let next = Response.json({ status: "issued", code: "fixture-code" });
  const request = context.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url.href, endpoint);
    assert.equal(options.method, "POST");
    assert.equal(options.headers.authorization, "Bearer " + token);
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    return next;
  });
  const { managedAccountCode } = await import("../server/account-links.ts");
  assert.equal(await managedAccountCode("verify", "owner@example.test"), "fixture-code");
  assert.deepEqual(JSON.parse(request.mock.calls[0].arguments[1].body), { purpose: "verify", email: "owner@example.test" });

  next = Response.json({ status: "no_action" });
  assert.equal(await managedAccountCode("reset", "missing@example.test"), null);
  assert.deepEqual(JSON.parse(request.mock.calls[1].arguments[1].body), { purpose: "reset", email: "missing@example.test" });

  next = Response.json({ status: "issued", code: "hostile\nprovider-value" });
  await assert.rejects(managedAccountCode("reset", "owner@example.test"), {
    message: "Managed account link generation is unavailable",
  });
  next = Response.json({ error: "private example payload" }, { status: 503 });
  await assert.rejects(managedAccountCode("verify", "owner@example.test"), {
    message: "Managed account link generation is unavailable",
  });
  assert.equal(federated.mock.callCount(), 1);
  assert.equal(mint.mock.callCount(), 1);
  assert.equal(request.mock.callCount(), 4);
});
