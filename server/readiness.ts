import journal from "../drizzle/meta/_journal.json";
import { database } from "./db";
import { ensureSchedule } from "./scheduler";

const tables = [
  "workspaces", "members", "invites", "customers", "invoices",
  "payments", "activity", "outbox", "auth_rates", "demo_catalog", "mail_budgets",
];

export async function dependenciesReady() {
  const currentMigration = journal.entries.at(-1)?.when;
  if (!currentMigration) return false;
  try {
    const query = {
      text: "select exists (select 1 from drizzle.__drizzle_migrations where created_at = $1) " +
        "and not exists (select 1 from unnest($2::text[]) as required(name) " +
        "where not coalesce(has_table_privilege(to_regclass(required.name), 'SELECT'), false)) as ready",
      values: [currentMigration, tables],
      query_timeout: 2500,
    };
    const { rows } = await database().query<{ ready: boolean }>(query);
    return rows[0]?.ready === true;
  } catch {
    return false;
  }
}

// Next bundles instrumentation and route handlers separately.
const runtime = globalThis as typeof globalThis & { openBalanceStartup?: { started: boolean; ready: boolean } };
const startup = runtime.openBalanceStartup ??= { started: false, ready: false };

export function startReadiness() {
  if (startup.started || !process.env.DATABASE_URL) return;
  startup.started = true;
  void checkStartup();
}

async function checkStartup() {
  if (await dependenciesReady()) {
    try {
      // Deferred deliveries need a worker even when overdue reminders are off.
      if (process.env.OPEN_BALANCE_ORIGIN?.startsWith("https://") && process.env.OPEN_BALANCE_TICK_ARN) await ensureSchedule();
      startup.ready = true;
      return;
    } catch {
      // Retry registration while the managed scheduler is becoming available.
    }
  }
  setTimeout(() => void checkStartup(), 1_000).unref();
}

export function startupReady() {
  return startup.ready;
}
