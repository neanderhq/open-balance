"use client";

import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Button } from "@/components/ui/button";
import { CircleAlert, ReceiptText } from "lucide-react";

export function ErrorMessage({ children, focusOnError = false }: { children?: string; focusOnError?: boolean }) {
  const alert = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (children && focusOnError && alert.current) {
      alert.current.focus({ preventScroll: true });
      alert.current.scrollIntoView({ block: "center" });
    }
  }, [children, focusOnError]);
  if (!children) return null;
  return <Alert ref={alert} role="alert" variant="destructive" tabIndex={focusOnError ? -1 : undefined}>
    <CircleAlert aria-hidden="true" /><AlertDescription>{children}</AlertDescription>
  </Alert>;
}

export function StatusMessage({ children }: { children?: string }) {
  return children ? <p className="rounded-md border bg-muted p-3 text-sm" role="status">{children}</p> : null;
}

export function Labeled({ label, hint, required, children }: {
  label: string; hint?: string; required?: boolean; children: (id: string, details: string | undefined) => ReactNode;
}) {
  const id = useId();
  const details = hint ? id + "-details" : undefined;
  return <Field className="min-w-0">
    <FieldLabel htmlFor={id}>{label}{required && <span aria-hidden="true">*</span>}</FieldLabel>
    {children(id, details)}
    {hint && <FieldDescription id={details} className="[overflow-wrap:anywhere]">{hint}</FieldDescription>}
  </Field>;
}

export function SubmitButton({ pending, children, pendingLabel = "Saving…" }: {
  pending: boolean; children: ReactNode; pendingLabel?: string;
}) {
  return <Button type="submit" disabled={pending} className="max-md:min-h-11">{pending ? pendingLabel : children}</Button>;
}

export function AccessFrame({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  return <main className="entry-layout">
    <div className="entry-identity">
      <span className="entry-mark"><ReceiptText aria-hidden="true" size={21} /></span>
      <span>Open Balance</span>
    </div>
    <section className="entry-content" aria-labelledby="entry-title">
      <div className="space-y-2">
        <h1 id="entry-title">{title}</h1>
        <p className="text-sm text-muted-foreground">{description}</p>
      </div>
      {children}
    </section>
    <div className="entry-footer">Invoicing and collections</div>
  </main>;
}

export function useSubmission() {
  const working = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  async function run(work: () => Promise<void>) {
    if (working.current) return;
    setError("");
    setNotice("");
    working.current = true;
    setPending(true);
    try {
      await work();
    } catch (error) {
      setError(error instanceof Error ? error.message : "The action could not complete.");
    } finally {
      working.current = false;
      setPending(false);
    }
  }
  function submit(event: FormEvent, work: () => Promise<void>) {
    event.preventDefault();
    void run(work);
  }
  return { pending, error, notice, setNotice, submit, run };
}
