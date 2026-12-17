"use client";

import { LogOut } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { ChevronDown } from "lucide-react";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { useState, type ReactNode } from "react";

export function Account({ name, email, detail, children }: { name: string; email: string; detail?: string[]; children: ReactNode }) {
  const initials = name.trim().split(/\s+/).slice(0, 2).map(word => word[0]).join("").toUpperCase();
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger data-ui="account" aria-label={`${initials} Account menu for ${name}`}>
        <span aria-hidden="true" data-ui="avatar">{initials}</span>
        <ChevronDown size={16} aria-hidden />
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className="family-menu" align="end" sideOffset={8} collisionPadding={16}>
          <DropdownMenu.Label><strong data-account-name>{name}</strong><small data-account-email>{email}</small>{detail?.map((line, index) => <small key={index}>{line}</small>)}</DropdownMenu.Label>
          <DropdownMenu.Separator />
          {children}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

export function WorkspaceAccount({ name, email, signOut }: {
  name: string; email: string; signOut: () => Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  return <div className="workspace-account">
    <Account name={name} email={email}>
      <DropdownMenu.Item onSelect={() => { setFailed(false); setConfirming(true); }}><LogOut size={16} aria-hidden="true" /><span>Sign out</span></DropdownMenu.Item>
    </Account>
    <AlertDialog open={confirming} onOpenChange={setConfirming}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Sign out?</AlertDialogTitle>
          <AlertDialogDescription>You will need to sign in again to access this workspace.</AlertDialogDescription>
        </AlertDialogHeader>
        {failed && <p role="alert">Could not sign out. Please try again.</p>}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
          <AlertDialogAction disabled={pending} onClick={async event => {
            event.preventDefault();
            setPending(true);
            try { await signOut(); setConfirming(false); }
            catch { setFailed(true); }
            finally { setPending(false); }
          }}>{pending ? "Signing out…" : "Sign out"}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </div>;
}
