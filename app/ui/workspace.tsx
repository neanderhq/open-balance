"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { User } from "@firebase/auth";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import { download, message, request } from "@/lib/client";
import type { Customer, Invoice, InvoiceDetail, WorkspaceData, WorkspaceSummary } from "@/lib/contracts";
import { dateLabel, money, reference } from "@/lib/format";
import { AttioFramework, type AttioFrameworkActions, type AttioFrameworkModel, type FrameworkRecord } from "@/src/neander-design-pack/attio/2.0.0/AttioFramework";
import { AttioCard } from "@/src/neander-design-pack/attio/2.0.0/AttioLayouts";
import { AccessFrame, ErrorMessage, StatusMessage, useSubmission } from "./common";
import { CustomerForm, InvoiceForm, IssueForm, PaymentForm } from "./invoice-forms";
import { deliveryLabel, ExportPanel, Settings } from "./settings";
import { useWorkspaceAccessibility } from "./workspace-accessibility";

type Overlay =
  | { type: "customer"; customer?: Customer }
  | { type: "edit" | "issue" | "payment"; invoice: Invoice }
  | null;

type Collection = "invoices" | "customers";
type WorkspaceView = WorkspaceData & { extended?: Partial<Record<Collection, true>> };

function mergeRows<T extends { id: string }>(first: T[], rest: T[]) {
  const ids = new Set(first.map(row => row.id));
  return [...first, ...rest.filter(row => !ids.has(row.id))];
}

function replaceRow<T extends { id: string }>(rows: T[], updated: T) {
  return rows.some(row => row.id === updated.id)
    ? rows.map(row => row.id === updated.id ? updated : row)
    : [...rows, updated];
}

function statusLabel(invoice: Invoice) {
  if (invoice.delivery === "rejected" || invoice.delivery === "unknown") return deliveryLabel[invoice.delivery];
  if (invoice.delivery === "queued" || invoice.delivery === "processing" || invoice.delivery === "submitting") return "Email queued";
  return invoice.status;
}

function invoiceRecord(invoice: Invoice, path: string, user: User): FrameworkRecord {
  const referenceLabel = invoice.number === null ? invoice.customer + " · Draft" : reference(invoice.number);
  const primary = invoice.number === null && !invoice.demo ? { id: "issue", label: "Review and send", icon: "send" as const }
    : invoice.delivery === "rejected" ? { id: "retry", label: "Retry invoice email", icon: "mail" as const }
      : invoice.sent_at && invoice.status !== "Paid" ? { id: "payment", label: "Record external payment", icon: "check" as const } : undefined;
  const secondary = [
    ...(invoice.number === null ? [{ id: "edit", label: "Edit draft", icon: "note" as const }] : []),
    ...(invoice.number !== null ? [{ id: "pdf", label: "Download PDF", icon: "download" as const }] : []),
  ];
  return {
    id: invoice.id, name: referenceLabel,
    fields: {
      customer: invoice.customer, status: invoice.status, due: invoice.due_date,
      amount: money(invoice.total_minor, invoice.currency),
      delivery: invoice.demo ? "Fictional sample" : invoice.delivery ? deliveryLabel[invoice.delivery] : "Unsent",
    },
    recordPage: {
      primaryAction: primary,
      secondaryActions: secondary,
      tabs: [
        { id: "overview", label: "Invoice", icon: "note" },
        { id: "history", label: "Activity", icon: "activity", content: <InvoiceHistory key={invoice.id} path={path + "/invoices/" + invoice.id} user={user} /> },
      ],
      sections: [
        { id: "billing", title: "Billing details", content: <InvoiceFacts invoice={invoice} /> },
        { id: "lines", title: "Line items", content: <InvoiceLines invoice={invoice} /> },
      ],
    },
  };
}

function InvoiceFacts({ invoice }: { invoice: Invoice }) {
  const details = [
    ["Customer", invoice.customer], ["Billing contact", invoice.recipient],
    ["Issue date", dateLabel(invoice.issue_date)], ["Due date", dateLabel(invoice.due_date)],
    ["Total", money(invoice.total_minor,invoice.currency)],
  ];
  return <div tabIndex={0} role="region" aria-label="Billing details" className="space-y-4 focus-visible:outline-2 focus-visible:outline-ring">
    <div className="flex flex-wrap items-center gap-2">
      <Badge variant="outline">{invoice.status}</Badge>
      {statusLabel(invoice) !== invoice.status && <Badge variant={invoice.delivery === "rejected" ? "destructive" : "secondary"}>{statusLabel(invoice)}</Badge>}
      {invoice.demo && <Badge variant="secondary">Fictional sample</Badge>}
    </div>
    <dl className="grid grid-cols-[minmax(5.5rem,0.55fr)_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm">
      {details.map(([key,value]) => <div className="contents" key={key}><dt className="text-muted-foreground">{key}</dt><dd className="font-medium [overflow-wrap:anywhere]">{value}</dd></div>)}
    </dl>
    {invoice.delivery === "unknown" && <ErrorMessage>The provider may have accepted this email. Contact the billing recipient before taking further action.</ErrorMessage>}
    {invoice.delivery === "accepted" && <p className="finance-subtext">The email provider accepted the invoice for delivery.</p>}
    {invoice.delivery === "cancelled" && <p className="finance-subtext">Invoice delivery was cancelled before submission.</p>}
    {invoice.status === "Paid" && invoice.paid_on && <div className="rounded-md border p-3">
      <p className="font-medium">Paid externally on {dateLabel(invoice.paid_on)}</p>
      <p className="finance-subtext">{invoice.payment_method} · {invoice.payment_reference}</p>
      <p className="finance-subtext">No further reminders will be sent.</p>
    </div>}
    {invoice.next_reminder && <p className="finance-subtext">Next reminder eligible {dateLabel(invoice.next_reminder)}.</p>}
  </div>;
}

function InvoiceLines({ invoice }: { invoice: Invoice }) {
  return <div className="space-y-3">
    <ul className="space-y-2">{invoice.lines.map((line,index) => <li key={index} className="flex flex-col gap-1 border-b pb-2 last:border-b-0 last:pb-0 sm:flex-row sm:justify-between">
      <div className="min-w-0"><p className="font-medium [overflow-wrap:anywhere]">{line.description}</p>
        <p className="finance-subtext">{line.quantity} × {money(line.unitMinor,invoice.currency)}</p></div>
      <p className="finance-value shrink-0">{money(line.totalMinor,invoice.currency)}</p>
    </li>)}</ul>
    {invoice.notes && <p className="whitespace-pre-wrap border-t pt-2 text-sm [overflow-wrap:anywhere]">{invoice.notes}</p>}
  </div>;
}

const activityLabel: Record<string,string> = {
  "draft-created": "Draft created", "draft-updated": "Draft updated", "invoice-queued": "Invoice email queued",
  "invoice-accepted": "Invoice email accepted by provider", "invoice-rejected": "Invoice email definitively rejected",
  "invoice-unknown": "Invoice email outcome unknown", "invoice-retry": "Invoice email retry requested",
  "reminder-queued": "Reminder queued", "reminder-accepted": "Reminder accepted by email provider",
  "reminder-rejected": "Reminder definitively rejected", "reminder-unknown": "Reminder email outcome unknown",
  "payment-recorded": "External payment recorded", "sample-loaded": "Fictional example loaded",
};
function InvoiceHistory({ path,user }: { path:string; user:User }) {
  const [detail,setDetail] = useState<InvoiceDetail | null>(null);
  const [error,setError] = useState("");
  const load = useCallback(async () => {
    try {
      setDetail(await request<InvoiceDetail>(path,user));
      setError("");
    } catch (cause) {
      setError(message(cause));
    }
  }, [path,user]);
  useEffect(() => { void Promise.resolve().then(load); }, [load]);
  return <div className="space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="text-base font-semibold">Invoice activity</h2><Button variant="outline" className="min-h-11" onClick={() => void load()}>Refresh activity</Button></div>
    <ErrorMessage>{error}</ErrorMessage>
    {!detail && !error && <p role="status">Loading activity…</p>}
    {detail && <><ol className="space-y-3">
      {detail.activity.map(event => <li key={event.id} className="border-b pb-2">
        <p className="font-medium">{activityLabel[event.kind] ?? event.kind}</p>
        <p className="finance-subtext">{dateLabel(event.created_at)} · {event.actor || "System"}{event.detail && " · " + event.detail}</p>
      </li>)}
    </ol><div className="space-y-2"><h3 className="text-sm font-semibold">Reminder delivery</h3>
      {detail.reminders.length ? <ul className="space-y-2">{detail.reminders.map(entry => <li key={entry.id} className="finance-subtext">
        Day {entry.offset_days} · {deliveryLabel[entry.state]} · {dateLabel(entry.accepted_at ?? entry.created_at)}
      </li>)}</ul> : <p className="finance-subtext">No reminders have been queued.</p>}
    </div></>}
  </div>;
}

export function BalanceWorkspace({ id, workspaces, user, demo, onSignOut, onSelect, onExit }: {
  id: string; workspaces: WorkspaceSummary[]; user: User; demo: boolean;
  onSignOut: () => Promise<void>; onSelect: (id: string) => void; onExit: () => Promise<void>;
}) {
  const [data,setData] = useState<WorkspaceView | null>(null);
  const [loadError,setLoadError] = useState("");
  const [overlay,setOverlay] = useState<Overlay>(null);
  const [notice,setNotice] = useState("");
  const trigger = useRef<HTMLElement | null>(null);
  const shell = useRef<HTMLDivElement>(null);
  const pollIndex = useRef(0);
  useWorkspaceAccessibility(shell, data !== null);
  const status = useSubmission();
  const path = "/workspaces/" + id;
  const refresh = useCallback(async () => {
    const fresh = await request<WorkspaceData>(path,user);
    setData(current => current ? {
      ...fresh,
      invoices: mergeRows(fresh.invoices, current.invoices),
      customers: mergeRows(fresh.customers, current.customers),
      invoiceCursor: current.extended?.invoices ? current.invoiceCursor : fresh.invoiceCursor,
      customerCursor: current.extended?.customers ? current.customerCursor : fresh.customerCursor,
      extended: current.extended,
    } : fresh);
    setLoadError("");
  },[path,user]);
  const loadRecord = useCallback(async (collection: Collection, recordId: string) => {
    const recordPath = path + "/" + collection + "/" + recordId;
    if (collection === "invoices") {
      const { invoice } = await request<Pick<InvoiceDetail, "invoice">>(recordPath + "?summary=1",user);
      setData(current => current && { ...current, invoices: replaceRow(current.invoices, invoice) });
    } else {
      const customer = await request<Customer>(recordPath,user);
      setData(current => current && { ...current, customers: replaceRow(current.customers, customer) });
    }
  },[path,user]);
  useEffect(() => { void Promise.resolve().then(refresh).catch(error => setLoadError(message(error))); },[refresh]);
  const ready = data !== null;
  useEffect(() => {
    if (!ready) return;
    const openLinkedRecord = () => {
      const match = /^#(invoices|customers)\/([\dA-Fa-f-]{36})$/.exec(window.location.hash);
      if (match && (match[1] === "invoices" || match[1] === "customers")) {
        void loadRecord(match[1], match[2]).catch(() => {});
      }
    };
    openLinkedRecord();
    window.addEventListener("hashchange", openLinkedRecord);
    return () => window.removeEventListener("hashchange", openLinkedRecord);
  }, [ready,loadRecord]);
  useEffect(() => {
    const queued = data?.invoices.filter(invoice => ["queued", "processing", "submitting"].includes(invoice.delivery ?? ""));
    if (!queued?.length) return;
    const timer = window.setTimeout(() => {
      const invoice = queued[pollIndex.current++ % queued.length];
      void loadRecord("invoices", invoice.id).catch(() => {
        void refresh().catch(() => {});
      });
    },5000);
    return () => window.clearTimeout(timer);
  }, [data,loadRecord,refresh]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""),2600);
    return () => window.clearTimeout(timer);
  }, [notice]);

  function open(value: Exclude<Overlay,null>) {
    setNotice("");
    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setOverlay(value);
  }
  function close() { setOverlay(null); }

  const invoiceRecords = useMemo(() => data?.invoices.map(invoice => invoiceRecord(invoice,path,user)) ?? [], [data,path,user]);

  if (!data) return <AccessFrame title="Your finance workspace" description={loadError ? "Workspace data is temporarily unavailable." : "Loading invoices and customers."}>
    <ErrorMessage>{loadError || status.error}</ErrorMessage>
    {loadError && <div className="entry-actions">
      <Button variant="outline" className="min-h-11" onClick={() => void status.run(refresh)}>Reload workspace</Button>
      <Button variant="ghost" className="min-h-11" onClick={() => void status.run(onExit)}>Return to workspaces</Button>
    </div>}
  </AccessFrame>;
  const workspace = data.workspace;
  const more = (collection: Collection) => {
    const invoices = collection === "invoices";
    const cursor = invoices ? data.invoiceCursor : data.customerCursor;
    if (!cursor) return undefined;
    return <Button type="button" variant="outline" className="m-2 min-h-11" disabled={status.pending}
      onClick={() => void status.run(async () => {
        const query = new URLSearchParams({ [invoices ? "invoiceAfter" : "customerAfter"]: cursor });
        const page = await request<WorkspaceData>(path + "?" + query, user);
        setData(current => current && {
          ...current,
          ...(invoices
            ? { invoices: mergeRows(current.invoices, page.invoices), invoiceCursor: page.invoiceCursor }
            : { customers: mergeRows(current.customers, page.customers), customerCursor: page.customerCursor }),
          extended: { ...current.extended, [collection]: true },
        });
      })}>Load more {collection}</Button>;
  };
  const changes = async (suffix: string, method: string, value?: unknown) => {
    const saved = await request<{ id?: string }>(path + suffix,user,method,value);
    await refresh();
    const [,collection,recordId] = suffix.split("/");
    if (collection === "invoices" || collection === "customers") {
      const id = recordId || saved.id;
      if (id) await loadRecord(collection,id);
    }
  };
  const startNewInvoice = async (values: unknown) => {
    const saved = await request<{ id: string }>(path + "/invoices",user,"POST",values);
    await refresh();
    setNotice("Invoice draft saved.");
    window.location.hash = "invoices/" + saved.id;
  };
  const collectionActions: AttioFrameworkActions = {
    signOut: async () => { await onSignOut(); return true; },
    switchWorkspace: onSelect,
    recordAction: (kind, id, action) => {
      setNotice("");
      if (kind === "customers" && action === "custom:edit-customer") {
        const customer = data.customers.find(row => row.id === id);
        if (customer) open({ type:"customer", customer });
        return;
      }
      const invoice = data.invoices.find(row => row.id === id);
      if (!invoice) return;
      if (action === "custom:issue") open({ type:"issue",invoice });
      if (action === "custom:payment") open({ type:"payment",invoice });
      if (action === "custom:edit") open({ type:"edit",invoice });
      if (action === "custom:pdf") void status.run(async () => download(path + "/invoices/" + id + "/pdf",user,reference(invoice.number) + ".pdf"));
      if (action === "custom:retry") void status.run(async () => {
        await changes("/invoices/" + id + "/retry","POST");
        setNotice("Invoice email retry processed. Check the delivery status.");
      });
    },
  };
  const model: AttioFrameworkModel = {
    workspace: workspace.name,
    workspaceId: workspace.id,
    initials: workspace.name.trim().slice(0,2).toUpperCase(),
    workspaces: workspaces.map(workspace => ({ id: workspace.id, name: workspace.name, initials: workspace.name.slice(0,2).toUpperCase() })),
    pages: [
      { id:"create", label:"New invoice", icon:"plus", title:"New invoice", description:"Save an itemized draft, then review the billing recipient before sending.", content:
        <AttioCard><InvoiceForm customers={data.customers} moreCustomers={more("customers")} onCustomer={() => open({ type:"customer" })} onSave={startNewInvoice} /></AttioCard> },
      { id:"exports",label:"Reconciliation",icon:"download",title:"Reconciliation",description:"Export invoice and payment data for your accounting system. Join the files by invoice reference.",content:<ExportPanel path={path} user={user} /> },
      ...(workspace.role === "owner" ? [{ id:"billing-settings",label:"Workspace settings",icon:"settings" as const,title:"Workspace settings",
        content:<Settings path={path} workspace={workspace} user={user} demo={demo} refresh={refresh} /> }] : []),
    ],
    objects: [
      {
        id:"invoices",label:"Invoices",singular:"Invoice",icon:"note",
        columns:[
          { key:"customer",label:"Customer",icon:"company",sortable:true,width:205 },
          { key:"status",label:"Status",icon:"activity",sortable:true,width:108 },
          { key:"due",label:"Due date",kind:"date",sortable:true,width:121 },
          { key:"amount",label:"Amount",kind:"number",width:142 },
          { key:"delivery",label:"Delivery",icon:"mail",width:185 },
        ],
        records:invoiceRecords,
        footer:more("invoices"),
        emptyState:{ title:"No invoices to show",description:"Open New invoice to create a draft, or clear your filter." },
      },
      {
        id:"customers",label:"Customers",singular:"Customer",icon:"company",color:"cyan",
        columns:[{ key:"email",label:"Billing email",icon:"mail",width:300 },{ key:"address",label:"Billing address",kind:"location",width:290 }],
        records:data.customers.map(customer => ({
          id:customer.id,name:customer.name,fields:{ email:customer.billing_email,address:customer.billing_address.replaceAll("\n",", ") },
          recordPage:{
            properties:[
              { label:"Billing email",icon:"mail",value:customer.billing_email },
              { label:"Billing address",icon:"globe",value:customer.billing_address.replaceAll("\n",", ") },
            ],
            primaryAction:{ id:"edit-customer",label:"Edit billing contact",icon:"note" },
          },
        })),
        footer:more("customers"),
        emptyState:{ title:"No customers to show",description:"Add a customer from the New invoice form." },
      },
    ],
  };
  const overlayTitle = overlay?.type === "customer" ? (overlay.customer ? "Edit billing contact" : "Add customer")
    : overlay?.type === "edit" ? "Edit invoice draft" : overlay?.type === "issue" ? "Review invoice delivery" : "Record external payment";

  return <>
    <h1 className="sr-only">Open Balance workspace</h1>
    <div ref={shell} onSubmitCapture={() => setNotice("")}><AttioFramework model={model} actions={collectionActions} /></div>
    {(notice || status.error) && <div className="pointer-events-none fixed inset-x-4 bottom-4 z-40 mx-auto max-w-sm"><ErrorMessage>{status.error}</ErrorMessage><StatusMessage>{notice}</StatusMessage></div>}
    <Dialog open={!!overlay} onOpenChange={value => { if (!value) close(); }}>
      <DialogContent className="max-h-[calc(100svh-2rem)] overflow-y-auto max-sm:[&>[data-slot=dialog-close]]:size-11 max-sm:[&>[data-slot=dialog-close]]:grid max-sm:[&>[data-slot=dialog-close]]:place-items-center max-sm:[&>[data-slot=dialog-close]]:top-1 max-sm:[&>[data-slot=dialog-close]]:right-1 sm:max-w-2xl"
        onEscapeKeyDown={event => event.stopPropagation()}
        onCloseAutoFocus={event => { const target = trigger.current; if (target?.isConnected) { event.preventDefault(); target.focus(); } }}>
        <DialogHeader><DialogTitle>{overlayTitle}</DialogTitle>
          <DialogDescription>{overlay?.type === "issue" ? "The billing contact will receive the numbered PDF by email."
            : overlay?.type === "payment" ? "Record the full amount already received outside Open Balance. This stops reminders."
            : overlay?.type === "customer" ? "Use the contact who should receive invoices and reminders."
            : "Update the customer, dates and line items for this draft."}</DialogDescription>
        </DialogHeader>
        {overlay?.type === "customer" && <CustomerForm customer={overlay.customer} cancel={close} save={async value => {
          await changes("/customers" + (overlay.customer ? "/" + overlay.customer.id : ""),overlay.customer ? "PATCH" : "POST",value);
          setNotice("Billing contact saved."); close();
        }} />}
        {overlay?.type === "edit" && <InvoiceForm invoice={overlay.invoice} customers={data.customers} moreCustomers={more("customers")} onCancel={close}
          onSave={async value => { await changes("/invoices/" + overlay.invoice.id,"PATCH",value); setNotice("Draft changes saved."); close(); }} />}
        {overlay?.type === "issue" && <IssueForm invoice={overlay.invoice} cancel={close} save={async () => {
          const result = await request<InvoiceDetail>(path + "/invoices/" + overlay.invoice.id + "/issue",user,"POST",
            { version:overlay.invoice.version,recipient:overlay.invoice.recipient });
          await refresh();
          setData(current => current && { ...current, invoices:replaceRow(current.invoices,result.invoice) });
          setNotice(result.invoice.delivery ? deliveryLabel[result.invoice.delivery] : "Updated invoice delivery.");
          close();
        }} />}
        {overlay?.type === "payment" && <PaymentForm invoice={overlay.invoice} cancel={close} save={async values => {
          await changes("/invoices/" + overlay.invoice.id + "/payments","POST",values);
          setNotice("External payment recorded. Reminders stopped."); close();
        }} />}
      </DialogContent>
    </Dialog>
  </>;
}
