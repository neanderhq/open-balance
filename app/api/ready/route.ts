import { json } from "@/server/http";
import { dependenciesReady } from "@/server/readiness";

export async function GET() {
  return await dependenciesReady() ? json({ status: "ready" }) : json({ status: "unavailable" }, 503);
}
