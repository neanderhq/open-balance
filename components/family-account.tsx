"use client";

import { DropdownMenu } from "radix-ui";
import { ChevronDown } from "lucide-react";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { useState, type ReactNode } from "react";

export function Account({ name, detail, children }: { name: string; detail: string; children: ReactNode }) {
  const initials = name.trim().split(/\s+/).slice(0, 2).map(word => word[0]).join("").toUpperCase();
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger data-ui="account" aria-label={`${initials} Account menu for ${name}`}>
        <span aria-hidden="true" data-ui="avatar">{initials}</span>
        <ChevronDown size={16} aria-hidden />
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className="family-menu" align="end" sideOffset={6} collisionPadding={12}>
          <DropdownMenu.Label><strong>{name}</strong><small>{detail}</small></DropdownMenu.Label>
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
    <Account name={name} detail={email}>
      <DropdownMenu.Item onSelect={() => { setFailed(false); setConfirming(true); }}>Sign out</DropdownMenu.Item>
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
