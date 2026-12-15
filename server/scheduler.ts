import { CreateScheduleCommand, GetScheduleCommand, SchedulerClient, UpdateScheduleCommand } from "@aws-sdk/client-scheduler";
import { origin, schedulerToken } from "./config";
import { HttpError } from "./http";

const name = "open-balance-dispatch";
let scheduler: SchedulerClient | undefined;

function canScheduleOrigin() {
  // The local protocol harness registers against a stub, then calls the tick directly.
  return origin().startsWith("https://") ||
    Boolean(process.env.OPEN_BALANCE_LOCAL_AUTH_URL && process.env.AWS_ENDPOINT_URL);
}

export async function ensureOutboxSchedule() {
  if (!process.env.OPEN_BALANCE_TICK_ARN || !canScheduleOrigin()) return false;
  await ensureSchedule();
  return true;
}

export async function ensureSchedule() {
  const arn = process.env.OPEN_BALANCE_TICK_ARN;
  const group = process.env.AWS_SCHEDULER_GROUP;
  const role = process.env.AWS_SCHEDULER_EXECUTION_ROLE_ARN;
  if (!arn || !group || !role || !canScheduleOrigin()) {
    throw new HttpError(503, "Managed scheduling needs an HTTPS application origin.");
  }
  await setSchedule(arn, group, role);
}

async function setSchedule(arn: string, group: string, role: string) {
  const client = scheduler ??= new SchedulerClient({ maxAttempts: 2 });
  const optionsSignal = { abortSignal: AbortSignal.timeout(6_000) };
  const target = { Arn: arn, RoleArn: role, Input: JSON.stringify({ token: schedulerToken() }),
    RetryPolicy: { MaximumRetryAttempts: 2, MaximumEventAgeInSeconds: 120 } };
  const options = {
    Name: name, GroupName: group, ScheduleExpression: "rate(1 minute)",
    FlexibleTimeWindow: { Mode: "OFF" as const }, State: "ENABLED" as const, Target: target,
  };
  try {
    const current = await client.send(new GetScheduleCommand({ Name: name, GroupName: group }), optionsSignal);
    if (current.Target?.Arn !== arn || current.Target?.Input !== target.Input ||
        current.Target?.RoleArn !== role || current.State !== "ENABLED") {
      await client.send(new UpdateScheduleCommand(options), optionsSignal);
    }
  } catch (error) {
    if ((error as Error).name !== "ResourceNotFoundException") throw error;
    try {
      await client.send(new CreateScheduleCommand(options), optionsSignal);
    } catch (createError) {
      if ((createError as Error).name !== "ConflictException") throw createError;
      await client.send(new UpdateScheduleCommand(options), optionsSignal);
    }
  }
}
