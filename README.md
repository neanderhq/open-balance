# Neander Invoicing & Collections

Neander Invoicing & Collections is a finance workspace for digital companies that invoice business customers and reconcile payments in an existing accounting system. Finance can prepare itemized drafts, issue numbered PDF invoices by email, see what is overdue, follow up automatically, record full payments received elsewhere and reconcile invoices and payments with CSV exports.

The self-service Owner creates the workspace and invites Finance to a verified mailbox. Owners manage billing identity, membership and reminder policy. Finance manages customers and invoices, records payments and exports data. Customers receive email and PDF attachments. The app does not receive or move funds.

## Develop on a disposable environment

Use Node 24.22.3 and pnpm 11.18.0. Run `pnpm install --frozen-lockfile`, `pnpm verify` and `pnpm audit --audit-level high`.

The Neander preview and Publish recipe is [documented here](docs/neander-runtime.md). It uses the declared managed PostgreSQL, auth, email, private storage and scheduling bindings. Run `pnpm migrate` and `pnpm seed` against a disposable local PostgreSQL database for product tests. Install Firebase CLI 15.19.0 and Playwright Chromium, build with `pnpm build`, then run `pnpm test:product`. That exercise uses a real built app with isolated local PostgreSQL, the Firebase Auth Emulator and controlled native-protocol endpoints for SES, Google Cloud Storage and Scheduler. Hosted acceptance exercises real managed service bindings separately.

For qualification, set the deployment’s exact designated test recipient addresses before opening the app. Enable the optional fictional data loader only in a demonstration environment. An empty real workspace starts without sample records and with overdue reminders disabled.

`pnpm test:template` prepares Firebase CLI 15.19.0 in a temporary directory and installs Playwright Chromium before running the existing built-image smoke test. It needs `NEANDER_TEMPLATE_IMAGE`, `NEANDER_TEMPLATE_TEST_DATABASE_URL` and the disposable `OPEN_BALANCE_RUNTIME_SECRET`; no global Firebase installation is required for this command.

After the frozen install and `pnpm exec playwright install chromium`, run `pnpm gallery` to rebuild the app and regenerate the four ordered 1440 × 900 PNGs in `.neander/screenshots/`. The browser uses isolated fictional responses for identity and invoice data. Include captures from the reviewed source in the same application PR.

## Operating behavior

- Drafts stay editable until issue. Issuing freezes the numbered invoice, seller, billing recipient and item amounts. A retry of the same operation keeps its number and PDF.
- Send acceptance means the email provider accepted the submission. The activity view distinguishes queued work, confirmed failure and unknown outcomes. Retry is available after a definitive rejection. A lost acknowledgement is held for review.
- Invitations, invoices, reminders and manual retries share rolling 24-hour limits of 20 per workspace and 30 per initiating account. Each provider attempt, including automatic retries, also counts against the dispatch limits. Workspace dispatch has a 60-per-minute application budget, with a separate 30-per-minute budget for verification and recovery.
- Reminder settings use whole UTC days overdue. Each issued and unpaid invoice can receive one message per configured offset. The application skips an accumulation of older missed offsets. A recorded full payment stops queued and future reminders.
- The downloadable PDF is private to current workspace members. The emailed PDF is an attachment sent to the recorded billing contact. Customers do not need accounts.
- Invoice and payment CSVs use the same reference and exact currency amounts. Payment records document external settlement and do not initiate it.

This private repository keeps corrections on feature branches with required CI and protected main.
