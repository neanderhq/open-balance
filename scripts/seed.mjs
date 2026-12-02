import { readFile } from "node:fs/promises";
import pg from "pg";

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required.");
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
try {
  const sample = await readFile(new URL("../fixtures/demo.json", import.meta.url), "utf8");
  await db.query("insert into demo_catalog(version,data) values ('v1',$1) on conflict(version) do nothing", [sample]);
  process.stderr.write("Open Balance fictional seed is available.\n");
} finally {
  await db.end();
}
