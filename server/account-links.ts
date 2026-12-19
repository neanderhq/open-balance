import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { isAbsolute } from "node:path";
import { z } from "zod";

const requireRuntime = createRequire("/run/secrets/package.json");
const accountPath = "/cloud/auth/account-link";
const result = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("issued"), code: z.string().regex(/^[!-~]{1,2048}$/) }),
  z.strictObject({ status: z.literal("no_action") }),
]);

export async function managedAccountCode(purpose: "verify" | "reset", email: string) {
  try {
    const configured = process.env.NEANDER_AUTH_ACCOUNT_LINK_URL;
    const mode = process.env.NEANDER_AUTH_CREDENTIAL_MODE;
    if (!configured && !mode) {
      const helper = process.env.NEANDER_PREVIEW_ACCOUNT_LINK_HELPER;
      if (!helper || !isAbsolute(helper)) throw new Error("Preview account link is unavailable");
      const code = await requireRuntime(helper).requestPreviewAccountLink(purpose, email);
      if (code === null) return null;
      const outcome = result.parse({status: "issued", code});
      return outcome.status === "issued" ? outcome.code : null;
    }
    const url = new URL(configured ?? "");
    if (url.pathname !== accountPath || url.username || url.password || url.search || url.hash) throw new Error("Invalid account link endpoint");
    const local = mode === undefined && process.env.FIREBASE_AUTH_EMULATOR_HOST &&
      /^http:\/\/(?:localhost|127\.0\.0\.1):\d+$/.test(process.env.OPEN_BALANCE_ORIGIN ?? "") &&
      url.protocol === "http:" && ["127.0.0.1", "host.docker.internal"].includes(url.hostname);
    const headers: Record<string, string> = {"content-type": "application/json"};
    if (!local) {
      const runtime = URL.parse(process.env.NEANDER_PUBLISHED_RUNTIME_URL ?? "");
      if (mode !== "app-pass" || runtime?.protocol !== "https:" || runtime.href !== `${runtime.origin}/` ||
          url.href !== new URL(accountPath, runtime).href) throw new Error("Invalid account link endpoint");
      const keyFile = process.env.NEANDER_STARTING_KEY_FILE;
      if (!keyFile) throw new Error("Account link is unavailable");
      const key = (await readFile(keyFile, "utf8")).trim();
      if (!/^[A-Za-z0-9_-]{43}$/.test(key)) throw new Error("Account link is unavailable");
      headers.authorization = `Bearer ${key}`;
    }
    const response = await fetch(url, {
      method: "POST", headers, body: JSON.stringify({purpose, email}), cache: "no-store",
      redirect: "error", signal: AbortSignal.timeout(15_000),
    });
    if (response.status !== 200) throw new Error("Managed account link request was unavailable");
    const value = result.parse(await response.json());
    return value.status === "issued" ? value.code : null;
  } catch {
    throw new Error("Managed account link generation is unavailable");
  }
}
