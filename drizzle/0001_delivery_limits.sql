ALTER TABLE invoices ADD COLUMN issued_by text;
--> statement-breakpoint
ALTER TABLE outbox ADD COLUMN initiator_uid text;
--> statement-breakpoint
-- Older deliveries have no recorded account ID. Attribute them to the workspace owner.
UPDATE outbox SET initiator_uid = workspaces.created_by
FROM workspaces WHERE outbox.workspace_id = workspaces.id;
--> statement-breakpoint
ALTER TABLE outbox ADD CONSTRAINT outbox_delivery_scope CHECK (
  (kind IN ('verify', 'reset') AND workspace_id IS NULL AND initiator_uid IS NULL) OR
  (kind IN ('invite', 'invoice', 'reminder') AND workspace_id IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE delivery_limits (
  scope text PRIMARY KEY,
  submissions timestamptz[] NOT NULL
);
