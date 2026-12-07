import type { Currency } from "./format";

export type InvoiceState = "Draft" | "Sent" | "Overdue" | "Paid";
export type DeliveryState = "queued" | "processing" | "submitting" | "accepted" | "rejected" | "unknown" | "cancelled";
export type Customer = { id: string; name: string; billing_email: string; billing_address: string };
export type Invoice = {
  id: string; customer_id: string; number: number | null; issue_date: string; due_date: string; currency: Currency;
  total_minor: string; lines: Array<{ description: string; quantity: number; unitMinor: string; totalMinor: string }>;
  notes: string; version: number; demo: boolean; customer: string; recipient: string; status: InvoiceState;
  sent_at: string | null; delivery: DeliveryState | null; paid_on: string | null; payment_method: string | null;
  payment_reference: string | null; next_reminder: string | null;
};
export type Workspace = { id: string; name: string; role: "owner" | "finance"; billing_email: string; reminder_days: number[]; reminders_enabled: boolean; demo_loaded: boolean };
export type WorkspaceSummary = Pick<Workspace, "id" | "name" | "role">;
export type WorkspaceData = {
  workspace: Workspace; invoices: Invoice[]; customers: Customer[];
  invoiceCursor: string | null; customerCursor: string | null;
};
export type InvoiceDetail = {
  invoice: Invoice;
  activity: Array<{ id: string; kind: string; actor: string | null; detail: string | null; created_at: string }>;
  reminders: Array<{ id: string; state: DeliveryState; offset_days: number; accepted_at: string | null; created_at: string }>;
};
export type Team = {
  members: Array<{ uid: string; email: string; role: Workspace["role"] }>;
  invites: Array<{ id: string; email: string; state: DeliveryState; expires_at: string }>;
};
export type AuthConfig = { apiKey: string; projectId: string; authDomain: string; tenantId: string; emulatorUrl?: string; demo: boolean };
