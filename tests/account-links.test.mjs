import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { managedAccountCode } from "../server/account-links.ts";

const unavailable = { message: "Managed account link generation is unavailable" };
const runtime = "https://runtime.example.test";
const path = "/cloud/auth/account-link";
const recipient = "owner@example.test";
const fixtureCode = "fixture-account-code";

function configure(context, overrides = {}) {
  const env = {
    NEANDER_AUTH_CREDENTIAL_MODE: undefined,
    NEANDER_AUTH_ACCOUNT_LINK_URL: undefined,
    NEANDER_PUBLISHED_RUNTIME_URL: undefined,
    NEANDER_STARTING_KEY_FILE: undefined,
    NEANDER_PREVIEW_ACCOUNT_LINK_HELPER: undefined,
    FIREBASE_AUTH_EMULATOR_HOST: undefined,
    OPEN_BALANCE_ORIGIN: undefined,
    ...overrides,
  };
  for (const [name, value] of Object.entries(env)) {
    const prior = process.env[name];
    context.after(() => {
      if (prior === undefined) delete process.env[name];
      else process.env[name] = prior;
    });
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

async function mountedCredentials(context) {
  const directory = await mkdtemp(join(tmpdir(), "open-balance-account-links-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const keyFile = join(directory, "starting-key");
  const key = randomBytes(32).toString("base64url");
  await writeFile(keyFile, key + "\n", { mode: 0o600 });
  const preview = join(directory, "preview.cjs");
  await writeFile(preview, `
    exports.requestPreviewAccountLink = async (purpose, email) => {
      if (email === "missing@example.test") return null;
      if (email === "malformed@example.test") return "invalid\\ncode";
      return purpose + ":" + email;
    };
  `);
  return {
    keyFile, key, preview,
    environment: {
      NEANDER_AUTH_CREDENTIAL_MODE: "app-pass",
      NEANDER_AUTH_ACCOUNT_LINK_URL: runtime + path,
      NEANDER_PUBLISHED_RUNTIME_URL: runtime,
      NEANDER_STARTING_KEY_FILE: keyFile,
      NEANDER_PREVIEW_ACCOUNT_LINK_HELPER: preview,
    },
  };
}

test("the web recipe declares and the entrypoint accepts the provisioned credential mode", async () => {
  const compose = await readFile(new URL("../.neander/compose.yaml", import.meta.url), "utf8");
  const entrypoint = await readFile(new URL("../.neander/entrypoint.sh", import.meta.url), "utf8");
  const [, environment] = /^  environment:\n([\s\S]+?)^  probes:/m.exec(compose) ?? [];
  assert.match(environment, /^    - service: web\n      name: NEANDER_AUTH_CREDENTIAL_MODE\n      required: false\n      source: provisioned\n      provider: IdentityPlatform$/m);
  assert.match(entrypoint, /\|NEANDER_AUTH_CREDENTIAL_MODE\|/);
});

test("published verification and reset use the mounted app pass and preserve no_action", async context => {
  const { key, environment } = await mountedCredentials(context);
  configure(context, environment);
  const requests = [];
  context.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url.href, runtime + path);
    assert.equal(options.method, "POST");
    assert.ok(options.headers.authorization === "Bearer " + key, "Expected the mounted fixture key");
    assert.equal(options.headers["content-type"], "application/json");
    assert.equal(options.cache, "no-store");
    assert.equal(options.redirect, "error");
    assert.ok(options.signal instanceof AbortSignal);
    const payload = JSON.parse(options.body);
    requests.push(payload);
    return Response.json(payload.email === recipient ? { status: "issued", code: fixtureCode } : { status: "no_action" });
  });
  assert.equal(await managedAccountCode("verify", recipient), fixtureCode);
  assert.equal(await managedAccountCode("reset", recipient), fixtureCode);
  assert.equal(await managedAccountCode("reset", "missing@example.test"), null);
  assert.deepEqual(requests, [
    { purpose: "verify", email: recipient },
    { purpose: "reset", email: recipient },
    { purpose: "reset", email: "missing@example.test" },
  ]);
});

test("published requests fail closed before any transport when credentials or endpoint are invalid", async context => {
  const { keyFile, environment } = await mountedCredentials(context);
  const fetch = context.mock.method(globalThis, "fetch");
  const cases = [
    ["missing mode", { NEANDER_AUTH_CREDENTIAL_MODE: undefined }],
    ["unsupported mode", { NEANDER_AUTH_CREDENTIAL_MODE: "google-id-token" }],
    ["missing endpoint", { NEANDER_AUTH_ACCOUNT_LINK_URL: undefined }],
    ["missing trusted origin", { NEANDER_PUBLISHED_RUNTIME_URL: undefined }],
    ["wrong origin", { NEANDER_AUTH_ACCOUNT_LINK_URL: "https://other.example.test" + path }],
    ["runtime with a path", { NEANDER_PUBLISHED_RUNTIME_URL: runtime + "/unexpected" }],
    ["wrong path", { NEANDER_AUTH_ACCOUNT_LINK_URL: runtime + "/cloud/auth/first-publisher" }],
    ["endpoint credentials", { NEANDER_AUTH_ACCOUNT_LINK_URL: "https://user@runtime.example.test" + path }],
    ["endpoint query", { NEANDER_AUTH_ACCOUNT_LINK_URL: runtime + path + "?" }],
    ["endpoint fragment", { NEANDER_AUTH_ACCOUNT_LINK_URL: runtime + path + "#" }],
    ["HTTP outside the emulator", {
      NEANDER_AUTH_ACCOUNT_LINK_URL: "http://127.0.0.1:8080" + path,
      NEANDER_PUBLISHED_RUNTIME_URL: "http://127.0.0.1:8080",
    }],
    ["missing key setting", { NEANDER_STARTING_KEY_FILE: undefined }],
    ["missing key file", { NEANDER_STARTING_KEY_FILE: keyFile + ".missing" }],
  ];
  for (const [name, overrides] of cases) {
    await context.test(name, async subtest => {
      configure(subtest, { ...environment, ...overrides });
      await assert.rejects(managedAccountCode("verify", recipient), unavailable);
    });
  }
  await context.test("malformed key file", async subtest => {
    await writeFile(keyFile, "malformed-key");
    configure(subtest, environment);
    await assert.rejects(managedAccountCode("verify", recipient), unavailable);
  });
  assert.equal(fetch.mock.callCount(), 0);
});

test("broker denial, redirect and malformed codes return the generic error", async context => {
  const { environment } = await mountedCredentials(context);
  configure(context, environment);
  const fetch = context.mock.method(globalThis, "fetch");
  const responses = [
    new Response(null, { status: 403 }),
    Response.redirect("https://other.example.test"),
    Response.json({ status: "issued", code: "invalid\ncode" }),
    Response.json({ status: "issued", code: null }),
  ];
  for (const response of responses) {
    fetch.mock.mockImplementationOnce(async () => response);
    await assert.rejects(managedAccountCode("reset", recipient), unavailable);
  }
  fetch.mock.mockImplementationOnce(async () => Response.json({ status: "issued", code: fixtureCode }));
  assert.equal(await managedAccountCode("reset", recipient), fixtureCode);
  assert.equal(fetch.mock.callCount(), 5);
});

test("managed Preview loads its mounted account-link helper for both actions", async context => {
  const { preview } = await mountedCredentials(context);
  configure(context, { NEANDER_PREVIEW_ACCOUNT_LINK_HELPER: preview });
  const fetch = context.mock.method(globalThis, "fetch");
  assert.equal(await managedAccountCode("verify", recipient), "verify:" + recipient);
  assert.equal(await managedAccountCode("reset", recipient), "reset:" + recipient);
  assert.equal(await managedAccountCode("reset", "missing@example.test"), null);
  await assert.rejects(managedAccountCode("verify", "malformed@example.test"), unavailable);
  process.env.NEANDER_AUTH_CREDENTIAL_MODE = "google-id-token";
  await assert.rejects(managedAccountCode("verify", recipient), unavailable);
  delete process.env.NEANDER_AUTH_CREDENTIAL_MODE;
  process.env.NEANDER_PREVIEW_ACCOUNT_LINK_HELPER = "preview.cjs";
  await assert.rejects(managedAccountCode("verify", recipient), unavailable);
  process.env.NEANDER_PREVIEW_ACCOUNT_LINK_HELPER = preview + ".missing";
  await assert.rejects(managedAccountCode("verify", recipient), unavailable);
  assert.equal(fetch.mock.callCount(), 0);
});
