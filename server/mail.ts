import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import { requireRecipient, secret } from "./config";
import { one } from "./db";
import { HttpError } from "./http";

export type Mail = { recipient: string; replyTo?: string; subject: string; text: string; html: string };
export type MailKind = "verify" | "reset" | "invite" | "invoice" | "reminder";
export type Outbound = {
  id: string; workspace_id: string | null; invoice_id: string | null; invite_id: string | null;
  offset_days: number | null; kind: MailKind; payload: string; state: string; attempts: number;
  expires_at: Date | null;
};

const escape = (value: string) => value.replace(/[&<>"']/g, char => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]!
));

type Content = {
  recipient: string;
  replyTo?: string;
  subject: string;
  preview: string;
  heading: string;
  paragraphs: string[];
  facts?: [string, string][];
  action?: { label: string; url: string };
  footer: string;
};

export function composeMail(content: Content): Mail {
  const { recipient, replyTo, subject, preview, heading, paragraphs, facts, action, footer } = content;
  const text = [
    "Neander Invoicing & Collections", heading, ...paragraphs,
    ...(facts ? [facts.map(([name, value]) => name + ": " + value).join("\n")] : []),
    ...(action ? [action.label + ": " + action.url] : []), footer,
  ].join("\n\n");
  const detail = facts?.map(([name, value]) => '<p style="margin:0 0 8px;color:#273249;"><strong>' +
    escape(name) + ":</strong> " + escape(value) + "</p>").join("");
  const button = action
    ? '<p style="margin:24px 0 12px;"><a href="' + escape(action.url) + '" style="display:inline-block;box-sizing:border-box;max-width:100%;min-height:44px;padding:12px 18px;border-radius:7px;color:#fff;background:#233a5e;font-weight:bold;text-decoration:none;">' + escape(action.label) + "</a></p>"
    : "";
  const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' +
    escape(subject) + '</title><style>a:focus-visible{outline:3px solid #a04b14;outline-offset:4px}</style></head>' +
    '<body style="margin:0;background:#eff2f6;color:#182236;font-family:Arial,sans-serif;line-height:1.55;">' +
    '<div aria-hidden="true" style="display:none;max-height:0;overflow:hidden;">' + escape(preview) + '</div>' +
    '<div style="box-sizing:border-box;max-width:600px;margin:auto;padding:20px 14px;overflow-wrap:anywhere;">' +
    '<div style="background:#fff;border:1px solid #c7cfdb;border-radius:12px;padding:22px;">' +
    '<p style="font-size:15px;margin:0 0 22px;color:#233a5e;font-weight:bold;">Neander Invoicing & Collections</p>' +
    '<h1 style="font-size:25px;line-height:1.2;margin:0 0 14px;">' + escape(heading) + '</h1>' +
    paragraphs.map(value => '<p style="margin:0 0 14px;">' + escape(value) + "</p>").join("") +
    (detail ? '<div style="background:#eff2f6;padding:14px 14px 6px;border-radius:7px;margin:20px 0;">' + detail + "</div>" : "") +
    button + '<p style="margin:22px 0 0;padding-top:15px;border-top:1px solid #c7cfdb;font-size:13px;color:#39475c;">' +
    escape(footer) + "</p></div></div></body></html>";
  return { recipient, replyTo, subject, html, text };
}

function encrypt(payload: Mail) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", secret("outbox"), iv);
  return Buffer.concat([iv, cipher.update(JSON.stringify(payload), "utf8"), cipher.final(), cipher.getAuthTag()]).toString("base64url");
}

export function readPayload(encoded: string): Mail {
  const bytes = Buffer.from(encoded, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", secret("outbox"), bytes.subarray(0, 12));
  decipher.setAuthTag(bytes.subarray(-16));
  return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString("utf8")) as Mail;
}

export async function reserveMailAdmission(client: PoolClient, workspaceId: string, initiatorUid: string) {
  const row = await one<{ allowed: boolean }>(client, "select reserve_mail_budget('admission',$1,$2) as allowed",
    [workspaceId, initiatorUid]);
  return row?.allowed === true;
}

export function mailLimitReached() {
  return new HttpError(429, "The workspace or account email limit has been reached. Try again later.");
}

export async function enqueue(client: PoolClient, data: {
  key: string; mail: Mail; invoiceId?: string; inviteId?: string;
  offset?: number; expires?: Date;
} & ({ kind: "verify" | "reset"; workspaceId?: never; initiatorUid?: never } |
  { kind: "invite" | "invoice" | "reminder"; workspaceId: string; initiatorUid: string })) {
  requireRecipient(data.mail.recipient);
  const row = await one<{ id: string }>(client, "insert into outbox(delivery_key,kind,payload,workspace_id,invoice_id,offset_days,invite_id,expires_at,initiator_uid) " +
    "values ($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict (delivery_key) do nothing returning id",
    [data.key, data.kind, encrypt(data.mail), data.workspaceId ?? null, data.invoiceId ?? null, data.offset ?? null,
      data.inviteId ?? null, data.expires ?? null, data.initiatorUid ?? null]);
  if (row && (data.kind === "invite" || data.kind === "invoice" || data.kind === "reminder") &&
      !(await reserveMailAdmission(client, data.workspaceId, data.initiatorUid))) {
    if (data.kind !== "reminder") throw mailLimitReached();
    await client.query("delete from outbox where id=$1", [row.id]);
    return undefined;
  }
  return row?.id;
}

let ses: SESv2Client | undefined;
export async function submitMail(mail: Mail, attachment?: { name: string; bytes: Buffer }) {
  requireRecipient(mail.recipient);
  const from = process.env.NEANDER_EMAIL_FROM;
  const configuration = process.env.AWS_SES_CONFIGURATION_SET;
  if (!from || !configuration) throw new Error("Managed email is unavailable");
  ses ??= new SESv2Client({ maxAttempts: 1 });
  const result = await ses.send(new SendEmailCommand({
    FromEmailAddress: from,
    Destination: { ToAddresses: [mail.recipient] },
    ...(mail.replyTo ? { ReplyToAddresses: [mail.replyTo] } : {}),
    ConfigurationSetName: configuration,
    Content: { Simple: {
      Subject: { Data: mail.subject, Charset: "UTF-8" },
      Body: { Html: { Data: mail.html, Charset: "UTF-8" }, Text: { Data: mail.text, Charset: "UTF-8" } },
      ...(attachment ? { Attachments: [{
        RawContent: attachment.bytes,
        FileName: attachment.name,
        ContentType: "application/pdf",
        ContentDisposition: "ATTACHMENT",
        ContentTransferEncoding: "BASE64",
      }] } : {}),
    } },
  }), { abortSignal: AbortSignal.timeout(5500) });
  if (!result.MessageId) throw new Error("Missing SES acknowledgement");
  return result.MessageId;
}
