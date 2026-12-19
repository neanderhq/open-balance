import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createGalleryFixture, galleryFiles, viewport } from "../scripts/gallery-fixture.mjs";

test("gallery command and ordered capture paths match the template", () => {
  const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
  assert.equal(JSON.parse(read("../package.json")).scripts.gallery, "node scripts/gallery.mjs");
  const manifest = read("../.neander/template.yaml");
  const cover = manifest.match(/^thumbnail: (.+)$/m)?.[1];
  const screenshots = manifest.match(/^screenshots:\n((?:  - .+\n)+)/m)?.[1].trimEnd().split("\n");
  assert.equal(cover, ".neander/screenshots/cover.png");
  assert.deepEqual([cover, ...screenshots.map(line => line.slice(4))],
    galleryFiles.map(file => ".neander/screenshots/" + file));
  assert.equal(new Set(galleryFiles).size, 4);
  assert.deepEqual(viewport, { width: 1440, height: 900 });
});

test("gallery state starts with deterministic fictional data in each browser session", () => {
  const first = createGalleryFixture();
  const second = createGalleryFixture();
  assert.deepEqual(first, second);
  assert.ok(first.invoices.some(invoice => invoice.status === "Draft"));
  assert.equal(first.invoice.status, "Overdue");
  assert.equal(first.activity[0].kind, "reminder-accepted");
  assert.equal(first.reminders[0].state, "accepted");
  for (const email of [first.workspace.billing_email, ...first.customers.map(customer => customer.billing_email)]) {
    assert.match(email, /\.test$/);
  }
  first.invoice.status = "Paid";
  assert.equal(second.invoices[0].status, "Overdue");
});
