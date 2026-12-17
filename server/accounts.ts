import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { managedAccountCode } from "./account-links";
import { access, type Actor } from "./auth";
import { allowRecipient, origin, requireRecipient, secret } from "./config";
import { database, logActivity, one, transaction } from "./db";
import { dispatch } from "./deliveries";
import { HttpError } from "./http";
import { composeMail, enqueue, mailLimitReached, reserveMailAdmission } from "./mail";
import { reservedRecoveryWorkspace } from "./recovery-browser";
import { email, workspaceInput } from "./validation";

export async function listWorkspaces(actor: Actor) {
  const { rows } = await database().query<{id: string; name: string; role: string; recovery_eligible: boolean}>(
    "select w.id,w.name,m.role, " +
    "(w.created_at <= statement_timestamp() - interval '7 days' and lower(m.email) = $2) as recovery_eligible " +
    "from members m join workspaces w on w.id=m.workspace_id where m.uid=$1 and m.active order by w.name,w.id",
    [actor.uid, actor.email]);
  const workspaces = rows.map(({ id, name, role }) => ({ id, name, role }));
  return { workspaces, recoveryWorkspaceId: rows.find(row => row.recovery_eligible)?.id };
}

export async function createWorkspace(actor: Actor, value: unknown) {
  const data = workspaceInput.parse(value);
  return await transaction(async client => {
    const row = await one<{ id: string }>(client,
      "insert into workspaces(created_by,name,billing_email) values ($1,$2,$3) on conflict(created_by) do nothing returning id",
      [actor.uid, data.name, data.billingEmail]);
    if (!row) {
      const existing = await one<{ id: string }>(client, "select id from workspaces where created_by=$1", [actor.uid]);
      return existing!;
    }
    await client.query("insert into members(workspace_id,uid,email,role) values ($1,$2,$3,'owner')", [row.id, actor.uid, actor.email]);
    await logActivity(client, row.id, null, "workspace-created", actor.email);
    return row;
  });
}

const resetBudgetPrefix = "reset-budget:";
const resetAggregateLimit = 30;
const publicResetLimit = 24;
const workspaceResetReserve = 2;
const maxVerifiedRequestsPerWorkspace = 2;
const publicResetRetryDelays = [30, 75, 150, 200];
const resetBudgetBusy = Symbol("reset budget busy");
const staleRecoveryProof = Symbol("stale recovery proof");
let publicResetAdmissions = 0;
let verifiedAdmissionHeld = false;
const verifiedResetRecipients = new Set<string>();
const verifiedWorkspaceRequests = new Map<string, number>();
const verifiedResetWaiters = new Set<() => void>();

async function acquireVerifiedReset() {
  if (!verifiedAdmissionHeld) {
    verifiedAdmissionHeld = true;
    return true;
  }
  if (verifiedResetWaiters.size >= 4) return false;
  return new Promise<boolean>(resolve => {
    const next = () => {
      clearTimeout(timeout);
      verifiedResetWaiters.delete(next);
      resolve(true);
    };
    const timeout = setTimeout(() => {
      verifiedResetWaiters.delete(next);
      resolve(false);
    }, 1200);
    verifiedResetWaiters.add(next);
  });
}

function removeVerifiedReset(workspaceId: string, address: string) {
  verifiedResetRecipients.delete(address);
  const remaining = (verifiedWorkspaceRequests.get(workspaceId) ?? 1) - 1;
  if (remaining) verifiedWorkspaceRequests.set(workspaceId, remaining);
  else verifiedWorkspaceRequests.delete(workspaceId);
}

async function reserveAuthRequest(kind: "verify" | "reset", address: string, client: PoolClient | ReturnType<typeof database>) {
  const hash = createHmac("sha256", secret("auth-rate")).update(kind + ":" + address).digest("hex");
  const row = await one<{ requested_at: Date }>(client,
    "insert into auth_rates(rate_key,requested_at) values ($1,statement_timestamp()) " +
    "on conflict(rate_key) do update set requested_at=excluded.requested_at " +
    "where auth_rates.requested_at<excluded.requested_at-interval '2 minutes' returning requested_at", [hash]);
  return row && { key: kind + ":" + hash + ":" + row.requested_at.getTime() };
}

async function reserveResetRequest(address: string, workspaceId?: string) {
  if (workspaceId) {
    const workspaceRequests = verifiedWorkspaceRequests.get(workspaceId) ?? 0;
    if (verifiedResetRecipients.has(address)) return;
    if (workspaceRequests >= maxVerifiedRequestsPerWorkspace) return resetBudgetBusy;
    verifiedResetRecipients.add(address);
    verifiedWorkspaceRequests.set(workspaceId, workspaceRequests + 1);
    if (!await acquireVerifiedReset()) {
      removeVerifiedReset(workspaceId, address);
      return resetBudgetBusy;
    }
  } else {
    if (publicResetAdmissions >= 2) return resetBudgetBusy;
    publicResetAdmissions++;
  }
  try {
    const reserve = () => transaction(async client => {
      let workspacePrefix: string | null = null;
      if (workspaceId) {
        await client.query("set local lock_timeout = '1s'");
        const membership = await one(client,
          "select m.uid from members m join workspaces w on w.id=m.workspace_id " +
          "where m.workspace_id=$1 and lower(m.email)=$2 and m.active " +
          "and w.created_at<=statement_timestamp()-interval '7 days' limit 1 for share of m", [workspaceId,address]);
        if (!membership) return staleRecoveryProof;
        workspacePrefix = resetBudgetPrefix + createHmac("sha256", secret("auth-rate")).update(workspaceId).digest("hex") + ":";
        await client.query("select pg_advisory_xact_lock(21576241, 1)");
      } else {
        const lock = await one<{ acquired: boolean }>(client, "select pg_try_advisory_xact_lock(21576241, 1) as acquired");
        if (!lock?.acquired) return resetBudgetBusy;
      }
      await client.query("delete from auth_rates where requested_at<statement_timestamp()-interval '2 minutes'");
      const usage = await one<{ aggregate: number; workspace: number }>(client,
        "select count(*)::int as aggregate, count(*) filter (where starts_with(rate_key,$2))::int as workspace " +
        "from auth_rates where starts_with(rate_key,$1)", [resetBudgetPrefix,workspacePrefix]);
      const needsReserve = usage!.aggregate >= publicResetLimit;
      if (usage!.aggregate >= resetAggregateLimit ||
          (needsReserve && (!workspacePrefix || usage!.workspace >= workspaceResetReserve))) return;

      const reservation = await reserveAuthRequest("reset", address, client);
      if (reservation) {
        await client.query("insert into auth_rates(rate_key,requested_at) values ($1,statement_timestamp())",
          [(needsReserve ? workspacePrefix! : resetBudgetPrefix) + randomUUID()]);
      }
      return reservation;
    });
    let reservation = await reserve();
    for (const retryDelay of publicResetRetryDelays) {
      if (reservation !== resetBudgetBusy) break;
      // A retry starts a new transaction after the delay, leaving the connection free.
      await delay(retryDelay);
      reservation = await reserve();
    }
    return reservation;
  } catch (error) {
    if (workspaceId && (error as { code?: string })?.code === "55P03") return resetBudgetBusy;
    throw error;
  } finally {
    if (workspaceId) {
      removeVerifiedReset(workspaceId, address);
      const next = verifiedResetWaiters.values().next().value;
      if (next) next();
      else verifiedAdmissionHeld = false;
    } else {
      publicResetAdmissions--;
    }
  }
}

export async function sendAccountEmail(kind: "verify" | "reset", input: { actor: Actor } | { email: unknown; recoveryCookie?: string | null }) {
  const target = "actor" in input ? input.actor.email : email.parse(input.email);
  if (("actor" in input && input.actor.verified) || !allowRecipient(target)) return { requested: true };
  let reservation = "actor" in input ? await reserveAuthRequest(kind, target, database()) :
    await reserveResetRequest(target, reservedRecoveryWorkspace(target, input.recoveryCookie));
  if (reservation === staleRecoveryProof) reservation = await reserveResetRequest(target);
  if (reservation === resetBudgetBusy) throw new HttpError(429,"Password reset is busy. Wait a moment and try again.");
  if (!reservation || reservation === staleRecoveryProof) return { requested: true };
  const appOrigin = origin();
  const code = await managedAccountCode(kind, target);
  if (code === null) return { requested: true };
  const mode = kind === "verify" ? "verifyEmail" : "resetPassword";
  const url = appOrigin + "/account-action#" + new URLSearchParams({ mode, oobCode: code });
  const isVerify = kind === "verify";
  const id = await transaction(client => enqueue(client, {
    key: reservation.key, kind, expires: new Date(Date.now() + 15 * 60 * 1000),
    mail: composeMail({
      recipient: target,
      subject: isVerify ? "Verify your Open Balance email" : "Reset your Open Balance password",
      preview: isVerify ? "Confirm your email address to enter your workspace." : "Use this link to choose a new password.",
      heading: isVerify ? "Verify your email" : "Reset your password",
      paragraphs: [isVerify ? "Confirm this email address to create or join a workspace." : "We received a request to reset your Open Balance password."],
      action: { label: isVerify ? "Verify email address" : "Choose a new password", url },
      footer: "Identity Platform checks this one-time link. If you did not request it, you can ignore this message.",
    }),
  }));
  if (id) await dispatch(id);
  return { requested: true };
}

export async function inviteFinance(actor: Actor, workspaceId: string, value: unknown) {
  const data = z.object({ email }).parse(value);
  requireRecipient(data.email);
  const id = await transaction(async client => {
    const workspace = await access(client, actor, workspaceId, true, true);
    await client.query("select id from workspaces where id=$1 for update", [workspaceId]);
    if (await one(client, "select uid from members where workspace_id=$1 and email=$2 and active", [workspaceId, data.email])) {
      throw new HttpError(409, "This person already belongs to the workspace.");
    }
    const pending = await one<{ id: string; delivery_id: string; state: string }>(client,
      "select i.id,o.id as delivery_id,o.state from invites i join outbox o on o.invite_id=i.id " +
      "where i.workspace_id=$1 and i.email=$2 and i.used_at is null and i.revoked_at is null and i.expires_at>now()",
      [workspaceId, data.email]);
    if (pending) {
      if (pending.state === "rejected") {
        const retry = await client.query("update outbox set state='queued',available_at=now(),attempts=0,initiator_uid=$2 " +
          "where id=$1 and state='rejected'", [pending.delivery_id, actor.uid]);
        if (retry.rowCount && !(await reserveMailAdmission(client, workspaceId, actor.uid))) throw mailLimitReached();
      }
      return pending.delivery_id;
    }
    const token = randomBytes(32).toString("base64url");
    const expiry = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const created = await one<{ id: string }>(client,
      "insert into invites(workspace_id,email,token_hash,expires_at) values ($1,$2,$3,$4) returning id",
      [workspaceId, data.email, createHash("sha256").update(token).digest(), expiry]);
    const url = origin() + "/#invite=" + token;
    await logActivity(client, workspaceId, null, "finance-invited", actor.email, data.email);
    return await enqueue(client, { key: "invite:" + created.id, kind: "invite", workspaceId, initiatorUid: actor.uid, inviteId: created.id, expires: expiry,
      mail: composeMail({
        recipient: data.email,
        subject: "Join " + workspace.name + " in Open Balance",
        preview: "You were invited to join the finance team.",
        heading: "You’re invited to " + workspace.name,
        paragraphs: ["Join as a Finance member to manage customers, issue invoices and record external payments.", "Sign in using this invited email address."],
        action: { label: "Accept Finance invitation", url },
        footer: "This invitation expires in seven days and can be used once. If you were not expecting it, you can ignore it.",
      }) });
  });
  if (id) await dispatch(id);
  return await one<{ state: string }>(database(), "select state from outbox where id=$1", [id]);
}

export async function acceptInvite(actor: Actor, value: unknown) {
  const data = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).parse(value);
  return await transaction(async client => {
    const invite = await one<{ id: string; workspace_id: string; email: string }>(client,
      "select id,workspace_id,email from invites where token_hash=$1 and used_at is null and revoked_at is null and expires_at>now() for update",
      [createHash("sha256").update(data.token).digest()]);
    if (!invite || invite.email !== actor.email) throw new HttpError(404, "This invitation is unavailable for your signed-in email.");
    await client.query("insert into members(workspace_id,uid,email,role) values ($1,$2,$3,'finance') " +
      "on conflict(workspace_id,email) do update set uid=excluded.uid,active=true where members.role='finance'",
      [invite.workspace_id, actor.uid, actor.email]);
    await client.query("update invites set used_at=now() where id=$1", [invite.id]);
    await logActivity(client, invite.workspace_id, null, "finance-joined", actor.email);
    return { id: invite.workspace_id };
  });
}

export async function revokeInvite(actor: Actor, workspaceId: string, inviteId: string) {
  await transaction(async client => {
    await access(client, actor, workspaceId, true, true);
    const revoked = await one(client,
      "update invites set revoked_at=now() where workspace_id=$1 and id=$2 " +
      "and used_at is null and revoked_at is null and expires_at>now() returning id", [workspaceId, inviteId]);
    if (!revoked) throw new HttpError(404, "This invitation is unavailable.");
    await client.query("update outbox set state='cancelled' where workspace_id=$1 and invite_id=$2 " +
      "and state in ('queued','processing','rejected')", [workspaceId, inviteId]);
  });
  return { revoked: true };
}

export async function team(client: PoolClient, workspaceId: string) {
  const members = await client.query("select uid,email,role from members where workspace_id=$1 and active order by role desc,email", [workspaceId]);
  const invites = await client.query("select i.id,i.email,i.expires_at,o.state from invites i join outbox o on i.id=o.invite_id " +
    "where i.workspace_id=$1 and i.used_at is null and i.revoked_at is null and i.expires_at>now() order by i.created_at desc", [workspaceId]);
  return { members: members.rows, invites: invites.rows };
}

export async function removeFinance(actor: Actor, workspaceId: string, uid: string) {
  await transaction(async client => {
    await access(client, actor, workspaceId, true, true);
    const removed = await one<{ email: string }>(client,
      "update members set active=false where workspace_id=$1 and uid=$2 and role='finance' and active returning email", [workspaceId, uid]);
    if (!removed) throw new HttpError(404, "Finance member unavailable.");
    await logActivity(client, workspaceId, null, "finance-removed", actor.email, removed.email);
  });
  return { removed: true };
}
