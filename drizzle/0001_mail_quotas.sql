ALTER TABLE invoices ADD COLUMN issued_by text;
--> statement-breakpoint
ALTER TABLE outbox ADD COLUMN initiating_uid text;
--> statement-breakpoint
UPDATE outbox o SET initiating_uid = w.created_by
FROM workspaces w WHERE o.workspace_id = w.id AND o.kind IN ('invite', 'invoice', 'reminder');
--> statement-breakpoint
ALTER TABLE outbox ADD CONSTRAINT outbox_mail_scope CHECK (
  (kind IN ('verify', 'reset') AND workspace_id IS NULL AND initiating_uid IS NULL) OR
  (kind IN ('invite', 'invoice', 'reminder') AND workspace_id IS NOT NULL AND initiating_uid IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE mail_quotas (
  scope text PRIMARY KEY,
  used_at timestamptz[] NOT NULL
);
