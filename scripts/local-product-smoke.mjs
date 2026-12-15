import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { randomBytes } from "node:crypto";
import { createProductFixture } from "./product-smoke.mjs";
import { freePort, waitReady } from "./test-server.mjs";

if (!process.env.DATABASE_URL) throw new Error("Set DATABASE_URL to an isolated migrated database with the fictional seed catalog.");
const port=await freePort();
const origin="http://127.0.0.1:"+port;
const fixture=await createProductFixture({origin,containerUrl:value=>value,databaseUrl:process.env.DATABASE_URL});
const secret=randomBytes(32).toString("hex");
let child;
async function stop() {
  if (child && child.exitCode === null) {
    await new Promise(resolve=>{child.once("exit",resolve);child.kill("SIGTERM");});
  }
}
async function start(desktopPreview = false) {
  await stop();
  child=spawn(process.execPath,[".next/standalone/server.js"],{
    stdio:"inherit",
    env:{...process.env,...fixture.environment,PORT:String(port),HOSTNAME:"127.0.0.1",
      ...(desktopPreview ? {OPEN_BALANCE_LOCAL_AUTH_URL:""} : {}),
      OPEN_BALANCE_ORIGIN:origin,OPEN_BALANCE_RUNTIME_SECRET:secret,NODE_ENV:"production"},
  });
  await waitReady(origin);
}
try {
  await start();
  await fixture.verify({origin,restart:async ({desktopPreview = false} = {}) => {
    if (desktopPreview) return start(true);
    const postgres = process.env.OPEN_BALANCE_TEST_POSTGRES_CONTAINER;
    await stop();
    if (postgres) {
      await promisify(execFile)("docker",["restart",postgres],{timeout:25_000});
      for (let attempt=0;attempt<40;attempt++) {
        const client=new pg.Client({connectionString:process.env.DATABASE_URL,connectionTimeoutMillis:500});
        try {
          await client.connect();
          await client.query("select 1");
          break;
        } catch (error) {
          if (attempt===39) throw error;
          await delay(250);
        } finally { await client.end(); }
      }
    }
    await start();
  }});
  console.log("Open Balance built-app product smoke passed.");
} finally {
  await stop();
  await fixture.close();
}
