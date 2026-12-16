ALTER TABLE invoices ADD COLUMN issued_by text;
--> statement-breakpoint
ALTER TABLE invoices ADD COLUMN reminder_retry_at timestamptz;
--> statement-breakpoint
ALTER TABLE outbox ADD COLUMN initiator_uid text;
--> statement-breakpoint
-- Older deliveries only recorded the workspace; attribute them to its owner.
UPDATE outbox SET initiator_uid = workspaces.created_by
FROM workspaces WHERE outbox.workspace_id = workspaces.id;
--> statement-breakpoint
ALTER TABLE outbox ADD CONSTRAINT outbox_mail_scope CHECK (
  (kind IN ('verify', 'reset') AND workspace_id IS NULL AND initiator_uid IS NULL) OR
  (kind IN ('invite', 'invoice', 'reminder') AND workspace_id IS NOT NULL AND initiator_uid IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE mail_budgets (
  scope text PRIMARY KEY,
  used_at timestamptz[] NOT NULL
);
--> statement-breakpoint
CREATE FUNCTION reserve_mail_budget(phase text, workspace uuid, initiator text)
RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
  budget record;
  reserved text;
  observed_at timestamptz := statement_timestamp();
  recent timestamptz[];
BEGIN
  -- Lock counters in a consistent order. A denial rolls back every debit
  -- from this call, including the creation of any empty counter rows.
  FOR budget IN
    SELECT * FROM (
      VALUES
        (phase || ':workspace:' || workspace::text, 20, interval '24 hours'),
        (phase || ':actor:' || initiator, 30, interval '24 hours'),
        (CASE WHEN phase = 'dispatch' AND workspace IS NOT NULL THEN 'dispatch:workspace-mail' END, 60, interval '1 minute'),
        (CASE WHEN phase = 'dispatch' AND workspace IS NULL THEN 'dispatch:account-mail' END, 30, interval '1 minute')
    ) AS budgets(scope, capacity, window_length)
    WHERE scope IS NOT NULL ORDER BY scope
  LOOP
    INSERT INTO mail_budgets (scope, used_at) VALUES (budget.scope, '{}') ON CONFLICT DO NOTHING;
    SELECT used_at INTO recent FROM mail_budgets WHERE scope = budget.scope FOR UPDATE;
    recent := ARRAY(SELECT stamp FROM unnest(recent) AS stamp WHERE stamp > observed_at - budget.window_length);
    UPDATE mail_budgets SET used_at = array_append(recent, observed_at)
    WHERE scope = budget.scope AND cardinality(recent) < budget.capacity RETURNING scope INTO reserved;
    IF reserved IS NULL THEN
      RAISE SQLSTATE 'OB001';
    END IF;
  END LOOP;
  RETURN true;
EXCEPTION WHEN SQLSTATE 'OB001' THEN
  RETURN false;
END;
$$;
