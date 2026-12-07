"use client";

import { useState, type ReactNode } from "react";
import { Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { Customer, Invoice } from "@/lib/contracts";
import { currencies, decimal, money, reference, toMinor, type Currency } from "@/lib/format";
import { ErrorMessage, Labeled, SubmitButton, useSubmission } from "./common";

const isoDate = (day: Date) => day.toISOString().slice(0,10);
const defaultDue = () => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + 30);
  return isoDate(date);
};
type EditingLine = { id: number; description: string; quantity: string; unitPrice: string };
type EditData = { customerId: string; currency: Currency; issueDate: string; dueDate: string; notes: string;
  lines: { description: string; quantity: string; unitPrice: string }[]; key?: string; version?: number };
export function InvoiceForm({ customers, invoice, moreCustomers, onCustomer, onSave, onCancel }: {
  customers: Customer[]; invoice?: Invoice; onCustomer?: () => void;
  moreCustomers?: ReactNode;
  onSave: (data: EditData) => Promise<void>; onCancel?: () => void;
}) {
  const state = useSubmission();
  const [key] = useState(() => globalThis.crypto?.randomUUID());
  const [customerId, setCustomerId] = useState(invoice?.customer_id ?? "");
  const [currency, setCurrency] = useState<Currency>(invoice?.currency ?? "USD");
  const [issueDate, setIssueDate] = useState(invoice?.issue_date ?? isoDate(new Date()));
  const [dueDate, setDueDate] = useState(invoice?.due_date ?? defaultDue());
  const [notes, setNotes] = useState(invoice?.notes ?? "");
  const [nextLine, setNextLine] = useState((invoice?.lines.length ?? 1) + 1);
  const [lines, setLines] = useState<EditingLine[]>(invoice?.lines.map((line,index) => ({
    id: index + 1, description: line.description, quantity: String(line.quantity), unitPrice: decimal(line.unitMinor, invoice.currency),
  })) ?? [{ id: 1, description: "", quantity: "1", unitPrice: "" }]);
  let total = 0n;
  for (const line of lines) {
    try {
      if (/^\d{1,4}$/.test(line.quantity)) total += toMinor(line.unitPrice, currency) * BigInt(line.quantity);
    } catch {
      // Partial form values become valid only when the amount is complete.
    }
  }

  function edit(id: number, values: Partial<EditingLine>) {
    setLines(current => current.map(line => line.id === id ? { ...line, ...values } : line));
  }

  const selected = customers.find(customer => customer.id === customerId);
  return <form className="space-y-5" onSubmit={event => state.submit(event, async () => {
    if (!customerId) throw new Error("Select a customer before saving.");
    await onSave({ customerId, currency, issueDate, dueDate, notes, lines: lines.map(({ description, quantity, unitPrice }) => ({ description, quantity, unitPrice })),
      ...(invoice ? { version: invoice.version } : { key: key ?? crypto.randomUUID() }) });
  })}>
    <div className="grid gap-4 sm:grid-cols-2">
      <Labeled label="Customer" hint={selected ? "Billing contact: " + selected.billing_email : undefined} required>{(id, description) =>
        <Select value={customerId} onValueChange={setCustomerId}>
          <SelectTrigger id={id} title={selected?.name} aria-describedby={description} className="min-h-11 w-full"><SelectValue placeholder="Select a customer" /></SelectTrigger>
          <SelectContent>
            {invoice && !customers.some(customer => customer.id === invoice.customer_id) &&
              <SelectItem value={invoice.customer_id}>{invoice.customer}</SelectItem>}
            {customers.map(customer => <SelectItem key={customer.id} value={customer.id}>{customer.name}</SelectItem>)}
          </SelectContent>
        </Select>}
      </Labeled>
      {(onCustomer || moreCustomers) && <div className="flex flex-wrap items-end gap-2">
        {onCustomer && <Button type="button" onClick={onCustomer} variant="outline" className="min-h-11"><Plus aria-hidden="true" /> Add customer</Button>}
        {moreCustomers}
      </div>}
      <Labeled label="Issue date" required>{id => <Input id={id} required type="date" value={issueDate} onChange={e => setIssueDate(e.target.value)} className="min-h-11" />}</Labeled>
      <Labeled label="Due date" required>{id => <Input id={id} required type="date" min={issueDate} value={dueDate} onChange={e => setDueDate(e.target.value)} className="min-h-11" />}</Labeled>
      <Labeled label="Currency" required>{id => <Select value={currency} onValueChange={value => setCurrency(value as Currency)}>
        <SelectTrigger id={id} className="min-h-11 w-full"><SelectValue /></SelectTrigger>
        <SelectContent>{Object.keys(currencies).map(code => <SelectItem key={code} value={code}>{code}</SelectItem>)}</SelectContent>
      </Select>}</Labeled>
    </div>
    <fieldset className="rounded-lg border p-3 sm:p-4">
      <legend className="px-1 font-semibold">Line items</legend>
      <div className="space-y-4">
        {lines.map((line,index) => <div key={line.id} className="grid min-w-0 grid-cols-2 gap-3 border-b pb-4 last:border-b-0 last:pb-0 sm:grid-cols-[minmax(8rem,1fr)_6rem_8rem_2.75rem]">
          <div className="col-span-2 sm:col-span-1">
            <Labeled label={"Description " + (index + 1)} required>{id => <Input id={id} required className="min-h-11" maxLength={200} value={line.description}
              onChange={e => edit(line.id, { description: e.target.value })} />}</Labeled>
          </div>
          <Labeled label={"Quantity " + (index + 1)} required>{id => <Input id={id} required className="min-h-11" type="number" inputMode="numeric" min={1} max={9999}
            value={line.quantity} onChange={e => edit(line.id, { quantity: e.target.value })} />}</Labeled>
          <Labeled label={"Unit price " + (index + 1)} required>{id => <Input id={id} required className="min-h-11" type="text" inputMode="decimal" maxLength={14}
            value={line.unitPrice} onChange={e => edit(line.id, { unitPrice: e.target.value })} />}</Labeled>
          {lines.length > 1 && <Button type="button" className="col-span-2 min-h-11 min-w-11 justify-self-end sm:col-span-1 sm:self-end" variant="ghost"
            aria-label={"Remove line " + (index + 1)} title={"Remove line " + (index + 1)}
            onClick={() => setLines(current => current.filter(item => item.id !== line.id))}><X aria-hidden="true" /></Button>}
        </div>)}
      </div>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <Button type="button" variant="outline" className="min-h-11" disabled={lines.length >= 20} onClick={() => {
          setLines(current => [...current, { id: nextLine, description: "", quantity: "1", unitPrice: "" }]);
          setNextLine(n => n + 1);
        }}><Plus aria-hidden="true" /> Add line item</Button>
        <p className="finance-value">Total {money(String(total), currency)}</p>
      </div>
    </fieldset>
    <Labeled label="Notes">{id => <Textarea id={id} maxLength={600} value={notes} onChange={e => setNotes(e.target.value)} />}</Labeled>
    <ErrorMessage focusOnError>{state.error}</ErrorMessage>
    <div className="flex flex-wrap gap-2">
      <SubmitButton pending={state.pending}>{invoice ? "Save changes" : "Save draft"}</SubmitButton>
      {onCancel && <Button type="button" className="min-h-11" variant="outline" onClick={onCancel}>Cancel</Button>}
    </div>
  </form>;
}

export function CustomerForm({ customer, save, cancel }: { customer?: Customer; save: (data: unknown) => Promise<void>; cancel: () => void }) {
  const status = useSubmission();
  return <form className="space-y-4" onSubmit={event => {
    const values = Object.fromEntries(new FormData(event.currentTarget));
    status.submit(event, () => save(values));
  }}>
    <ErrorMessage focusOnError>{status.error}</ErrorMessage>
    <Labeled label="Customer name" required>{id => <Input id={id} name="name" className="min-h-11" required maxLength={120} defaultValue={customer?.name} />}</Labeled>
    <Labeled label="Billing email address" required>{id => <Input id={id} name="billingEmail" type="email" className="min-h-11" required maxLength={254} defaultValue={customer?.billing_email} />}</Labeled>
    <Labeled label="Billing address">{id => <Textarea id={id} name="billingAddress" maxLength={400} defaultValue={customer?.billing_address} />}</Labeled>
    <div className="flex gap-2"><SubmitButton pending={status.pending}>Save customer</SubmitButton><Button type="button" variant="outline" className="min-h-11" onClick={cancel}>Cancel</Button></div>
  </form>;
}

export function PaymentForm({ invoice, save, cancel }: { invoice: Invoice; save: (data: unknown) => Promise<void>; cancel: () => void }) {
  const status = useSubmission();
  const [method, setMethod] = useState("Bank transfer");
  return <form className="space-y-4" onSubmit={event => {
    const values = Object.fromEntries(new FormData(event.currentTarget));
    status.submit(event, () => save({ ...values, method }));
  }}>
    <ErrorMessage focusOnError>{status.error}</ErrorMessage>
    <p className="finance-value">{reference(invoice.number)} · {money(invoice.total_minor, invoice.currency)}</p>
    <Labeled label="Payment date" required>{id => <Input id={id} name="paidOn" type="date" className="min-h-11" defaultValue={isoDate(new Date())} min={invoice.issue_date} max={isoDate(new Date())} required />}</Labeled>
    <Labeled label="Payment method" required>{id => <Select value={method} onValueChange={setMethod}>
      <SelectTrigger id={id} className="min-h-11 w-full"><SelectValue /></SelectTrigger>
      <SelectContent>{["Bank transfer", "ACH", "Check", "Other"].map(value => <SelectItem key={value} value={value}>{value}</SelectItem>)}</SelectContent>
    </Select>}</Labeled>
    <Labeled label="External payment reference" required>{id => <Input id={id} name="reference" className="min-h-11" required maxLength={140} />}</Labeled>
    <div className="flex flex-wrap gap-2"><SubmitButton pending={status.pending}>Record full payment</SubmitButton><Button type="button" variant="outline" className="min-h-11" onClick={cancel}>Cancel</Button></div>
  </form>;
}

export function IssueForm({ invoice, save, cancel }: { invoice: Invoice; save: () => Promise<void>; cancel: () => void }) {
  const status = useSubmission();
  return <form className="space-y-4" onSubmit={event => status.submit(event, save)}>
    <ErrorMessage focusOnError>{status.error}</ErrorMessage>
    <dl className="grid grid-cols-[5rem_minmax(0,1fr)] gap-2 text-sm">
      <dt>Customer</dt><dd className="font-medium [overflow-wrap:anywhere]">{invoice.customer}</dd>
      <dt>Recipient</dt><dd className="font-medium [overflow-wrap:anywhere]">{invoice.recipient}</dd>
      <dt>Total</dt><dd className="finance-value">{money(invoice.total_minor,invoice.currency)}</dd>
    </dl>
    <div className="flex flex-wrap gap-2"><SubmitButton pending={status.pending} pendingLabel="Queuing…">Issue and email invoice</SubmitButton><Button type="button" variant="outline" className="min-h-11" onClick={cancel}>Cancel</Button></div>
  </form>;
}
