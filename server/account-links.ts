import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { Compute, ExternalAccountClient, IdTokenClient, Impersonated } from "google-auth-library";
import { z } from "zod";

const cloudScope = "https://www.googleapis.com/auth/cloud-platform";
const impersonation = /^https:\/\/iamcredentials\.googleapis\.com\/v1\/projects\/-\/serviceAccounts\/([a-z0-9-]+@[a-z0-9-]+\.iam\.gserviceaccount\.com):generateAccessToken$/;
const previewCredential = z.object({
  type: z.literal("external_account"),
  audience: z.string().regex(/^\/\/iam\.googleapis\.com\/projects\/\d+\/locations\/global\/workloadIdentityPools\/[\w-]+\/providers\/[\w-]+$/),
  subject_token_type: z.literal("urn:ietf:params:oauth:token-type:jwt"),
  token_url: z.literal("https://sts.googleapis.com/v1/token"),
  service_account_impersonation_url: z.string().regex(impersonation),
  credential_source: z.object({
    executable: z.object({ command: z.string().min(1), timeout_millis: z.number().int().optional() }),
  }),
});
const result = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("issued"), code: z.string().regex(/^[!-~]{1,2048}$/) }),
  z.strictObject({ status: z.literal("no_action") }),
]);
const transporterOptions = { timeout: 10_000, retryConfig: { retry: 0 } };
let transport: Promise<{ endpoint: URL; client: IdTokenClient }> | undefined;
let pendingAuthorization: Promise<Headers> | undefined;

function workloadHeaders(client: IdTokenClient) {
  if (pendingAuthorization) return pendingAuthorization;

  // The SDK has no deadline that spans the STS exchange and attached metadata.
  // Share the lookup until it settles so a stalled transport cannot fan out.
  const response = Promise.withResolvers<Headers>();
  pendingAuthorization = response.promise;
  const deadline = setTimeout(() => response.reject(new Error("Workload identity timed out")), 12_000);
  deadline.unref();
  void client.getRequestHeaders().then(response.resolve, response.reject).finally(() => {
    clearTimeout(deadline);
    pendingAuthorization = undefined;
  });
  return response.promise;
}

async function createClient(audience: string, localFixture: boolean) {
  if (process.env.K_SERVICE || localFixture) {
    // Cloud Run already attaches the application's own workload identity.
    return new IdTokenClient({ targetAudience: audience, idTokenProvider: new Compute() });
  }

  // The managed preview launcher supplies executable ADC for this workload.
  // Request the ID token as the federated subject, before access-token impersonation.
  const path = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if (!path) throw new Error("Preview workload identity is unavailable");
  const { service_account_impersonation_url, ...descriptor } =
    previewCredential.parse(JSON.parse(await readFile(path, "utf8")));
  const account = impersonation.exec(service_account_impersonation_url)?.[1];
  const federated = ExternalAccountClient.fromJSON({ ...descriptor, scopes: [cloudScope], transporterOptions });
  if (!account || !federated) throw new Error("Preview workload identity is unavailable");
  const provider = new Impersonated({
    sourceClient: federated,
    targetPrincipal: account,
    targetScopes: [cloudScope],
    delegates: [],
    transporterOptions,
  });
  return new IdTokenClient({ targetAudience: audience, idTokenProvider: provider });
}

async function createTransport() {
  const endpoint = new URL(process.env.NEANDER_AUTH_ACCOUNT_LINK_URL ?? "");
  // The portable product test runs the same protocol on the fixture host.
  const localFixture = Boolean(process.env.FIREBASE_AUTH_EMULATOR_HOST
    && /^http:\/\/(?:localhost|127\.0\.0\.1):\d+$/.test(process.env.OPEN_BALANCE_ORIGIN ?? "")
    && endpoint.protocol === "http:" && ["127.0.0.1", "host.docker.internal"].includes(endpoint.hostname));
  if (endpoint.pathname !== "/cloud/auth/account-link" || endpoint.username || endpoint.password
    || endpoint.search || endpoint.hash || (endpoint.protocol !== "https:" && !localFixture)) {
    throw new Error("Invalid account link endpoint");
  }
  return { endpoint, client: await createClient(endpoint.href, localFixture) };
}

export async function managedAccountCode(purpose: "verify" | "reset", email: string) {
  try {
    const previewHelper = process.env.NEANDER_PREVIEW_ACCOUNT_LINK_HELPER;
    if (previewHelper) {
      const { requestPreviewAccountLink } = createRequire(previewHelper)(previewHelper) as {
        requestPreviewAccountLink(purpose: "verify" | "reset", email: string): Promise<string | null>;
      };
      const code = await requestPreviewAccountLink(purpose, email);
      if (code === null) return null;
      const outcome = result.parse({ status: "issued", code });
      return outcome.status === "issued" ? outcome.code : null;
    }
    transport ??= createTransport().catch(error => {
      transport = undefined;
      throw error;
    });
    const { endpoint, client } = await transport;
    const authorization = (await workloadHeaders(client)).get("authorization");
    if (!authorization) throw new Error("Workload identity is unavailable");
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({ purpose, email }),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status !== 200) throw new Error("Managed account link request was unavailable");
    const outcome = result.parse(await response.json());
    return outcome.status === "issued" ? outcome.code : null;
  } catch {
    // Transport, provider, and credential errors may contain recipient data or tokens.
    throw new Error("Managed account link generation is unavailable");
  }
}
