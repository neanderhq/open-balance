"use client";

import { getApps, initializeApp } from "@firebase/app";
import { connectAuthEmulator, getAuth, type User } from "@firebase/auth";
import type { AuthConfig } from "./contracts";

const name = "open-balance-client";
export function installAuth(config: AuthConfig) {
  const existing = getApps().find(app => app.name === name);
  const app = existing ?? initializeApp({
    apiKey: config.apiKey, projectId: config.projectId, authDomain: config.authDomain,
  }, name);
  const auth = getAuth(app);
  auth.tenantId = config.tenantId;
  if (!existing && config.emulatorUrl) connectAuthEmulator(auth, config.emulatorUrl, { disableWarnings: true });
  return auth;
}

export async function request<T>(path: string, user?: User, method = "GET", data?: unknown): Promise<T> {
  const response = await rawRequest(path, user, method, data);
  return await response.json() as T;
}

export async function rawRequest(path: string, user?: User, method = "GET", data?: unknown) {
  const token = user ? await user.getIdToken() : undefined;
  const response = await fetch("/api/app" + path, {
    method, cache: "no-store",
    headers: { ...(token ? { authorization: "Bearer " + token } : {}), ...(data !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => null);
    const error = new Error(detail?.error || "The request failed. Try again.");
    throw Object.assign(error, { status: response.status });
  }
  return response;
}

export async function download(path: string, user: User, name: string) {
  const response = await rawRequest(path, user);
  const url = URL.createObjectURL(await response.blob());
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 3000);
}

export function message(error: unknown) {
  return error instanceof Error ? error.message : "The request failed. Try again.";
}
