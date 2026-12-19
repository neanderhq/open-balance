import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { isAbsolute } from "node:path";
import { z } from "zod";

const requireRuntime = createRequire("/run/secrets/package.json");
const accountLinkPath = "/cloud/auth/account-link";
const result = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("issued"), code: z.string().regex(/^[!-~]{1,2048}$/) }),
  z.strictObject({ status: z.literal("no_action") }),
]);

async function publishedAccountCode(purpose: "verify" | "reset", email: string) {
  const keyFile = process.env.NEANDER_STARTING_KEY_FILE;
  if (process.env.NEANDER_AUTH_CREDENTIAL_MODE !== "app-pass" || !keyFile) {
    throw new Error("Published account-link credentials are unavailable");
  }

  const runtime = new URL(process.env.NEANDER_PUBLISHED_RUNTIME_URL ?? "");
  const endpoint = new URL(process.env.NEANDER_AUTH_ACCOUNT_LINK_URL ?? "");
  // The built-app smoke test reaches a disposable fixture from the host or Docker.
  const localFixture = runtime.protocol === "http:" && Boolean(process.env.FIREBASE_AUTH_EMULATOR_HOST)
    && /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(process.env.OPEN_BALANCE_ORIGIN ?? "")
    && ["127.0.0.1", "host.docker.internal"].includes(runtime.hostname);
  if ((runtime.protocol !== "https:" && !localFixture) || runtime.href !== runtime.origin + "/"
    || endpoint.href !== new URL(accountLinkPath, runtime).href) {
    throw new Error("Invalid published account-link endpoint");
  }

  const key = (await readFile(keyFile, "utf8")).trim();
  if (!/^[A-Za-z0-9_-]{43}$/.test(key)) throw new Error("Invalid published runtime starting key");
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { authorization: "Bearer " + key, "content-type": "application/json" },
    body: JSON.stringify({ purpose, email }),
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status !== 200) throw new Error("Managed account link request was unavailable");
  const outcome = result.parse(await response.json());
  return outcome.status === "issued" ? outcome.code : null;
}

export async function managedAccountCode(purpose: "verify" | "reset", email: string) {
  try {
    if (process.env.NEANDER_AUTH_ACCOUNT_LINK_URL !== undefined
      || process.env.NEANDER_PUBLISHED_RUNTIME_URL !== undefined
      || process.env.NEANDER_AUTH_CREDENTIAL_MODE !== undefined) {
      return await publishedAccountCode(purpose, email);
    }

    const previewHelper = process.env.NEANDER_PREVIEW_ACCOUNT_LINK_HELPER;
    if (!previewHelper || !isAbsolute(previewHelper)) throw new Error("Preview account-link helper is unavailable");
    const { requestPreviewAccountLink } = requireRuntime(previewHelper) as {
      requestPreviewAccountLink(purpose: "verify" | "reset", email: string): Promise<string | null>;
    };
    const code = await requestPreviewAccountLink(purpose, email);
    if (code === null) return null;
    const outcome = result.parse({ status: "issued", code });
    return outcome.status === "issued" ? outcome.code : null;
  } catch {
    // Provider errors can contain recipient data or credentials.
    throw new Error("Managed account link generation is unavailable");
  }
}
