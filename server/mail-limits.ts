import type { PoolClient } from "pg";
import { one } from "./db";
import { HttpError } from "./http";

const day = 86_400;
const workspaceLimit = 20;
const initiatorLimit = 30;

type Budget = { scope: string; capacity: number; seconds: number };

function workspaceBudgets(stage: "queue" | "send", workspaceId: string, uid: string): Budget[] {
  return [
    { scope: stage + ":workspace:" + workspaceId, capacity: workspaceLimit, seconds: day },
    { scope: stage + ":initiator:" + uid, capacity: initiatorLimit, seconds: day },
  ];
}

// Lock scopes in a common order across replicas. Debit all scopes together,
// and commit dispatch debits before a provider attempt can have an unknown outcome.
async function reserve(client: PoolClient, budgets: Budget[]) {
  const keys = budgets.map(budget => budget.scope);
  for (const key of [...keys].sort()) {
    await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
  }
  const row = await one<{ resume_at: Date | null }>(client, `
    with limits as (
      select b.*, array(
        select stamp from unnest(d.submissions) as past(stamp)
        where stamp > statement_timestamp() - make_interval(secs => b.seconds)
        order by stamp
      ) as recent
      from unnest($1::text[], $2::int[], $3::int[]) as b(scope, capacity, seconds)
      left join delivery_limits d using (scope)
    ), blocked as (
      select max(recent[cardinality(recent) - capacity + 1] + make_interval(secs => seconds)) as resume_at
      from limits where cardinality(recent) >= capacity
    ), debit as (
      insert into delivery_limits(scope, submissions)
      select scope, array_append(recent, statement_timestamp()) from limits
      where (select resume_at from blocked) is null
      on conflict (scope) do update set submissions = excluded.submissions
    )
    select resume_at from blocked
  `, [keys, budgets.map(budget => budget.capacity), budgets.map(budget => budget.seconds)]);
  return row.resume_at;
}

export function reserveAdmission(client: PoolClient, workspaceId: string, uid: string) {
  return reserve(client, workspaceBudgets("queue", workspaceId, uid));
}

export async function requireAdmission(client: PoolClient, workspaceId: string, uid: string) {
  if (await reserveAdmission(client, workspaceId, uid)) {
    throw new HttpError(429, "The email limit has been reached. Try again later.");
  }
}

export function reserveDispatch(client: PoolClient, workspace: { id: string; uid: string } | null) {
  return reserve(client, workspace ? [
    ...workspaceBudgets("send", workspace.id, workspace.uid),
    { scope: "send:workspace-email", capacity: 120, seconds: 60 },
  ] : [
    { scope: "send:account-email", capacity: 60, seconds: 60 },
  ]);
}

// Filter saturated scopes before selecting the next batch so older invoices
// cannot keep unrelated workspaces out of the batch. Admission rechecks under lock.
export const reminderCapacity = `not exists (
  select 1 from delivery_limits d
  where (
    (d.scope = 'queue:workspace:' || i.workspace_id::text and
      (select count(*) from unnest(d.submissions) s(stamp)
       where stamp > statement_timestamp() - interval '24 hours') >= ${workspaceLimit})
    or
    (d.scope = 'queue:initiator:' || coalesce(i.issued_by, w.created_by) and
      (select count(*) from unnest(d.submissions) s(stamp)
       where stamp > statement_timestamp() - interval '24 hours') >= ${initiatorLimit})
  )
)`;
