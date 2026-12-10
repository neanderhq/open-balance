import { createHmac, timingSafeEqual } from "node:crypto";
import { origin, secret } from "./config";

const name = "open_balance_recovery";
const lifetimeSeconds = 30 * 24 * 60 * 60;
const maxProofs = 4;
const maxProofLength = 12 + 1 + 36 + 1 + 43;
const epoch = () => Math.floor(Date.now() / 1000);

function eligibleForReserve(email: string) {
  return (process.env.OPEN_BALANCE_RECOVERY_RECIPIENTS ?? "").split(",")
    .some(address => address.trim().toLowerCase() === email.toLowerCase());
}

function signature(email: string, workspaceId: string, expires: number) {
  return createHmac("sha256", secret("recovery-browser"))
    .update(JSON.stringify([2, email, workspaceId, expires])).digest("base64url");
}

function proofs(cookieHeader: string | null | undefined, now: number) {
  const cookie = cookieHeader?.split(";").map(part => part.trim()).find(part => part.startsWith(name + "="));
  const value = cookie?.slice(name.length + 1);
  if (!value || value.length > maxProofs * (maxProofLength + 1) - 1) return [];
  return value.split("~").slice(0, maxProofs).flatMap(proof => {
    const match = proof.match(/^(\d{1,12})\.([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.([A-Za-z0-9_-]{43})$/);
    if (!match) return [];
    const expires = Number(match[1]);
    return expires > now && expires <= now + lifetimeSeconds ? [{ expires, workspaceId: match[2], mac: match[3], proof }] : [];
  });
}

function matches(email: string, { expires, mac, workspaceId }: { expires: number; mac: string; workspaceId: string }) {
  return timingSafeEqual(Buffer.from(mac), Buffer.from(signature(email, workspaceId, expires)));
}

export function recoveryBrowserCookie(verifiedEmail: string, workspaceId: string, authenticatedAt: number, cookieHeader?: string | null) {
  if (!eligibleForReserve(verifiedEmail) || (process.env.OPEN_BALANCE_RUNTIME_SECRET?.length ?? 0) < 32) return null;
  const now = epoch();
  const expires = authenticatedAt + lifetimeSeconds;
  if (!Number.isSafeInteger(authenticatedAt) || authenticatedAt > now || expires <= now) return null;
  const retained = proofs(cookieHeader, now).filter(proof => !matches(verifiedEmail, proof)).slice(0, maxProofs - 1);
  const value = [`${expires}.${workspaceId}.${signature(verifiedEmail, workspaceId, expires)}`, ...retained.map(entry => entry.proof)].join("~");
  const secure = origin().startsWith("https:") ? "; Secure" : "";
  const maxAge = Math.max(expires, ...retained.map(entry => entry.expires)) - now;
  return `${name}=${value}; Max-Age=${maxAge}; Path=/api/app; HttpOnly; SameSite=Strict${secure}`;
}

export function reservedRecoveryWorkspace(email: string, cookieHeader?: string | null) {
  if (!eligibleForReserve(email)) return;
  return proofs(cookieHeader, epoch()).find(proof => matches(email, proof))?.workspaceId;
}
