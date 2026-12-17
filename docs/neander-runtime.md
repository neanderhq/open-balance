# Open Balance on Neander

Open Balance uses Neander’s Compose v2 recipe for both the managed preview and normal Publish. The `web` service receives Neon PostgreSQL, Identity Platform, a private GCS bucket, SES and EventBridge Scheduler bindings. It also receives the application origin, a generated runtime secret and the provisioned ARN of `reminder-tick`. The platform applies the checked-in Drizzle journal with its `nextjs-drizzle` migration profile.

Normal Staging Publish checks `/api/ready` as a declared capability probe and checks `/` as the UI root probe. The readiness endpoint returns HTTP 200 once the app can read the required database schema and its current migration is recorded. It uses a bounded read-only query and returns 503 while the database or schema is unavailable. The separate `/api/health` endpoint reports process liveness.

In a qualification environment, set `OPEN_BALANCE_TEST_RECIPIENTS` to the comma-separated list of exact designated test addresses before sending. Set `OPEN_BALANCE_DEMO=1` to enable fictional sample data. Configure those app settings in the preview environment or in the published deployment’s environment settings. Leave them unset for an ordinary clean installation.

To give approved members access to reserved password reset capacity, set `OPEN_BALANCE_RECOVERY_RECIPIENTS` to their exact verified email addresses, separated by commas. Members still need an active membership in a workspace at least seven days old and a recent verified sign-in on the same browser. Removing an address also disables its existing browser proofs for the reserve. All members can request password resets through the public allocation.

The Compose recipe opts in to the optional server-only `NEANDER_AUTH_ACCOUNT_LINK_URL` from Identity Platform. Managed auth supplies it in preview and Publish when the binding is ready. Firebase sign-in uses the existing required auth bindings. Verification and reset requests return a generic unavailable response while the account-link binding is missing. Open Balance uses its preview or published Google workload identity to request codes, places them in its environment's account-action URLs, and sends the existing branded HTML and text through managed SES. User identity and code redemption stay with Identity Platform. Managed auth owns the binding and tenant settings. Verify real code redemption and email receipt separately in each managed environment.

## Scheduled email delivery

The application owns the reminder policy and pending deliveries in PostgreSQL. On managed HTTPS deployments, the `/ready` startup probe waits for the migration and registration of the delivery schedule. The schedule processes retries and quota-deferred mail even when overdue reminders are disabled. EventBridge Scheduler invokes the provisioned function, which submits an authenticated POST to the application’s `/api/jobs/tick` endpoint. The function accepts a callback token in the schedule’s target input. The callback token and encryption key derive independently from the generated runtime secret. Keep that secret stable for a deployment with existing queued messages.

Validate unattended execution after a normal Publish at the bound HTTPS origin. Desktop previews bind to localhost. Cloud preview URLs require a separate viewer grant. Use controlled recipients in both environments and record preview checks separately from scheduled execution after Publish.

## Template verification

Use the shared Neander template verifier from backend commit `ecbc9a66e92f53e465482161ff3635ad2ced45b2` with the repository’s pinned Node and pnpm and a disposable PostgreSQL database.

```sh
neander-template check "$APP" --json
NEANDER_TEMPLATE_TEST_DATABASE_URL="$DISPOSABLE_PG_URL" neander-template verify "$APP" --json
```

The runtime uses the starter’s pinned Node 24.22.3 on Alpine with available security updates and no npm executable. The process remains unprivileged and the original secret bundle entrypoint remains in use.

The verifier builds the declared container, applies the same migration helper as Publish, runs the fictional seed, then starts the built image and exercises it with controlled provider fixtures. The app restart uses the same database and environment bundle. Real provider delivery and hosted scheduling require separate acceptance. For a local development database, use `pnpm migrate` with `DATABASE_URL` configured.
