CREATE TABLE workspaces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_by text NOT NULL UNIQUE,
  name text NOT NULL,
  billing_email text NOT NULL,
  next_invoice integer NOT NULL DEFAULT 1 CHECK (next_invoice > 0),
  reminder_days integer[] NOT NULL DEFAULT '{}',
  reminders_enabled boolean NOT NULL DEFAULT false,
  demo_loaded boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE members (
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  uid text NOT NULL,
  email text NOT NULL,
  role text NOT NULL CHECK (role IN ('owner', 'finance')),
  active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (workspace_id, uid),
  UNIQUE (workspace_id, email)
);
--> statement-breakpoint
CREATE INDEX member_lookup ON members(uid) WHERE active;
--> statement-breakpoint
CREATE TABLE invites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  email text NOT NULL,
  token_hash bytea NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX invite_lookup ON invites(workspace_id, email);
--> statement-breakpoint
CREATE TABLE customers (
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL,
  billing_email text NOT NULL,
  billing_address text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id)
);
--> statement-breakpoint
CREATE TABLE invoices (
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  creation_key uuid NOT NULL,
  creation_hash text NOT NULL,
  customer_id uuid NOT NULL,
  number integer CHECK (number > 0),
  issue_date date NOT NULL,
  due_date date NOT NULL CHECK (due_date >= issue_date),
  currency char(3) NOT NULL,
  total_minor bigint NOT NULL CHECK (total_minor > 0),
  lines jsonb NOT NULL,
  notes text NOT NULL DEFAULT '',
  version integer NOT NULL DEFAULT 1,
  finalized_at timestamptz,
  sent_at timestamptz,
  snapshot jsonb,
  demo boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, number),
  UNIQUE (workspace_id, creation_key),
  FOREIGN KEY (workspace_id, customer_id) REFERENCES customers(workspace_id, id),
  CHECK ((number IS NULL AND finalized_at IS NULL AND snapshot IS NULL) OR
         (number IS NOT NULL AND finalized_at IS NOT NULL AND snapshot IS NOT NULL)),
  CHECK (sent_at IS NULL OR finalized_at IS NOT NULL)
);
--> statement-breakpoint
CREATE INDEX invoices_due ON invoices(due_date) WHERE sent_at IS NOT NULL AND NOT demo;
--> statement-breakpoint
CREATE TABLE payments (
  workspace_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  paid_on date NOT NULL,
  method text NOT NULL,
  reference text NOT NULL,
  uid text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, invoice_id),
  FOREIGN KEY (workspace_id, invoice_id) REFERENCES invoices(workspace_id, id)
);
--> statement-breakpoint
CREATE TABLE activity (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  invoice_id uuid,
  kind text NOT NULL,
  actor text,
  detail text,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, invoice_id) REFERENCES invoices(workspace_id, id)
);
--> statement-breakpoint
CREATE INDEX activity_invoice ON activity(workspace_id, invoice_id, id DESC);
--> statement-breakpoint
CREATE TABLE outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  delivery_key text NOT NULL UNIQUE,
  kind text NOT NULL CHECK (kind IN ('verify', 'reset', 'invite', 'invoice', 'reminder')),
  workspace_id uuid REFERENCES workspaces(id),
  invoice_id uuid,
  offset_days integer,
  invite_id uuid REFERENCES invites(id),
  payload text NOT NULL,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','processing','submitting','accepted','rejected','unknown','cancelled')),
  attempts integer NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  claimed_at timestamptz,
  accepted_at timestamptz,
  provider_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, invoice_id) REFERENCES invoices(workspace_id, id),
  CHECK (invoice_id IS NULL OR workspace_id IS NOT NULL),
  CHECK ((kind = 'reminder') = (offset_days IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX outbox_ready ON outbox(available_at, created_at) WHERE state = 'queued';
--> statement-breakpoint
CREATE INDEX outbox_invoice ON outbox(workspace_id, invoice_id, kind);
--> statement-breakpoint
CREATE TABLE auth_rates (
  rate_key text PRIMARY KEY,
  requested_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE demo_catalog (
  version text PRIMARY KEY,
  data jsonb NOT NULL
);
