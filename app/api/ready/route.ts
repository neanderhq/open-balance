import journal from "@/drizzle/meta/_journal.json";
import { database } from "@/server/db";
import { json } from "@/server/http";

const tables = [
  "workspaces", "members", "invites", "customers", "invoices",
  "payments", "activity", "outbox", "auth_rates", "demo_catalog",
];

export async function GET() {
  const currentMigration = journal.entries.at(-1)?.when;
  try {
    if (currentMigration) {
      const query = {
        text: "select exists (select 1 from drizzle.__drizzle_migrations where created_at = $1) " +
          "and not exists (select 1 from unnest($2::text[]) as required(name) " +
          "where not coalesce(has_table_privilege(to_regclass(required.name), 'SELECT'), false)) as ready",
        values: [currentMigration, tables],
        query_timeout: 2500,
      };
      const { rows } = await database().query<{ ready: boolean }>(query);
      if (rows[0]?.ready) return json({ status: "ready" });
    }
  } catch {
    // Startup responses disclose neither database details nor connection failures.
  }
  return json({ status: "unavailable" }, 503);
}
