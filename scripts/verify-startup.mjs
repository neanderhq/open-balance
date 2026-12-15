import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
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
const schedulePath = "/schedules/open-balance-dispatch";
const scheduleArn = "arn:aws:scheduler:ap-south-1:000000000000:schedule/startup-fixture/open-balance-dispatch";
let schedulerAvailable = false;
let failedRegistrations = 0;
let scheduleCreated = false;
const scheduler = createServer((request, response) => {
  const path = new URL(request.url, "http://localhost").pathname;
  response.setHeader("content-type", "application/json");
  if (path === schedulePath && request.method === "GET") {
    response.writeHead(404, { "x-amzn-errortype": "ResourceNotFoundException" });
    response.end(JSON.stringify({ message: "Fixture schedule has not been created" }));
  } else if (path === schedulePath && request.method === "POST") {
    request.resume();
    if (schedulerAvailable) {
      scheduleCreated = true;
      response.end(JSON.stringify({ ScheduleArn: scheduleArn }));
    } else {
      failedRegistrations++;
      response.writeHead(503);
      response.end(JSON.stringify({ message: "Fixture scheduler unavailable" }));
    }
  } else {
    response.writeHead(400);
    response.end(JSON.stringify({ message: "Unexpected scheduler request" }));
  }
});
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

  await new Promise((resolve, reject) => scheduler.listen(0, "0.0.0.0", resolve).once("error", reject));
  await docker("run", "--detach", "--name", app, "--network", prefix,
    "--add-host", "host.docker.internal:host-gateway",
    "--publish", "127.0.0.1:" + port + ":8080",
    "--env", "DATABASE_URL=" + dockerUrl(database + ":5432"),
    "--env", "OPEN_BALANCE_ORIGIN=https://startup.example.test",
    "--env", "OPEN_BALANCE_RUNTIME_SECRET=" + randomBytes(32).toString("hex"),
    "--env", "OPEN_BALANCE_TICK_ARN=arn:aws:lambda:ap-south-1:000000000000:function:startup-fixture",
    "--env", "AWS_SCHEDULER_GROUP=startup-fixture",
    "--env", "AWS_SCHEDULER_EXECUTION_ROLE_ARN=arn:aws:iam::000000000000:role/startup-fixture",
    "--env", "AWS_REGION=ap-south-1",
    "--env", "AWS_ACCESS_KEY_ID=fixture-key",
    "--env", "AWS_SECRET_ACCESS_KEY=fixture-secret",
    "--env", "AWS_ENDPOINT_URL=http://host.docker.internal:" + scheduler.address().port,
    image);
  cleanup.unshift(["rm", "--force", app]);
  await waitReady(origin);
  await assertStartupReadiness(origin, 503);
  assert.equal(failedRegistrations, 0, "Registration must wait for database migration");
  const env = { ...process.env, DATABASE_URL: dockerUrl(dbAddress) };
  await exec(process.execPath, [".neander/migrate.mjs"], { env, timeout: 60_000 });
  const remindersEnabled = await docker("exec", database, "psql", "-v", "ON_ERROR_STOP=1", "-U", "fixture", "-d", "template", "-Atq",
    "-c", "insert into workspaces (created_by,name,billing_email) values ('fixture','Startup fixture','startup@example.test') returning reminders_enabled");
  assert.equal(remindersEnabled, "f");
  for (let attempt = 0; attempt < 100 && failedRegistrations === 0; attempt++) await pause(200);
  assert.ok(failedRegistrations > 0, "Expected the packaged app to attempt registration with reminders disabled");
  await assertStartupReadiness(origin, 503);

  schedulerAvailable = true;
  await assertStartupReadiness(origin, 200);
  assert.ok(scheduleCreated, "Readiness requires a successful scheduler registration");
  console.log("PASS: packaged startup stayed at HTTP 503 through migration and scheduler failure, then returned HTTP 200 after registration with reminders disabled.");

} finally {
  try {
    for (const operation of cleanup) await docker(...operation);
  } finally {
    if (scheduler.listening) await new Promise(resolve => scheduler.close(resolve));
  }
}
