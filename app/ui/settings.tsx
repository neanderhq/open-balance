"use client";

import { useCallback, useEffect, useState } from "react";
import type { User } from "@firebase/auth";
import { Download } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { download, message, request } from "@/lib/client";
import type { DeliveryState, Team, Workspace } from "@/lib/contracts";
import { AttioCard, AttioSection, AttioStack } from "@/src/neander-design-pack/attio/2.0.0/AttioLayouts";
import { dateLabel } from "@/lib/format";
import { ErrorMessage, Labeled, StatusMessage, SubmitButton, useSubmission } from "./common";

export const deliveryLabel: Record<DeliveryState, string> = {
  queued: "Queued", processing: "Preparing", submitting: "Submitting", accepted: "Accepted by email provider",
  rejected: "Confirmed failure", unknown: "Delivery unknown", cancelled: "Cancelled",
};

export function ExportPanel({ path, user }: { path: string; user: User }) {
  const status = useSubmission();
  return <AttioStack gap={4}>
    <ErrorMessage focusOnError>{status.error}</ErrorMessage>
    <StatusMessage>{status.notice}</StatusMessage>
    <AttioCard padding={6}><div className="flex flex-col items-start justify-between gap-4 sm:flex-row sm:items-center">
      <div>
        <h2 className="text-base font-semibold">Invoice records</h2>
        <p className="finance-subtext">Issued invoices with customer, dates, currency, amount and status.</p>
      </div>
      <Button disabled={status.pending} className="max-md:min-h-11" variant="outline" onClick={() => void status.run(async () => {
        await download(path + "/export/invoices", user, "invoices.csv");
        status.setNotice("Invoice CSV downloaded.");
      })}><Download aria-hidden="true" /> Download invoices</Button>
    </div></AttioCard>
    <AttioCard padding={6}><div className="flex flex-col items-start justify-between gap-4 sm:flex-row sm:items-center">
      <div>
        <h2 className="text-base font-semibold">External payment records</h2>
        <p className="finance-subtext">Payments include the invoice reference and the payment date, method and reference.</p>
      </div>
      <Button disabled={status.pending} className="max-md:min-h-11" variant="outline" onClick={() => void status.run(async () => {
        await download(path + "/export/payments", user, "payments.csv");
        status.setNotice("Payment CSV downloaded.");
      })}><Download aria-hidden="true" /> Download payments</Button>
    </div></AttioCard>
  </AttioStack>;
}

export function Settings({ path, workspace, user, demo, refresh }: { path: string; workspace: Workspace; user: User; demo: boolean; refresh: () => Promise<void> }) {
  return <AttioStack gap={6}>
    <BillingSettings path={path} workspace={workspace} user={user} refresh={refresh} />
    <ReminderSettings path={path} workspace={workspace} user={user} refresh={refresh} />
    <TeamSettings path={path} user={user} />
    {demo && <DemoSettings path={path} workspace={workspace} user={user} refresh={refresh} />}
  </AttioStack>;
}

function BillingSettings({ path, workspace, user, refresh }: { path: string; workspace: Workspace; user: User; refresh: () => Promise<void> }) {
  const status = useSubmission();
  return <AttioSection title="Billing identity" description="Customers see this name and reply address on new invoices.">
    <AttioCard padding={6}><form className="space-y-4" onSubmit={event => {
      const values = Object.fromEntries(new FormData(event.currentTarget));
      status.submit(event, async () => {
        await request(path, user, "PATCH", values);
        await refresh();
        status.setNotice("Billing identity saved.");
      });
    }}>
      <ErrorMessage focusOnError>{status.error}</ErrorMessage><StatusMessage>{status.notice}</StatusMessage>
      <div className="grid gap-4 sm:grid-cols-2">
        <Labeled label="Workspace name" required>{id => <Input id={id} name="name" className="max-md:min-h-11" required maxLength={100} defaultValue={workspace.name} />}</Labeled>
        <Labeled label="Billing reply address" required>{id => <Input id={id} name="billingEmail" type="email" required maxLength={254} className="max-md:min-h-11" defaultValue={workspace.billing_email} />}</Labeled>
      </div>
      <SubmitButton pending={status.pending}>Save billing identity</SubmitButton>
    </form></AttioCard>
  </AttioSection>;
}

function ReminderSettings({ path, workspace, user, refresh }: { path: string; workspace: Workspace; user: User; refresh: () => Promise<void> }) {
  const status = useSubmission();
  const [enabled,setEnabled] = useState(workspace.reminders_enabled);
  const [days,setDays] = useState(workspace.reminder_days.join(", "));
  return <AttioSection title="Overdue reminders" description="Send the original PDF to the invoice’s billing recipient. Reminders end as soon as Finance records payment.">
    <AttioCard padding={6}><form className="space-y-4" onSubmit={event => status.submit(event, async () => {
      const offsets = days.split(",").map(value => value.trim()).filter(Boolean);
      if (offsets.some(value => !/^\d+$/.test(value))) throw new Error("Enter whole numbers separated by commas.");
      await request(path + "/policy",user,"PATCH",{ days:offsets.map(Number), enabled });
      await refresh();
      status.setNotice(enabled ? "Reminder schedule saved." : "Reminders are paused.");
    })}>
      <ErrorMessage focusOnError>{status.error}</ErrorMessage><StatusMessage>{status.notice}</StatusMessage>
      <Labeled label="Enable overdue reminders">{id => <div className="flex max-md:min-h-11 items-center">
        <Switch id={id} checked={enabled} onCheckedChange={setEnabled} className="relative after:absolute after:inset-[min(0px,calc((100%_-_44px)/2))]" />
      </div>}</Labeled>
      <Labeled label="Overdue days" hint="Enter up to six whole numbers, separated by commas. For example, 1, 7, 14. Dates use UTC.">{(id,description) =>
        <Input id={id} aria-describedby={description} value={days} onChange={event => setDays(event.target.value)} className="max-md:min-h-11 sm:max-w-sm" maxLength={35} placeholder="1, 7, 14" />}
      </Labeled>
      <SubmitButton pending={status.pending}>Save reminder schedule</SubmitButton>
    </form></AttioCard>
  </AttioSection>;
}

function TeamSettings({ path, user }: { path: string; user: User }) {
  const [result, setResult] = useState<Team | null>(null);
  const [loadError, setLoadError] = useState("");
  const [remove, setRemove] = useState<string | null>(null);
  const status = useSubmission();
  const load = useCallback(async () => {
    try {
      setResult(await request<Team>(path + "/team", user));
      setLoadError("");
    } catch (error) {
      setLoadError(message(error));
    }
  }, [path,user]);
  useEffect(() => { void Promise.resolve().then(load); }, [load]);

  return <AttioSection title="Team" description="Finance can issue invoices, record payments and export records. Owners manage team access and settings.">
    <AttioCard padding={6}><div className="space-y-4">
      <form className="space-y-3" onSubmit={event => {
        const form = event.currentTarget;
        const email = new FormData(form).get("email");
        status.submit(event, async () => {
          const response = await request<{ state: DeliveryState }>(path + "/team", user, "POST",{ email });
          status.setNotice("Invitation · " + deliveryLabel[response.state]);
          form.reset();
          await load();
        });
      }}>
        <ErrorMessage focusOnError>{status.error}</ErrorMessage><ErrorMessage>{loadError}</ErrorMessage><StatusMessage>{status.notice}</StatusMessage>
        <div className="flex flex-col items-start gap-3 sm:flex-row sm:items-end">
          <div className="w-full max-w-sm"><Labeled label="Finance email address" required>{id => <Input id={id} name="email" type="email" maxLength={254} required className="max-md:min-h-11" />}</Labeled></div>
          <SubmitButton pending={status.pending} pendingLabel="Sending…">Send Finance invitation</SubmitButton>
        </div>
      </form>
      {!result && !loadError && <p className="finance-subtext" role="status">Loading team…</p>}
      {loadError && <Button variant="outline" className="max-md:min-h-11" onClick={() => void load()}>Reload team</Button>}
      {result && <ul className="space-y-2" aria-label="Workspace members">{result.members.map(member => <li key={member.uid} className="flex flex-wrap items-center justify-between gap-2 border-t py-2">
        <div className="min-w-0"><p className="break-all font-medium">{member.email}</p><p className="finance-subtext">{member.role === "owner" ? "Owner" : "Finance"}</p></div>
        {member.role === "finance" && (remove === member.uid ? <div className="flex flex-wrap gap-2">
          <Button className="max-md:min-h-11" variant="outline" onClick={() => setRemove(null)}>Keep member</Button>
          <Button className="max-md:min-h-11" variant="destructive" disabled={status.pending} onClick={() => void status.run(async () => {
            await request(path + "/team/" + encodeURIComponent(member.uid),user,"DELETE");
            setRemove(null);
            status.setNotice("Finance access removed.");
            await load();
          })}>Confirm access removal</Button>
        </div> : <Button className="max-md:min-h-11" variant="ghost" onClick={() => setRemove(member.uid)}>Remove access</Button>)}
      </li>)}</ul>}
      {!!result?.invites.length && <ul className="space-y-2" aria-label="Pending invitations">{result.invites.map(invite => <li key={invite.id} className="flex flex-wrap items-center justify-between gap-2 border-t py-2">
        <div className="min-w-0">
          <p className="break-all font-medium">{invite.email}</p>
          <p className="finance-subtext">{deliveryLabel[invite.state]} · Expires {dateLabel(invite.expires_at)}</p>
        </div>
        <Button className="min-h-11" variant="ghost" disabled={status.pending} aria-label={"Revoke invitation for " + invite.email} onClick={() => void status.run(async () => {
          await request(path + "/team/invites/" + invite.id, user, "DELETE");
          status.setNotice("Invitation revoked.");
          await load();
        })}>Revoke invitation</Button>
      </li>)}</ul>}
    </div></AttioCard>
  </AttioSection>;
}

function DemoSettings({ path, user, workspace, refresh }: { path: string; user: User; workspace: Workspace; refresh: () => Promise<void> }) {
  const status = useSubmission();
  return <AttioSection title="Fictional examples" description="Load example customers and invoices in four statuses. Examples cannot send email.">
    <AttioCard padding={6}><div className="space-y-3">
      <ErrorMessage focusOnError>{status.error}</ErrorMessage>
      <Button variant="outline" disabled={workspace.demo_loaded || status.pending} className="max-md:min-h-11" onClick={() => void status.run(async () => {
        await request(path + "/demo", user, "POST");
        await refresh();
      })}>{workspace.demo_loaded ? "Examples are loaded" : "Load fictional data"}</Button>
    </div></AttioCard>
  </AttioSection>;
}
