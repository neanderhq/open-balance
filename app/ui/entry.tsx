"use client";

import { applyActionCode, confirmPasswordReset, createUserWithEmailAndPassword, onAuthStateChanged,
  signInWithEmailAndPassword, signOut, verifyPasswordResetCode, type Auth, type User } from "@firebase/auth";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { installAuth, message, request } from "@/lib/client";
import type { AuthConfig, WorkspaceSummary } from "@/lib/contracts";
import { AccessFrame, ErrorMessage, Labeled, StatusMessage, SubmitButton, useSubmission } from "./common";
import { BalanceWorkspace } from "./workspace";

function useIdentity() {
  const [ready, setReady] = useState<{ auth: Auth; config: AuthConfig } | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(() => {
    setError("");
    void request<{ configured: false } | { configured: true; config: AuthConfig }>("/config").then(result => {
      if (!result.configured) throw new Error("Identity setup is unavailable. Check that managed auth is provisioned.");
      setReady({ auth: installAuth(result.config), config: result.config });
    }).catch(cause => setError(message(cause)));
  }, []);
  useEffect(() => { void Promise.resolve().then(load); }, [load]);
  return { ready, error, load };
}

type Mode = "signin" | "signup" | "reset";
function AuthForm({ auth, invite, onVerificationError }: { auth: Auth; invite: string | null; onVerificationError: (error: string) => void }) {
  const [mode, setMode] = useState<Mode>("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const status = useSubmission();
  const heading = mode === "signup" ? "Create your account" : mode === "reset" ? "Reset your password" : "Sign in to Open Balance";
  const description = invite ? "Use the email address that received your Finance invitation."
    : mode === "reset" ? "We’ll email a reset link if this address has an account."
      : "Manage invoices, follow-ups and payments in one workspace.";

  function change(next: Mode) {
    setMode(next);
    setPassword("");
  }

  return <AccessFrame title={heading} description={description}>
    <form key={mode} className="space-y-4" onSubmit={event => status.submit(event, async () => {
      if (mode === "reset") {
        await request("/reset", undefined, "POST", { email: email.trim() });
        status.setNotice("If this email has an account, a reset link has been requested.");
        return;
      }
      try {
        if (mode === "signup") {
          const { user } = await createUserWithEmailAndPassword(auth, email.trim(), password);
          try {
            await request("/verify", user, "POST");
          } catch (cause) { onVerificationError(message(cause)); }
        } else {
          await signInWithEmailAndPassword(auth, email.trim(), password);
        }
      } catch {
        throw new Error(mode === "signup" ? "Could not create this account. Use a valid email and a password of at least 12 characters, or sign in." : "Sign-in failed. Check your email and password.");
      }
    })}>
      <ErrorMessage>{status.error}</ErrorMessage>
      <StatusMessage>{status.notice}</StatusMessage>
      <Labeled label="Email address" required>{id => <Input id={id} type="email" autoComplete="email" required maxLength={254} value={email} onChange={e => setEmail(e.target.value)} className="max-md:min-h-11" />}</Labeled>
      {mode !== "reset" && <Labeled label="Password" required hint={mode === "signup" ? "Use at least 12 characters." : undefined}>{(id, details) =>
        <Input id={id} type="password" required minLength={mode === "signup" ? 12 : undefined} maxLength={256} aria-describedby={details}
          autoComplete={mode === "signup" ? "new-password" : "current-password"} value={password} onChange={e => setPassword(e.target.value)} className="max-md:min-h-11" />}
      </Labeled>}
      <div className="entry-actions">
        <SubmitButton pending={status.pending} pendingLabel="Please wait…">{mode === "signup" ? "Create account" : mode === "reset" ? "Request reset link" : "Sign in"}</SubmitButton>
        {mode === "signin" && <Button variant="ghost" type="button" onClick={() => change("reset")} className="max-md:min-h-11">Forgot password?</Button>}
      </div>
    </form>
    <div className="entry-alternate">
      {mode === "signin" ? <><span>New to Open Balance?</span><Button variant="link" className="max-md:min-h-11 px-1" type="button" onClick={() => change("signup")}>Create an account</Button></>
        : <Button variant="link" className="max-md:min-h-11 px-0" type="button" onClick={() => change("signin")}>Back to sign in</Button>}
    </div>
  </AccessFrame>;
}

function VerifyEmail({ user, error, onContinue, onSignOut }: { user: User; error: string; onContinue: () => void; onSignOut: () => Promise<void> }) {
  const status = useSubmission();
  return <AccessFrame title="Check your email" description={"Confirm " + user.email + " before entering a workspace."}>
    <ErrorMessage>{status.error || error}</ErrorMessage>
    <StatusMessage>{status.notice}</StatusMessage>
    <div className="grid gap-2">
      <Button className="max-md:min-h-11" disabled={status.pending} onClick={() => void status.run(async () => {
        await user.reload();
        if (!user.emailVerified) throw new Error("Email verification is still pending. Open the link first.");
        await user.getIdToken(true);
        onContinue();
      })}>I’ve verified my email</Button>
      <Button className="max-md:min-h-11" variant="outline" disabled={status.pending} onClick={() => void status.run(async () => {
        await request("/verify", user, "POST");
        status.setNotice("Verification requested. Check your inbox before requesting another link.");
      })}>Send verification email</Button>
      <Button className="max-md:min-h-11" variant="ghost" onClick={() => void status.run(onSignOut)}>Sign out</Button>
    </div>
  </AccessFrame>;
}

export function Entry() {
  const { ready, error, load } = useIdentity();
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [verified, setVerified] = useState(false);
  const [invite, setInvite] = useState<string | null>(null);
  const [verificationError, setVerificationError] = useState("");
  useEffect(() => {
    if (!ready) return;
    return onAuthStateChanged(ready.auth, next => {
      setUser(next);
      setVerified(next?.emailVerified === true);
    });
  }, [ready]);
  useEffect(() => {
    function readInvitation() {
      const fromLink = new URLSearchParams(window.location.hash.slice(1)).get("invite");
      if (fromLink && /^[A-Za-z0-9_-]{43}$/.test(fromLink)) {
        sessionStorage.setItem("open-balance-invitation", fromLink);
        window.history.replaceState(null, "", "/");
      }
      const code = sessionStorage.getItem("open-balance-invitation");
      if (code) setInvite(code);
    }
    void Promise.resolve().then(readInvitation);
    window.addEventListener("hashchange", readInvitation);
    return () => window.removeEventListener("hashchange", readInvitation);
  }, []);

  if (!ready || user === undefined) return <AccessFrame title="Open Balance" description={error ? "Workspace sign-in needs managed identity." : "Loading your secure workspace."}>
    <ErrorMessage>{error}</ErrorMessage>
    {error && <Button className="max-md:min-h-11" variant="outline" onClick={load}>Try again</Button>}
  </AccessFrame>;
  if (!user) return <AuthForm auth={ready.auth} invite={invite} onVerificationError={setVerificationError} />;
  const leave = async () => { await signOut(ready.auth); };
  if (!verified) return <VerifyEmail user={user} error={verificationError} onContinue={() => setVerified(true)} onSignOut={leave} />;
  return <WorkspaceEntry key={user.uid} user={user} invite={invite} demo={ready.config.demo} onSignOut={leave} onInviteDone={() => {
    setInvite(null);
    sessionStorage.removeItem("open-balance-invitation");
    window.history.replaceState(null, "", "/");
  }} />;
}

function WorkspaceEntry({ user, invite, demo, onSignOut, onInviteDone }: {
  user: User; invite: string | null; demo: boolean; onSignOut: () => Promise<void>; onInviteDone: () => void;
}) {
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [loadFailure, setLoadFailure] = useState("");
  const submission = useSubmission();

  const load = useCallback(async (forced?: string) => {
    const result = await request<{ workspaces: WorkspaceSummary[] }>("/workspaces", user);
    const remembered = forced || localStorage.getItem("open-balance:" + user.uid);
    setWorkspaces(result.workspaces);
    setLoadFailure("");
    setSelected(result.workspaces.find(w => w.id === remembered)?.id ?? result.workspaces[0]?.id ?? null);
  }, [user]);
  useEffect(() => {
    void Promise.resolve().then(() => load()).catch(error => setLoadFailure(message(error)));
  }, [load]);
  function select(id: string) {
    localStorage.setItem("open-balance:" + user.uid, id);
    setSelected(id);
  }

  if (invite) return <AccessFrame title="Join the finance team" description={"You are signed in as " + user.email + "."}>
    <ErrorMessage>{submission.error}</ErrorMessage>
    <Button className="max-md:min-h-11" disabled={submission.pending} onClick={() => void submission.run(async () => {
      const result = await request<{ id: string }>("/accept-invite", user, "POST", { token: invite });
      await load(result.id);
      select(result.id);
      onInviteDone();
    })}>Accept Finance invitation</Button>
    <div className="entry-actions">
      <Button variant="ghost" className="max-md:min-h-11" onClick={() => void submission.run(onSignOut)}>Use another account</Button>
      <Button variant="link" onClick={onInviteDone} className="max-md:min-h-11">Continue without invitation</Button>
    </div>
  </AccessFrame>;

  if (workspaces && selected) return <BalanceWorkspace key={selected} id={selected} workspaces={workspaces} demo={demo} user={user}
    onSelect={select} onSignOut={onSignOut} onExit={async () => { localStorage.removeItem("open-balance:" + user.uid); await load(); }} />;

  if (!workspaces) return <AccessFrame title="Your workspaces" description={loadFailure ? "Membership could not load." : "Loading your membership."}>
    <ErrorMessage>{submission.error || loadFailure}</ErrorMessage>
    <div className="entry-actions">
      <Button variant="outline" className="max-md:min-h-11" onClick={() => void submission.run(() => load())}>Retry loading</Button>
      <Button variant="ghost" className="max-md:min-h-11" onClick={() => void submission.run(onSignOut)}>Sign out</Button>
    </div>
  </AccessFrame>;

  return <AccessFrame title="Create a workspace" description="Set the name and reply address your customers will see on invoices.">
    <form className="space-y-4" onSubmit={event => {
      const values = new FormData(event.currentTarget);
      submission.submit(event, async () => {
        const result = await request<{ id: string }>("/workspaces", user, "POST", { name: values.get("name"), billingEmail: values.get("billingEmail") });
        await load(result.id);
        select(result.id);
      });
    }}>
      <ErrorMessage>{submission.error}</ErrorMessage>
      <Labeled label="Workspace name" required>{id => <Input id={id} name="name" className="max-md:min-h-11" maxLength={100} required />}</Labeled>
      <Labeled label="Billing reply address" required>{id => <Input id={id} name="billingEmail" type="email" className="max-md:min-h-11" defaultValue={user.email ?? ""} maxLength={254} required />}</Labeled>
      <div className="entry-actions">
        <SubmitButton pending={submission.pending}>Create workspace</SubmitButton>
        <Button variant="ghost" className="max-md:min-h-11" type="button" onClick={() => void submission.run(onSignOut)}>Sign out</Button>
      </div>
    </form>
  </AccessFrame>;
}

export function AccountAction() {
  const { ready, error, load } = useIdentity();
  const [action, setAction] = useState<{ mode: string; code: string } | null>(null);
  const [done, setDone] = useState(false);
  const [captured, setCaptured] = useState(false);
  const status = useSubmission();

  useEffect(() => {
    function readActionLink() {
      const values = new URLSearchParams(window.location.hash.slice(1));
      const mode = values.get("mode");
      const code = values.get("oobCode");
      if (mode && code && ["verifyEmail", "resetPassword"].includes(mode)) {
        window.history.replaceState(null, "", "/account-action");
        setAction({ mode, code });
        setDone(false);
      }
      setCaptured(true);
    }
    void Promise.resolve().then(readActionLink);
    window.addEventListener("hashchange", readActionLink);
    return () => window.removeEventListener("hashchange", readActionLink);
  }, []);

  const isReset = action?.mode === "resetPassword";
  const back = <Button asChild variant="ghost" className="max-md:min-h-11"><Link href="/">Back to Open Balance</Link></Button>;
  if (done) return <AccessFrame title={isReset ? "Password changed" : "Email verified"} description={isReset ? "Sign in with your new password." : "Return to your workspace to finish signing in."}>{back}</AccessFrame>;
  if (!captured || !ready || !action) return <AccessFrame title="Account action" description={!captured ? "Opening your secure link." : action ? "Connecting to managed identity." : "Open the latest link from your email."}>
    <ErrorMessage>{error}</ErrorMessage>
    {error && <Button className="max-md:min-h-11" variant="outline" onClick={load}>Try again</Button>}{back}
  </AccessFrame>;

  return <AccessFrame title={isReset ? "Choose a new password" : "Verify your email"} description={isReset ? "Use at least 12 characters." : "Confirm your address to continue to Open Balance."}>
    <form className="space-y-4" onSubmit={event => {
      const values = new FormData(event.currentTarget);
      status.submit(event, async () => {
        try {
          if (isReset) {
            const password = String(values.get("password"));
            await verifyPasswordResetCode(ready.auth, action.code);
            await confirmPasswordReset(ready.auth, action.code, password);
          } else {
            await applyActionCode(ready.auth, action.code);
            await ready.auth.authStateReady();
            const account = ready.auth.currentUser;
            if (account) {
              await account.reload();
              await account.getIdToken(true);
            }
          }
          setDone(true);
        } catch {
          throw new Error("This link is unavailable or expired. Request a new email from Open Balance.");
        }
      });
    }}>
      <ErrorMessage>{status.error}</ErrorMessage>
      {isReset && <Labeled label="New password" required>{id => <Input id={id} name="password" type="password" autoComplete="new-password" minLength={12} maxLength={256} required className="max-md:min-h-11" />}</Labeled>}
      <div className="entry-actions"><SubmitButton pending={status.pending}>{isReset ? "Reset password" : "Verify email address"}</SubmitButton>{back}</div>
    </form>
  </AccessFrame>;
}
