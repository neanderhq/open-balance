import { Pool, type PoolClient, type QueryResultRow } from "pg";

let pool: Pool | undefined;
export function database() {
  if (!process.env.DATABASE_URL) throw new Error("Managed database is unavailable");
  if (!pool) {
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10, connectionTimeoutMillis: 4000 });
    pool.on("error", () => console.error("Open Balance idle database connection closed"));
  }
  return pool;
}

export async function transaction<T>(work: (client: PoolClient) => Promise<T>) {
  const client = await database().connect();
  try {
    await client.query("begin");
    await client.query("set local lock_timeout = '8s'");
    await client.query("set local time zone 'UTC'");
    const result = await work(client);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

export async function one<T extends QueryResultRow>(client: Pool | PoolClient, sql: string, args: unknown[] = []) {
  return (await client.query<T>(sql, args)).rows[0];
}

export async function logActivity(client: PoolClient, workspaceId: string, invoiceId: string | null, kind: string, actor: string | null, detail?: string) {
  await client.query(
    "insert into activity(workspace_id, invoice_id, kind, actor, detail) values ($1,$2,$3,$4,$5)",
    [workspaceId, invoiceId, kind, actor, detail ?? null],
  );
}
