import { applicationDefault, getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import type { Pool, PoolClient } from "pg";
import { one } from "./db";
import { HttpError } from "./http";

const authAppName = "open-balance-auth";
export function authConfig() {
  const projectId = process.env.NEANDER_AUTH_PROJECT_ID;
  const tenantId = process.env.NEANDER_AUTH_TENANT_ID;
  const apiKey = process.env.NEANDER_AUTH_API_KEY;
  const authDomain = process.env.NEANDER_AUTH_DOMAIN;
  if (!projectId || !tenantId || !apiKey || !authDomain) return null;
  const appOrigin = process.env.OPEN_BALANCE_ORIGIN || "";
  const emulatorUrl = /^http:\/\/(?:localhost|127\.0\.0\.1):\d+$/.test(appOrigin) && process.env.FIREBASE_AUTH_EMULATOR_HOST
    ? process.env.OPEN_BALANCE_LOCAL_AUTH_URL
    : undefined;
  return { projectId, tenantId, apiKey, authDomain, emulatorUrl, demo: process.env.OPEN_BALANCE_DEMO === "1" };
}

export function nativeAuth() {
  const config = authConfig();
  if (!config) throw new Error("Managed identity platform is unavailable");
  const app = getApps().find(item => item.name === authAppName) ??
    initializeApp({ projectId: config.projectId, credential: applicationDefault() }, authAppName);
  return getAuth(app).tenantManager().authForTenant(config.tenantId);
}

export type Actor = { uid: string; email: string; verified: boolean; authenticatedAt: number };
export async function identity(request: Request, requireVerified = true): Promise<Actor> {
  const token = request.headers.get("authorization")?.match(/^Bearer ([A-Za-z0-9_.-]+)$/)?.[1];
  if (!token || token.length > 12000) throw new HttpError(401, "Sign in to continue.");
  const auth = nativeAuth();
  let decoded;
  try {
    decoded = await auth.verifyIdToken(token, true);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (["auth/internal-error", "app/invalid-credential", "app/network-error"].includes(code ?? "")) throw error;
    throw new HttpError(401, "Sign in again to continue.");
  }
  if (!decoded.email) throw new HttpError(403, "Use an account with an email address.");
  if (requireVerified && !decoded.email_verified) throw new HttpError(403, "Verify your email to enter your workspace.");
  return { uid: decoded.uid, email: decoded.email.toLowerCase(), verified: decoded.email_verified === true, authenticatedAt: decoded.auth_time };
}

export type Membership = { id: string; name: string; role: "owner" | "finance"; billing_email: string; reminder_days: number[]; reminders_enabled: boolean; demo_loaded: boolean };
export async function access(client: Pool | PoolClient, actor: Actor, workspaceId: string, owner = false, lock = false) {
  const sql = "select w.id,w.name,w.billing_email,w.reminder_days,w.reminders_enabled,w.demo_loaded,m.role " +
    "from members m join workspaces w on w.id=m.workspace_id where m.uid=$1 and m.active and w.id=$2" +
    (lock ? " for share of m" : "");
  const member = await one<Membership>(client, sql, [actor.uid, workspaceId]);
  if (!member) throw new HttpError(404, "Workspace unavailable.");
  if (owner && member.role !== "owner") throw new HttpError(403, "Only a workspace owner can do that.");
  return member;
}
