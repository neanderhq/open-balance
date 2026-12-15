import type { PoolClient } from "pg";
import { one } from "./db";
import { HttpError } from "./http";

export type WorkspaceMailScope = { workspaceId: string; initiatingUid: string };

const day = 86_400;
const workspaceLimit = 20;
const accountLimit = 30;

export function reserveMailAdmission(client: PoolClient, scope: WorkspaceMailScope) {
  return reserve(client, [
    ["admit:workspace:" + scope.workspaceId, workspaceLimit, day],
    ["admit:actor:" + scope.initiatingUid, accountLimit, day],
  ]);
}

export async function requireMailAdmission(client: PoolClient, scope: WorkspaceMailScope) {
  if (await reserveMailAdmission(client, scope)) {
    throw new HttpError(429, "The email limit has been reached. Try again later.");
  }
}

export function reserveMailDispatch(client: PoolClient, scope: WorkspaceMailScope | null) {
  return reserve(client, scope ? [
    ["send:workspace:" + scope.workspaceId, workspaceLimit, day],
    ["send:actor:" + scope.initiatingUid, accountLimit, day],
    ["send:workspace-mail:day", 100, day],
    ["send:workspace-mail:second", 4, 1],
  ] : [
    ["send:account-mail:day", 50, day],
    ["send:account-mail:second", 2, 1],
  ]);
}

type Budget = [key: string, limit: number, seconds: number];

// Keep read and debit together across replicas. A denied reservation debits no scope.
// The timestamp arrays are bounded by their respective limits.
async function reserve(client: PoolClient, budgets: Budget[]) {
  for (const key of budgets.map(([key]) => key).sort()) {
    await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
  }
  const result = await one<{ retry_at: Date | null }>(client, `
    with current_usage as (
      select b.scope, b.capacity, b.seconds,
        array(select stamp from unnest(q.used_at) as t(stamp)
          where stamp > statement_timestamp() - make_interval(secs => b.seconds)
          order by stamp) as used_at
      from unnest($1::text[], $2::integer[], $3::integer[]) as b(scope, capacity, seconds)
      left join mail_quotas q using (scope)
    ), blocked as (
      select max(used_at[cardinality(used_at) - capacity + 1] + make_interval(secs => seconds)) as retry_at
      from current_usage where cardinality(used_at) >= capacity
    ), reserved as (
      insert into mail_quotas(scope, used_at)
      select scope, array_append(used_at, statement_timestamp()) from current_usage
      where (select retry_at from blocked) is null
      on conflict (scope) do update set used_at = excluded.used_at
    )
    select retry_at from blocked
  `, [budgets.map(([key]) => key), budgets.map(([, limit]) => limit), budgets.map(([, , seconds]) => seconds)]);
  return result.retry_at;
}

// The scheduler skips already saturated scopes before taking its limited invoice batch.
// Admission still rechecks both scopes under lock.
export const reminderAdmissionFilter = `and not exists (
  select 1 from mail_quotas q
  where (q.scope = 'admit:workspace:' || i.workspace_id::text or
         q.scope = 'admit:actor:' || coalesce(i.issued_by, w.created_by))
    and (select count(*) from unnest(q.used_at) as t(stamp)
      where stamp > statement_timestamp() - make_interval(secs => ${day})) >=
        case when q.scope = 'admit:workspace:' || i.workspace_id::text then ${workspaceLimit} else ${accountLimit} end
)`;
