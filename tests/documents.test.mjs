import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import PDFDocument from "pdfkit";
import { money, toMinor } from "../lib/format.ts";

const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    const target = specifier === "@/lib/format" ? new URL("../lib/format.ts", import.meta.url).href : specifier;
    return nextResolve(target, context);
  },
});
const { renderPdf } = await import("../server/documents.ts");
hook.deregister();

function line(description, quantity, price, currency) {
  const unit = toMinor(price, currency);
  return { description, quantity, unitMinor: String(unit), totalMinor: String(unit * BigInt(quantity)) };
}

async function verifyRows(context, currency, lines) {
  const events = [];
  const originalText = PDFDocument.prototype.text;
  const originalMove = PDFDocument.prototype.moveTo;
  context.mock.method(PDFDocument.prototype, "text", function (value, x, y, options) {
    const page = this.bufferedPageRange().count;
    const lineHeight = this.currentLineHeight(true);
    const result = originalText.call(this, value, x, y, options);
    events.push({ value, x, y, options, bottom: this.y, page, lastPage: this.bufferedPageRange().count, lineHeight });
    return result;
  });
  context.mock.method(PDFDocument.prototype, "moveTo", function (x, y) {
    if (x === 62) events.push({ separator: y, page: this.bufferedPageRange().count });
    return originalMove.call(this, x, y);
  });
  const total = String(lines.reduce((sum, entry) => sum + BigInt(entry.totalMinor), 0n));
  const bytes = await renderPdf({
    seller: "Cobalt Stair Studio", replyTo: "owner@example.test", customer: "Écoute 東京", recipient: "billing@example.test",
    address: "東京都", issueDate: "2026-12-02", dueDate: "2026-12-20", currency, total, lines,
    notes: "Fictional notes after the final row.", number: 9876,
  });
  assert.match(bytes.toString("ascii", 0, 8), /^%PDF-/);
  const pages = new Set();
  for (const entry of lines) {
    const start = events.findIndex(event => event.value === entry.description);
    assert.ok(start >= 0, "description renders on a page");
    const [description, quantity, price, amount, rule] = events.slice(start, start + 5);
    assert.equal(quantity.value, String(entry.quantity));
    assert.equal(price.value, money(entry.unitMinor, currency));
    assert.equal(amount.value, money(entry.totalMinor, currency));
    assert.ok(Number.isFinite(rule.separator), "row ends with a separator after its four cells");
    for (const [index, cell] of [description, quantity, price, amount].entries()) {
      assert.equal(cell.page, description.page, "row cells start together");
      assert.equal(cell.lastPage, description.page, "a cell doesn't continue on another page");
      assert.ok(cell.bottom < rule.separator, "row separator clears the cell text");
      if (index > 0) {
        const prior = [description, quantity, price][index - 1];
        assert.ok(prior.x + prior.options.width < cell.x, "cell columns leave a gap");
        assert.ok(cell.bottom - cell.y <= cell.lineHeight + 0.5, "the number fits on one line");
      }
    }
    assert.equal(rule.page, description.page);
    assert.ok(rule.separator <= 730, "separator remains above the page margin");
    pages.add(description.page);
  }
  for (const page of pages) {
    assert.equal(events.filter(event => event.value === "Description" && event.page === page).length, 1);
  }
  assert.equal(events.filter(event => event.value?.startsWith("Total  ")).length, 1);
  assert.ok(events.findIndex(event => event.value === "Notes") > events.findIndex(event => event.value?.startsWith("Total  ")));
  return pages.size;
}

test("large valid USD amounts fit one line and clear the separator", async context => {
  const lines = [line("Large valid first line", 9999, "1000000000.00", "USD"), line("Second line remains readable", 1, "1.00", "USD")];
  assert.equal(await verifyRows(context, "USD", lines), 1);
});

test("20 tall Unicode line items keep cells intact and repeat headings across pages", async context => {
  const scripts = ["日本語 東京", "العربية", "Łódź façade"];
  const lines = Array.from({ length: 20 }, (_, index) => {
    const description = (String(index + 1) + " " + (scripts[index % scripts.length] + " ").repeat(55)).slice(0, 200);
    return line(description, index ? 1 : 9999, index ? "1.001" : "100000000.000", "KWD");
  });
  assert.ok(await verifyRows(context, "KWD", lines) > 1);
});
