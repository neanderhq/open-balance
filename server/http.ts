import { ZodError } from "zod";

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export const privateHeaders = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };

export function json(body: unknown, status = 200) {
  return Response.json(body, { status, headers: privateHeaders });
}

export async function body(request: Request) {
  if (!request.headers.get("content-type")?.startsWith("application/json")) {
    throw new HttpError(415, "Use a JSON request.");
  }
  const reader = request.body?.getReader();
  if (!reader) throw new HttpError(400, "A request body is required.");
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > 64 * 1024) {
      await reader.cancel();
      throw new HttpError(413, "The request is too large.");
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new HttpError(400, "Enter valid data and try again.");
  }
}

export async function handle(work: () => Promise<unknown>, status = 200) {
  try {
    const value = await work();
    return value instanceof Response ? value : json(value, status);
  } catch (error) {
    if (error instanceof HttpError) return json({ error: error.message }, error.status);
    if (error instanceof ZodError) return json({ error: error.issues[0]?.message || "Check the entered values." }, 400);
    console.error("Open Balance request failed", error instanceof Error ? error.name : "Error");
    return json({ error: "The request could not complete. Try again." }, 503);
  }
}
