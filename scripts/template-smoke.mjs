import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createProductFixture } from "./product-smoke.mjs";
import { freePort, waitReady } from "./test-server.mjs";

const docker = promisify(execFile);
const image = process.env.NEANDER_TEMPLATE_IMAGE;
const databaseUrl = process.env.NEANDER_TEMPLATE_TEST_DATABASE_URL;
const runtimeSecret = process.env.OPEN_BALANCE_RUNTIME_SECRET;
assert.ok(image, "Use the image built by the Neander template verifier.");
assert.ok(databaseUrl, "Provide the disposable PostgreSQL database used by the verifier.");
assert.ok(runtimeSecret, "The template verifier must supply a generated runtime secret.");

const loopback = ["localhost", "127.0.0.1", "[::1]"];
const requestedOrigin = process.env.NEANDER_TEMPLATE_TEST_ORIGIN;
const listenUrl = new URL(requestedOrigin || `http://127.0.0.1:${await freePort()}`);
assert.ok(
  listenUrl.protocol === "http:" && loopback.includes(listenUrl.hostname)
  && listenUrl.port && !listenUrl.username && !listenUrl.password
  && listenUrl.pathname === "/" && !listenUrl.search && !listenUrl.hash,
  "The disposable HTTP smoke app needs a loopback origin with an explicit port.",
);
const origin = listenUrl.origin;
const appContainer = `open-balance-template-${randomUUID()}`;
const temporary = await mkdtemp(join(tmpdir(), "open-balance-template-"));
const listenHost = listenUrl.hostname === "localhost" ? "127.0.0.1" : listenUrl.hostname;
const hostNetwork = process.platform === "linux";
const networking = hostNetwork
  ? ["--network", "host", "--env", `PORT=${listenUrl.port}`, "--env", `HOSTNAME=${listenHost.replace(/^\[|\]$/g, "")}`]
  : ["--publish", `${listenHost}:${listenUrl.port}:8080`];

function containerUrl(value) {
  const url = new URL(value);
  if (!hostNetwork && loopback.includes(url.hostname)) url.hostname = "host.docker.internal";
  return url.toString();
}

function environmentLines(environment) {
  return Object.entries(environment).map(([key, value]) => {
    assert.match(key, /^[A-Z][A-Z0-9_]*$/);
    assert.ok(typeof value === "string" && !/[\r\n\0]/.test(value), `Invalid value for ${key}.`);
    return `${key}=${value}`;
  }).join("\n") + "\n";
}

async function restart() {
  await docker("docker", ["restart", "--time", "5", appContainer], { timeout: 30_000 });
  await waitReady(origin);
  await expectReadyDatabase();
}

async function expectReadyDatabase() {
  const response = await fetch(origin + "/api/ready", { signal: AbortSignal.timeout(8_000) });
  assert.equal(response.status, 200, "The application must see the migrated database.");
  assert.deepEqual(await response.json(), { status: "ready" });
}

async function withFixture(check) {
  const fixture = await createProductFixture({ origin, containerUrl, databaseUrl });
  try {
    await check(fixture);
  } finally {
    await fixture.close();
  }
}

async function withApp(environment, bindings, mounts, check) {
  const bundle = join(temporary, `environment-${randomUUID()}`);
  await writeFile(bundle, environmentLines({
    ...bindings,
    DATABASE_URL: containerUrl(databaseUrl),
    OPEN_BALANCE_ORIGIN: origin,
    OPEN_BALANCE_RUNTIME_SECRET: runtimeSecret,
  }), { mode: 0o444 });
  try {
    await docker("docker", [
      "run", "--detach", "--pull=never", "--init", "--name", appContainer,
      "--mount", `type=bind,source=${bundle},target=/run/secrets/neander_environment,readonly`,
      ...mounts,
      ...networking,
      ...Object.entries(environment).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
      image,
    ], { timeout: 60_000 });
    await waitReady(origin);
    await expectReadyDatabase();
    await check();
  } finally {
    await docker("docker", ["rm", "--force", appContainer], { timeout: 30_000 }).catch(error => {
      if (!error.stderr?.includes("No such container")) throw error;
    });
  }
}

async function verifyPreviewImage(fixture) {
  const directory = join(temporary, "preview");
  const mount = "/run/secrets/open-balance-preview";
  const helper = "account-link.cjs";
  await mkdir(directory, { mode: 0o755 });
  const environment = { ...fixture.environment };
  for (const binding of [
    "NEANDER_AUTH_CREDENTIAL_MODE", "NEANDER_AUTH_ACCOUNT_LINK_URL",
    "NEANDER_PUBLISHED_RUNTIME_URL", "NEANDER_STARTING_KEY_FILE",
  ]) delete environment[binding];
  environment.NEANDER_PREVIEW_ACCOUNT_LINK_HELPER = `${mount}/${helper}`;
  environment.OPEN_BALANCE_TEST_RECIPIENTS = fixture.previewRecipients.join(",");

  await withApp(environment, {}, [
    "--mount", `type=bind,source=${directory},target=${mount},readonly`,
  ], () => fixture.verifyPreview(async fixtureUrl => {
    // The helper is installed after testing the same container with the mount empty.
    const endpoint = new URL("/fixture/preview/account-link", fixtureUrl).href;
    await writeFile(join(directory, helper), `
      exports.requestPreviewAccountLink = async (purpose, email) => {
        const response = await fetch(${JSON.stringify(endpoint)}, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ purpose, email }),
          signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) throw new Error("Preview account link unavailable");
        const result = await response.json();
        return result.status === "issued" ? result.code : null;
      };
    `, { mode: 0o444 });
  }));
  console.log("Open Balance built-image Preview verification and reset passed, including missing helper and rejected identity.");
}

async function verifyPublishedImage(fixture) {
  const {
    NEANDER_AUTH_CREDENTIAL_MODE,
    NEANDER_AUTH_ACCOUNT_LINK_URL,
    NEANDER_STARTING_KEY_FILE: startingKeyFile,
    ...environment
  } = fixture.environment;
  const mountedKey = "/run/secrets/neander_starting_key";
  await withApp({ ...environment, NEANDER_STARTING_KEY_FILE: mountedKey }, {
    NEANDER_AUTH_CREDENTIAL_MODE,
    NEANDER_AUTH_ACCOUNT_LINK_URL,
  }, [
    "--mount", `type=bind,source=${startingKeyFile},target=${mountedKey},readonly`,
  ], async () => {
    const entry = await fetch(origin, { signal: AbortSignal.timeout(5_000) });
    assert.ok(entry.ok, "The built image serves the normal public entry.");
    assert.match(entry.headers.get("content-type"), /^text\/html/);
    await fixture.verify({ origin, restart });
  });
  console.log("Open Balance built-image template smoke passed with disposable PostgreSQL and controlled provider fixtures.");
}

try {
  await withFixture(verifyPreviewImage);
  await withFixture(verifyPublishedImage);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
