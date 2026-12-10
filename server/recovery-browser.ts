import { createHmac, timingSafeEqual } from "node:crypto";
import { origin, secret } from "./config";

const name = "open_balance_recovery";
const lifetimeSeconds = 30 * 24 * 60 * 60;
const maxProofs = 4;
const maxProofLength = 12 + 1 + 43;
const epoch = () => Math.floor(Date.now() / 1000);

function signature(email: string, expires: number) {
  return createHmac("sha256", secret("recovery-browser"))
    .update(JSON.stringify([email, expires])).digest("base64url");
}

function proofs(cookieHeader: string | null | undefined, now: number) {
  const cookie = cookieHeader?.split(";").map(part => part.trim()).find(part => part.startsWith(name + "="));
  const value = cookie?.slice(name.length + 1);
  if (!value || value.length > maxProofs * (maxProofLength + 1) - 1) return [];
  return value.split("~").slice(0, maxProofs).flatMap(proof => {
    const match = proof.match(/^(\d{1,12})\.([A-Za-z0-9_-]{43})$/);
    if (!match) return [];
    const expires = Number(match[1]);
    return expires > now && expires <= now + lifetimeSeconds ? [{ expires, mac: match[2], proof }] : [];
  });
}

function matches(email: string, { expires, mac }: { expires: number; mac: string }) {
  return timingSafeEqual(Buffer.from(mac), Buffer.from(signature(email, expires)));
}

export function recoveryBrowserCookie(verifiedEmail: string, cookieHeader?: string | null) {
  if ((process.env.OPEN_BALANCE_RUNTIME_SECRET?.length ?? 0) < 32) return null;
  const now = epoch();
  const expires = now + lifetimeSeconds;
  const retained = proofs(cookieHeader, now).filter(proof => !matches(verifiedEmail, proof)).slice(0, maxProofs - 1);
  const value = [`${expires}.${signature(verifiedEmail, expires)}`, ...retained.map(entry => entry.proof)].join("~");
  const secure = origin().startsWith("https:") ? "; Secure" : "";
  return `${name}=${value}; Max-Age=${lifetimeSeconds}; Path=/api/app; HttpOnly; SameSite=Strict${secure}`;
}

export function canUseReservedRecovery(email: string, cookieHeader?: string | null) {
  return proofs(cookieHeader, epoch()).some(proof => matches(email, proof));
}
