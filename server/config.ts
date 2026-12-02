import { createHmac, timingSafeEqual } from "node:crypto";
import { HttpError } from "./http";

export function origin() {
  const value = process.env.OPEN_BALANCE_ORIGIN;
  if (!value) throw new Error("Application origin is unavailable");
  const url = new URL(value);
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)))) {
    throw new Error("Invalid application origin");
  }
  return url.origin;
}

export function secret(label: string) {
  const key = process.env.OPEN_BALANCE_RUNTIME_SECRET;
  if (!key || key.length < 32) throw new Error("Runtime secret is unavailable");
  return createHmac("sha256", key).update("open-balance:" + label).digest();
}

export function schedulerToken() {
  return secret("scheduler-token").toString("base64url");
}

export function authenticateJob(request: Request) {
  const supplied = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from("Bearer " + schedulerToken());
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) throw new HttpError(401, "Unauthorized.");
}

export function allowRecipient(address: string) {
  const configured = process.env.OPEN_BALANCE_TEST_RECIPIENTS;
  if (configured === undefined) return true;
  const entries = configured.toLowerCase().split(",").map(value => value.trim());
  return entries.includes(address.toLowerCase());
}

export function requireRecipient(address: string) {
  if (!allowRecipient(address)) throw new HttpError(422, "Choose a designated test recipient for this environment.");
}
