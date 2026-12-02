import { authenticateJob } from "@/server/config";
import { runScheduler } from "@/server/deliveries";
import { handle } from "@/server/http";

export function POST(request: Request) {
  return handle(async () => {
    authenticateJob(request);
    await runScheduler();
    return { processed: true };
  });
}
