import { readFileSync } from "node:fs";
import { toMinor } from "../lib/format.ts";

const demo = JSON.parse(readFileSync(new URL("../fixtures/demo.json", import.meta.url), "utf8"));

export const galleryDay = "2026-12-09";
export const viewport = { width: 1440, height: 900 };
export const galleryFiles = ["cover.png", "invoice-draft.png", "collections-activity.png", "paid-invoice.png"];
export const draftCustomer = "Harbor Finch Analytics";
export const paymentReference = "FICTIONAL-BANK-2026";

function day(offset) {
  const value = new Date(galleryDay + "T12:00:00Z");
  value.setUTCDate(value.getUTCDate() + offset);
  return value.toISOString().slice(0, 10);
}

function line(description, quantity, price, currency = "USD") {
  const unitMinor = toMinor(price, currency).toString();
  return { description, quantity, unitMinor, totalMinor: String(BigInt(unitMinor) * BigInt(quantity)) };
}

export function createGalleryFixture() {
  const member = { id: "gallery-workspace", name: "Cobalt Stair Studio", role: "owner" };
  const workspace = { ...member, billing_email: "owner@example.test", reminder_days: [1, 10], reminders_enabled: true, demo_loaded: true };
  const customers = demo.customers.map((customer, index) => ({
    id: "customer-" + (index + 1), name: customer.name, billing_email: customer.email, billing_address: customer.address,
  }));
  const invoiceFields = {
    notes: "", version: 1, sent_at: null, delivery: null, paid_on: null,
    payment_method: null, payment_reference: null, next_reminder: null,
  };
  let number = 0;
  const invoices = demo.invoices.map((sample, index) => {
    const customer = customers[sample.customer];
    const item = line(sample.description, sample.units, sample.unitPrice, sample.currency);
    return {
      ...invoiceFields, id: "sample-" + (index + 1), number: sample.state === "Draft" ? null : ++number,
      customer_id: customer.id, customer: customer.name, recipient: customer.billing_email,
      currency: sample.currency, total_minor: item.totalMinor, lines: [item],
      issue_date: day(sample.due - 30), due_date: day(sample.due), status: sample.state, demo: true,
    };
  }).reverse();

  const customer = customers.find(value => value.name === draftCustomer);
  const invoice = {
    ...invoiceFields, id: "collections-invoice", number: number + 1, customer_id: customer.id,
    customer: customer.name, recipient: customer.billing_email, currency: "USD", total_minor: "578200",
    lines: [line("Implementation services", 2, "2450.75"), line("Support retainer", 1, "880.50")],
    issue_date: day(-20), due_date: day(-3), status: "Overdue", demo: false,
    sent_at: day(-7) + "T12:00:00Z", delivery: "accepted",
  };
  const activity = [
    ["reminder-accepted", -2, null, "Day 1 after due date"],
    ["reminder-queued", -2, null, "Day 1 after due date"],
    ["invoice-accepted", -7, null, null],
    ["invoice-queued", -7, workspace.billing_email, "Delivery to " + invoice.recipient],
    ["draft-created", -7, workspace.billing_email, null],
  ].map(([kind, offset, actor, detail]) => ({
    id: kind, kind, actor, detail, created_at: day(offset) + "T12:00:00Z",
  }));
  const reminders = [{ id: "first-reminder", state: "accepted", offset_days: 1,
    created_at: activity[0].created_at, accepted_at: activity[0].created_at }];

  return { member, workspace, customers, invoices: [invoice, ...invoices], invoice, activity, reminders };
}
