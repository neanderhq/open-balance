import { z } from "zod";
import { currencies, toMinor } from "@/lib/format";
import { HttpError } from "./http";

export const uuid = z.uuid("This record is unavailable.");
const noControl = /^[^\u0000-\u001f\u007f]*$/u;
const multiline = /^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]*$/u;
export const label = (limit: number) => z.string().trim().min(1, "Enter the required value.").max(limit).regex(noControl, "Remove control characters.");
export const optionalText = (limit: number) => z.string().trim().max(limit).regex(multiline, "Remove control characters.");
export const email = z.email("Enter a valid email address.").max(254).transform(value => value.toLowerCase());
const currency = z.enum(Object.keys(currencies) as [keyof typeof currencies, ...Array<keyof typeof currencies>]);
export const workspaceInput = z.object({ name: label(100), billingEmail: email });
export const customerInput = z.object({ name: label(120), billingEmail: email, billingAddress: optionalText(400) });
const item = z.object({ description: label(200), quantity: z.coerce.number().int().min(1).max(9999), unitPrice: z.string().trim().max(14) });
const invoice = z.object({
  customerId: uuid,
  issueDate: z.iso.date(),
  dueDate: z.iso.date(),
  currency,
  lines: z.array(item).min(1, "Add at least one line item.").max(20),
  notes: optionalText(600),
}).refine(data => data.dueDate >= data.issueDate, {
  message: "The due date must be on or after the issue date.",
  path: ["dueDate"],
});
export const createInvoice = invoice.safeExtend({ key: uuid });
export const updateInvoice = invoice.safeExtend({ version: z.number().int().positive() });
export type InvoiceInput = z.infer<typeof invoice>;
export type Line = { description: string; quantity: number; unitMinor: string; totalMinor: string };

export function invoiceAmounts(input: InvoiceInput) {
  let total = 0n;
  const lines = input.lines.map(line => {
    let unit: bigint;
    try {
      unit = toMinor(line.unitPrice, input.currency);
    } catch {
      throw new HttpError(400, "Enter a valid unit price for " + input.currency + ".");
    }
    const subtotal = unit * BigInt(line.quantity);
    total += subtotal;
    return { description: line.description, quantity: line.quantity, unitMinor: String(unit), totalMinor: String(subtotal) };
  });
  if (total <= 0n || total > 999999999999999n) throw new HttpError(400, "Enter an invoice total above zero within the supported amount range.");
  return { lines, total: String(total) };
}

export const paymentInput = z.object({
  paidOn: z.iso.date(),
  method: z.enum(["Bank transfer", "ACH", "Check", "Other"]),
  reference: label(140),
});
export const policyInput = z.object({
  days: z.array(z.number().int().min(1).max(365)).max(6),
  enabled: z.boolean(),
}).refine(value => new Set(value.days).size === value.days.length && (!value.enabled || value.days.length > 0), {
  message: "Enter between one and six distinct overdue days to enable reminders.",
});
