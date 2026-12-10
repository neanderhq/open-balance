import { createHmac, timingSafeEqual } from "node:crypto";
import { origin, secret } from "./config";

const name = "open_balance_recovery";
const lifetimeSeconds = 30 * 24 * 60 * 60;
const epoch = () => Math.floor(Date.now() / 1000);

function signature(email: string, expires: number) {
  return createHmac("sha256", secret("recovery-browser"))
    .update(JSON.stringify([email, expires])).digest("base64url");
}

export function recoveryBrowserCookie(verifiedEmail: string) {
  if ((process.env.OPEN_BALANCE_RUNTIME_SECRET?.length ?? 0) < 32) return null;
  const expires = epoch() + lifetimeSeconds;
  const secure = origin().startsWith("https:") ? "; Secure" : "";
  return `${name}=${expires}.${signature(verifiedEmail, expires)}; Max-Age=${lifetimeSeconds}; Path=/api/app/reset; HttpOnly; SameSite=Strict${secure}`;
}

export function canUseReservedRecovery(email: string, cookieHeader?: string | null) {
  const cookie = cookieHeader?.split(";").map(part => part.trim()).find(part => part.startsWith(name + "="));
  const match = cookie?.slice(name.length + 1).match(/^(\d{1,12})\.([A-Za-z0-9_-]{43})$/);
  if (!match) return false;
  const expires = Number(match[1]);
  const now = epoch();
  if (expires <= now || expires > now + lifetimeSeconds) return false;
  return timingSafeEqual(Buffer.from(match[2]), Buffer.from(signature(email, expires)));
}
