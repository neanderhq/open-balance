import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, expect } from "@playwright/test";
import { reference } from "../lib/format.ts";
import { createGalleryFixture, draftCustomer, galleryDay, galleryFiles, paymentReference, viewport } from "./gallery-fixture.mjs";
import { fillItemizedDraft, openPaymentForm, openReminderActivity } from "./invoice-browser-journey.mjs";
import { freePort, waitReady } from "./test-server.mjs";

const instant = new Date(galleryDay + "T12:00:00Z");
const galleryPath = ".neander/screenshots";

async function installGalleryRoutes(context, origin, fixture, unexpected) {
  const { member, workspace, customers, invoices, invoice, activity, reminders } = fixture;
  const workspacePath = "/api/app/workspaces/" + member.id;
  const invoicePath = workspacePath + "/invoices/" + invoice.id;
  const config = {
    apiKey: "gallery-fixture", projectId: "demo-open-balance", tenantId: "gallery",
    authDomain: "demo-open-balance.example.test", emulatorUrl: origin, demo: true,
  };
  const user = { tenantId: config.tenantId, localId: "gallery-owner", email: workspace.billing_email, emailVerified: true };
  // This token is consumed by the browser SDK and the intercepted fixture only.
  const tokenPart = value => Buffer.from(JSON.stringify(value)).toString("base64url");
  const idToken = tokenPart({ alg: "none" }) + "." + tokenPart({
    sub: user.localId, iat: instant.valueOf() / 1000, exp: instant.valueOf() / 1000 + 3600,
    firebase: { sign_in_provider: "password", tenant: config.tenantId },
  }) + ".";

  const identity = "/identitytoolkit.googleapis.com/v1/accounts:";
  const responses = new Map([
    ["GET /api/app/config", { configured: true, config }],
    ["POST " + identity + "signInWithPassword", { ...user, idToken, refreshToken: "gallery-refresh", expiresIn: "3600" }],
    ["POST " + identity + "lookup", { users: [user] }],
    ["GET /api/app/workspaces", { workspaces: [member] }],
    ["GET " + workspacePath, { workspace, customers, invoices }],
    ["GET " + invoicePath, { invoice, activity, reminders }],
  ]);
  await context.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    const key = request.method() + " " + url.pathname;
    if (url.origin === origin) {
      if (responses.has(key)) return route.fulfill({ json: responses.get(key) });
      if (key === "POST " + invoicePath + "/payments") {
        const { paidOn, method, reference: recorded } = request.postDataJSON();
        if (paidOn === galleryDay && method === "Bank transfer" && recorded === paymentReference) {
          Object.assign(invoice, { status: "Paid", paid_on: paidOn, payment_method: method, payment_reference: recorded });
          return route.fulfill({ json: { invoice } });
        }
      }
      if (request.method() === "GET" && (url.pathname === "/" || url.pathname.startsWith("/_next/static/") || url.pathname === "/favicon.ico")) {
        return route.continue();
      }
    }
    unexpected.push(key);
    await route.abort();
  });
}

async function capture(page) {
  await expect(page.getByRole("heading", { name: "Neander Invoicing & Collections workspace" })).toBeAttached();
  // Exclude only the framework's screen-reader route announcer.
  await expect.poll(() => page.getByRole("alert").evaluateAll(nodes => nodes.filter(node => {
    const root = node.getRootNode();
    return !(root instanceof ShadowRoot && root.host.localName === "next-route-announcer");
  }).map(node => node.textContent))).toEqual([]);
  await page.evaluate(async () => {
    await document.fonts.ready;
    if (![...document.fonts].some(font => font.family === "Inter" && font.status === "loaded")) {
      throw new Error("The bundled Inter font did not load");
    }
    window.scrollTo(0, 0);
  });
  await page.mouse.move(1439, 899);
  return page.screenshot({ animations: "disabled", caret: "hide", scale: "css" });
}

async function renderGallery(browser, origin) {
  const context = await browser.newContext({
    viewport, deviceScaleFactor: 1, timezoneId: "UTC", locale: "en-US",
    colorScheme: "light", reducedMotion: "reduce", serviceWorkers: "block",
  });
  try {
    const fixture = createGalleryFixture();
    const unexpected = [];
    await installGalleryRoutes(context, origin, fixture, unexpected);
    await context.addInitScript(() => {
      // Stable UI-only values in the isolated browser. Native auth and the app server are outside this context.
      let nextId = 0;
      Math.random = () => 0.5;
      crypto.randomUUID = () => "00000000-0000-4000-8000-" + String(++nextId).padStart(12, "0");
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.clock.setFixedTime(instant);
    await page.goto(origin);
    await page.getByLabel("Email address").fill(fixture.workspace.billing_email);
    await page.getByLabel("Password").fill("gallery-fictional-password");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();

    await expect(page.getByText("Aster Foundry · Draft", { exact: true })).toBeVisible();
    await expect(page.getByText("Fictional sample", { exact: true }).first()).toBeVisible();
    const cover = await capture(page);

    const navigation = page.getByRole("navigation", { name: "Workspace" });
    await navigation.getByRole("button", { name: "New invoice", exact: true }).click();
    await fillItemizedDraft(page, { customer: draftCustomer, issueDate: fixture.invoice.issue_date, dueDate: fixture.invoice.due_date });
    await expect(page.getByRole("button", { name: "Save draft" })).toBeVisible();
    const draft = await capture(page);

    await navigation.getByRole("button", { name: "Invoices", exact: true }).click();
    await page.getByText(reference(fixture.invoice.number), { exact: true }).click();
    await openReminderActivity(page);
    await expect(page.getByText("Day 1 · Accepted by email provider", { exact: false })).toBeVisible();
    const collections = await capture(page);

    const payment = await openPaymentForm(page, paymentReference);
    await payment.getByRole("button", { name: "Record full payment" }).click();
    await expect(payment).toBeHidden();
    await page.getByRole("button", { name: "Invoice", exact: true }).click();
    await expect(page.getByText("No further reminders will be sent.", { exact: true })).toBeVisible();
    await expect(page.getByText("Bank transfer · " + paymentReference, { exact: true })).toBeVisible();
    await expect(page.getByText("External payment recorded. Reminders stopped.", { exact: true })).toBeHidden();
    const paid = await capture(page);

    assert.deepEqual(unexpected, [], "Unexpected gallery network request");
    assert.deepEqual(errors, [], "Unexpected gallery browser error");
    return [cover, draft, collections, paid];
  } finally {
    await context.close();
  }
}

execFileSync("pnpm", ["build"], {
  stdio: "inherit",
  env: { ...process.env, TZ: "UTC", NEXT_TELEMETRY_DISABLED: "1" },
});
const port = await freePort();
const origin = "http://127.0.0.1:" + port;
const app = spawn(process.execPath, [".next/standalone/server.js"], {
  stdio: "inherit",
  env: { NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1", TZ: "UTC", HOSTNAME: "127.0.0.1", PORT: String(port) },
});
let browser;
try {
  await waitReady(origin, () => app.exitCode !== null || app.signalCode !== null);
  browser = await chromium.launch();
  const captures = await renderGallery(browser, origin);
  assert.equal(captures.length, galleryFiles.length);
  assert.equal(new Set(captures.map(png => png.toString("base64"))).size, galleryFiles.length, "Duplicate gallery captures");
  for (const png of captures) {
    assert.equal(png.readUInt32BE(16), viewport.width);
    assert.equal(png.readUInt32BE(20), viewport.height);
  }
  await mkdir(galleryPath, { recursive: true });
  for (const [index, name] of galleryFiles.entries()) {
    await writeFile(join(galleryPath, name), captures[index]);
    console.log("Captured " + join(galleryPath, name));
  }
} finally {
  try {
    await browser?.close();
  } finally {
    if (app.exitCode === null && app.signalCode === null) {
      const stopped = once(app, "exit");
      app.kill("SIGTERM");
      await stopped;
    }
  }
}
