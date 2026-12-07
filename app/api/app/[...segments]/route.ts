import { z } from "zod";
import { acceptInvite, createWorkspace, inviteFinance, listWorkspaces, removeFinance, sendAccountEmail, team } from "@/server/accounts";
import { access, authConfig, identity } from "@/server/auth";
import { customerDetail, downloadPdf, editDraft, exportCsv, getWorkspace, invoiceDetail, issueInvoice, recordPayment, retryInvoice,
  saveCustomer, saveDraft, saveReminderPolicy, updateWorkspace } from "@/server/billing";
import { transaction } from "@/server/db";
import { loadDemo } from "@/server/demo";
import { body, handle, HttpError } from "@/server/http";
import { email, uuid } from "@/server/validation";

const customerCursor = z.tuple([z.string().max(120).regex(/^[^\u0000]*$/u), uuid]);
function parseCustomerCursor(value: string | null) {
  if (value === null) return null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(z.string().max(300).parse(value));
  } catch {
    throw new HttpError(400, "Invalid customer cursor.");
  }
  return customerCursor.parse(decoded);
}

type Context = { params: Promise<{ segments: string[] }> };
async function run(request: Request, context: Context) {
  const segments = (await context.params).segments;
  const [area, id, resource, key, action] = segments;
  const method = request.method;
  const length = segments.length;

  if (length === 1 && area === "config" && method === "GET") {
    const config = authConfig();
    if (!config) return { configured: false };
    return { configured: true, config };
  }
  if (length === 1 && area === "reset" && method === "POST") {
    const payload = z.object({ email }).parse(await body(request));
    return await sendAccountEmail("reset", payload);
  }
  if (length === 1 && area === "verify" && method === "POST") {
    return await sendAccountEmail("verify", { actor: await identity(request, false) });
  }

  const actor = await identity(request);
  if (length === 1 && area === "workspaces") {
    if (method === "GET") return { workspaces: await listWorkspaces(actor) };
    if (method === "POST") return await createWorkspace(actor, await body(request));
  }
  if (length === 1 && area === "accept-invite" && method === "POST") return await acceptInvite(actor, await body(request));
  if (area !== "workspaces" || length < 2 || length > 5) throw new HttpError(404, "This page is unavailable.");
  const workspaceId = uuid.parse(id);
  if (length === 2 && method === "GET") {
    const params = new URL(request.url).searchParams;
    return await getWorkspace(actor, workspaceId, {
      invoice: uuid.nullable().parse(params.get("invoiceAfter")),
      customer: parseCustomerCursor(params.get("customerAfter")),
    });
  }
  if (length === 2 && method === "PATCH") return await updateWorkspace(actor, workspaceId, await body(request));

  if (length === 3 && resource === "customers" && method === "POST") return await saveCustomer(actor, workspaceId, await body(request));
  if (length === 4 && resource === "customers" && method === "GET") return await customerDetail(actor, workspaceId, uuid.parse(key));
  if (length === 4 && resource === "customers" && method === "PATCH") {
    return await saveCustomer(actor, workspaceId, await body(request), uuid.parse(key));
  }
  if (length === 3 && resource === "invoices" && method === "POST") return await saveDraft(actor, workspaceId, await body(request));
  if ((length === 4 || length === 5) && resource === "invoices") {
    const invoiceId = uuid.parse(key);
    if (length === 4 && method === "GET") {
      return await invoiceDetail(actor, workspaceId, invoiceId, new URL(request.url).searchParams.get("summary") !== "1");
    }
    if (length === 4 && method === "PATCH") return await editDraft(actor, workspaceId, invoiceId, await body(request));
    if (action === "pdf" && method === "GET") return await downloadPdf(actor, workspaceId, invoiceId);
    if (action === "issue" && method === "POST") {
      const requestBody = z.object({ version: z.number().int().positive(), recipient: email }).parse(await body(request));
      return await issueInvoice(actor, workspaceId, invoiceId, requestBody.version, requestBody.recipient);
    }
    if (action === "retry" && method === "POST") return await retryInvoice(actor, workspaceId, invoiceId);
    if (action === "payments" && method === "POST") return await recordPayment(actor, workspaceId, invoiceId, await body(request));
  }
  if (length === 3 && resource === "policy" && method === "PATCH") return await saveReminderPolicy(actor, workspaceId, await body(request));
  if (length === 3 && resource === "demo" && method === "POST") return await loadDemo(actor, workspaceId);
  if (length === 3 && resource === "team" && method === "GET") {
    return await transaction(async client => {
      await access(client, actor, workspaceId, true, true);
      return await team(client, workspaceId);
    });
  }
  if (length === 3 && resource === "team" && method === "POST") return await inviteFinance(actor, workspaceId, await body(request));
  if (length === 4 && resource === "team" && method === "DELETE" && key.length <= 128) return await removeFinance(actor, workspaceId, key);
  if (length === 4 && resource === "export" && (key === "invoices" || key === "payments") && method === "GET") {
    return await exportCsv(actor, workspaceId, key);
  }
  throw new HttpError(404, "This page is unavailable.");
}

export const GET = (req: Request, ctx: Context) => handle(() => run(req, ctx));
export const POST = (req: Request, ctx: Context) => handle(() => run(req, ctx));
export const PATCH = (req: Request, ctx: Context) => handle(() => run(req, ctx));
export const DELETE = (req: Request, ctx: Context) => handle(() => run(req, ctx));
