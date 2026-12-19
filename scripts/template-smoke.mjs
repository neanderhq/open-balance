import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
const bundle = join(temporary, "environment");
const listenHost = listenUrl.hostname === "localhost" ? "127.0.0.1" : listenUrl.hostname;
const hostNetwork = process.platform === "linux";
const networking = hostNetwork
  ? ["--network", "host", "--env", `PORT=${listenUrl.port}`, "--env", `HOSTNAME=${listenHost.replace(/^\[|\]$/g, "")}`]
  : ["--publish", `${listenHost}:${listenUrl.port}:8080`];
let fixture;
let containerAttempted = false;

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

try {
  fixture = await createProductFixture({ origin, containerUrl, databaseUrl });
  const {
    NEANDER_AUTH_CREDENTIAL_MODE,
    NEANDER_AUTH_ACCOUNT_LINK_URL,
    NEANDER_STARTING_KEY_FILE: startingKeyFile,
    ...environment
  } = fixture.environment;
  const mountedKey = "/run/secrets/neander_starting_key";
  await writeFile(bundle, environmentLines({
    NEANDER_AUTH_CREDENTIAL_MODE,
    NEANDER_AUTH_ACCOUNT_LINK_URL,
    DATABASE_URL: containerUrl(databaseUrl),
    OPEN_BALANCE_ORIGIN: origin,
    OPEN_BALANCE_RUNTIME_SECRET: runtimeSecret,
  }), { mode: 0o444 });
  containerAttempted = true;
  await docker("docker", [
    "run", "--detach", "--pull=never", "--init", "--name", appContainer,
    "--mount", `type=bind,source=${bundle},target=/run/secrets/neander_environment,readonly`,
    "--mount", `type=bind,source=${startingKeyFile},target=${mountedKey},readonly`,
    "--env", `NEANDER_STARTING_KEY_FILE=${mountedKey}`,
    ...networking,
    ...Object.entries(environment).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
    image,
  ], { timeout: 60_000 });
  await waitReady(origin);
  await expectReadyDatabase();
  const entry = await fetch(origin, { signal: AbortSignal.timeout(5_000) });
  assert.ok(entry.ok, "The built image serves the normal public entry.");
  assert.match(entry.headers.get("content-type"), /^text\/html/);
  await fixture.verify({ origin, restart });
  console.log("Open Balance built-image template smoke passed with disposable PostgreSQL and controlled provider fixtures.");
} finally {
  try {
    if (containerAttempted) {
      await docker("docker", ["rm", "--force", appContainer], { timeout: 30_000 }).catch(error => {
        if (!error.stderr?.includes("No such container")) throw error;
      });
    }
  } finally {
    try {
      await fixture?.close();
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }
}
