import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { setTimeout as pause } from 'node:timers/promises';

const origin = new URL(process.env.NEANDER_CERTIFICATION_ORIGIN);
const inbox = { address: process.env.NEANDER_CERTIFICATION_INBOX, token: process.env.NEANDER_CERTIFICATION_MAIL_TOKEN };
assert.equal(origin.protocol, 'https:');
assert.equal(origin.href, origin.origin + '/');
assert.ok(inbox.address && inbox.token, 'Require the disposable staging inbox');

async function app(path, { method = 'GET', body, status = 200, headers = {} } = {}) {
  const json = body !== undefined && typeof body !== 'string' && !(body instanceof FormData);
  const response = await fetch(new URL(path, origin), {
    method, redirect: 'error', signal: AbortSignal.timeout(25_000),
    headers: { Origin: origin.origin, ...(json ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: json ? JSON.stringify(body) : body,
  });
  assert.equal(response.status, status, `${method} ${path}`);
  return response;
}

async function mail(path, token, { method = 'GET', body, status = 200 } = {}) {
  const response = await fetch(new URL(path, 'https://api.mail.tm'), {
    method, redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  assert.equal(response.status, status, 'Read or manage the staging mailbox');
  return status === 204 ? null : response.json();
}

async function waitForMail(box, subject, matches, timeout = 180_000) {
  const inspected = new Set();
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    for (const row of (await mail('/messages', box.token))['hydra:member']) {
      if (inspected.has(row.id) || !subject.test(row.subject)) continue;
      const message = await mail('/messages/' + encodeURIComponent(row.id), box.token);
      if (message.to.some(to => to.address === box.address) && matches(message.text ?? '')) return message;
      inspected.add(row.id);
    }
    await pause(3_000);
  }
  throw new Error('No matching message arrived from this deployment');
}

function findLink(text, path, predicate) {
  return (text.match(/https:\/\/[^\s<>]+/g) ?? []).map(raw => new URL(raw)).find(link =>
    link.origin === origin.origin && link.pathname === path && predicate(link));
}

function passed(reference) {
  return { status: 'passed', reference };
}

const ready = await app('/ready');
assert.equal(await ready.text(), '');
assert.equal(ready.headers.has('set-cookie'), false);
assert.deepEqual(await (await app('/api/ready')).json(), { status: 'ready' });

async function identity(config, operation, body) {
  assert.ok(config?.apiKey && config.tenantId, 'Require this app’s managed identity configuration');
  const url = new URL('https://identitytoolkit.googleapis.com/v1/accounts:' + operation);
  url.searchParams.set('key', config.apiKey);
  const response = await fetch(url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, tenantId: config.tenantId }),
  });
  assert.equal(response.status, 200, 'Identity Platform ' + operation);
  return response.json();
}

function bearer(token) {
  assert.ok(token, 'Managed sign-in returned an identity token');
  return { Authorization: 'Bearer ' + token };
}

const api = '/api/app';
const post = (path, body, token) => app(api + path, { method: 'POST', body, headers: bearer(token) });
await app(api + '/workspaces', { status: 401 });
const { config } = await (await app(api + '/config')).json();
const credentials = { email: inbox.address, password: 'Open-Balance-cert-' + randomUUID(), returnSecureToken: true };
const account = await identity(config, 'signUp', credentials);
await post('/verify', {}, account.idToken);

async function accountActionCode(subject, mode) {
  const matchingLink = text => findLink(text, '/account-action',
    url => new URLSearchParams(url.hash.slice(1)).get('mode') === mode);
  const message = await waitForMail(inbox, subject, matchingLink);
  const code = new URLSearchParams(matchingLink(message.text).hash.slice(1)).get('oobCode');
  assert.ok(code, 'Open Balance sent a code for ' + mode);
  return code;
}

const verificationCode = await accountActionCode(/^Verify your Neander Invoicing & Collections email$/, 'verifyEmail');
await identity(config, 'update', { oobCode: verificationCode });
const reset = await app(api + '/reset', { method: 'POST', body: { email: inbox.address } });
assert.deepEqual(await reset.json(), { requested: true });
const resetCode = await accountActionCode(/^Reset your Neander Invoicing & Collections password$/, 'resetPassword');
const newPassword = 'Open-Balance-cert-' + randomUUID();
await identity(config, 'resetPassword', { oobCode: resetCode, newPassword });
const { idToken } = await identity(config, 'signInWithPassword', { ...credentials, password: newPassword });
const headers = bearer(idToken);
const run = randomUUID();
const name = 'Fictional Open Balance team ' + run;
const { id } = await (await post('/workspaces', { name, billingEmail: inbox.address }, idToken)).json();
const { workspaces } = await (await app(api + '/workspaces', { headers })).json();
assert.ok(workspaces.some(workspace => workspace.id === id && workspace.role === 'owner' && workspace.name === name));

const base = '/workspaces/' + id;
const { id: customer } = await (await post(base + '/customers', {
  name: 'Fictional customer ' + run, billingEmail: inbox.address, billingAddress: '1 Example Way',
}, idToken)).json();
const date = days => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
const { id: invoice } = await (await post(base + '/invoices', {
  key: run, customerId: customer, issueDate: date(-3), dueDate: date(-2), currency: 'USD',
  lines: [{ description: 'Fictional service', unitPrice: '10.00', quantity: 1 }], notes: 'Disposable staging certification',
}, idToken)).json();
const path = base + '/invoices/' + invoice;
const issued = await (await post(path + '/issue', { version: 1, recipient: inbox.address }, idToken)).json();
assert.ok(Number.isInteger(issued.invoice.number) && issued.invoice.number > 0, 'The invoice has a number');
const reference = 'INV-' + String(issued.invoice.number).padStart(5, '0');
await app(api + path + '/pdf', { status: 401 });
const pdf = await app(api + path + '/pdf', { headers });
assert.match(pdf.headers.get('content-type'), /^application\/pdf\b/);
assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');

const policy = enabled => app(api + base + '/policy', { method: 'PATCH', body: { enabled, days: [1] }, headers });
await policy(true);
let reminder;
try {
  reminder = await waitForMail(inbox, /^Overdue invoice /, text => text.includes(reference) &&
    text.includes(name), 360_000);
  const saved = await (await app(api + path, { headers })).json();
  assert.equal(saved.invoice.id, invoice);
  assert.equal(saved.invoice.number, issued.invoice.number);
  assert.ok(saved.reminders.some(entry => entry.state === 'accepted' && entry.offset_days === 1),
    'The app recorded the unattended reminder as accepted');
} finally {
  await policy(false);
}
await writeFile(process.argv[2], JSON.stringify({
  auth: passed('verified-owner-password-reset:' + id),
  database: passed('issued-invoice:' + invoice),
  storage: passed('private-pdf:' + invoice),
  email: passed('scheduled-inbox:' + reminder.id),
  scheduling: passed('overdue-reminder:' + reminder.id),
  functions: passed('invoice-tick:' + invoice),
}));
