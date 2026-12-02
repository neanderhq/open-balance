import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createProductFixture } from "./product-smoke.mjs";
import { freePort, waitReady } from "./test-server.mjs";

if (!process.env.DATABASE_URL) throw new Error("Set DATABASE_URL to an isolated migrated database with the fictional seed catalog.");
const port=await freePort();
const origin="http://127.0.0.1:"+port;
const fixture=await createProductFixture({origin,containerUrl:value=>value});
const secret=randomBytes(32).toString("hex");
let child;
async function stop() {
  if (child && child.exitCode === null) {
    await new Promise(resolve=>{child.once("exit",resolve);child.kill("SIGTERM");});
  }
}
async function start() {
  await stop();
  child=spawn(process.execPath,[".next/standalone/server.js"],{
    stdio:"inherit",
    env:{...process.env,...fixture.environment,PORT:String(port),HOSTNAME:"127.0.0.1",
      OPEN_BALANCE_ORIGIN:origin,OPEN_BALANCE_RUNTIME_SECRET:secret,NODE_ENV:"production"},
  });
  await waitReady(origin);
}
try {
  await start();
  await fixture.verify({origin,restart:start});
  console.log("Open Balance built-app product smoke passed.");
} finally {
  await stop();
  await fixture.close();
}
