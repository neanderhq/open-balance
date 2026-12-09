import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";
import { assertStartupReadiness, freePort, waitReady } from "./test-server.mjs";

const exec = promisify(execFile);
const docker = async (...args) => (await exec("docker", args, { timeout: 60_000 })).stdout.trim();
const image = process.env.NEANDER_TEMPLATE_IMAGE || "neander-app-starter:ci";
const prefix = "startup-check-" + randomUUID();
const database = prefix + "-db";
const app = prefix + "-app";
const port = await freePort();
const origin = "http://127.0.0.1:" + port;
const password = randomBytes(24).toString("hex");
const dockerUrl = host => "postgresql://fixture:" + password + "@" + host + "/template";
const cleanup = [];
try {
  await docker("network", "create", prefix);
  cleanup.unshift(["network", "rm", prefix]);
  await docker("run", "--detach", "--name", database, "--network", prefix, "--publish", "127.0.0.1::5432",
    "--env", "POSTGRES_USER=fixture", "--env", "POSTGRES_PASSWORD=" + password,
    "--env", "POSTGRES_DB=template", "postgres:16-alpine");
  cleanup.unshift(["rm", "--force", database]);
  const dbAddress = await docker("port", database, "5432/tcp");
  for (let attempt = 0; ; attempt++) {
    try {
      await docker("exec", database, "pg_isready", "-h", "127.0.0.1", "-U", "fixture", "-d", "template");
      break;
    } catch (error) {
      if (attempt === 59) throw error;
      await pause(250);
    }
  }

  await docker("run", "--detach", "--name", app, "--network", prefix,
    "--publish", "127.0.0.1:" + port + ":8080", "--env", "DATABASE_URL=" + dockerUrl(database + ":5432"), image);
  cleanup.unshift(["rm", "--force", app]);
  await waitReady(origin);
  await assertStartupReadiness(origin, 503);
  const env = { ...process.env, DATABASE_URL: dockerUrl(dbAddress) };
  await exec(process.execPath, [".neander/migrate.mjs"], { env, timeout: 60_000 });
  await assertStartupReadiness(origin, 200);
  console.log("PASS: packaged startup probe returned HTTP 503 before migration and HTTP 200 afterward.");

} finally {
  for (const operation of cleanup) await docker(...operation);
}
