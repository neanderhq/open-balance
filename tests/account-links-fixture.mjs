import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as httpServer } from "node:http";
import { createServer as httpsServer } from "node:https";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

const run = promisify(execFile);
const provider = "//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/preview/providers/fixture";
const account = "preview-fixture@project-fixture.iam.gserviceaccount.com";
const iamPath = "/v1/projects/-/serviceAccounts/" + account + ":generateIdToken";
const metadataPath = "/computeMetadata/v1/instance/service-accounts/default/identity";
const actionPath = "/cloud/auth/account-link";
const moduleUrl = new URL("../server/account-links.ts", import.meta.url).href;
const invoke =
  "import { managedAccountCode } from " + JSON.stringify(moduleUrl) + "; " +
  "async function attempt(purpose, email) { " +
  "const started = performance.now(); " +
  "try { const value = await managedAccountCode(purpose,email); " +
  "return {value,elapsed:performance.now()-started}; } " +
  "catch(error) { return {error:error.message,elapsed:performance.now()-started}; } }";

function send(response, status, data) {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(data));
}

async function body(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

export async function accountLinkFixture(context) {
  const directory = await mkdtemp(join(tmpdir(), "open-balance-google-workload-"));
  const cert = join(directory, "ca.pem");
  const key = join(directory, "key.pem");
  const adc = join(directory, "adc.json");
  const helper = join(directory, "assertion.cjs");
  const servers = [];
  const sockets = new Set();
  const events = [];
  const errors = [];
  let endpoint;
  let fault = "";
  let resumeCredential;
  let outcome = { status: "issued", code: "fixture-account-code" };
  let responseStatus = 200;

  const remember = socket => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
  };
  function server(factory, handler) {
    const instance = factory(async (request, response) => {
      try {
        await handler(request, response);
      } catch (error) {
        errors.push(error.message);
        send(response, 500, { error: "protocol assertion failed" });
      }
    });
    instance.on("connection", remember);
    servers.push(instance);
    return instance;
  }
  context.after(async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.all(servers.map(instance => new Promise(resolve => instance.close(resolve))));
    await rm(directory, { recursive: true, force: true });
  });

  await run("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-keyout", key, "-out", cert, "-subj", "/CN=Open Balance protocol fixture",
    "-addext", "subjectAltName=DNS:sts.googleapis.com,DNS:iamcredentials.googleapis.com,IP:127.0.0.1",
  ]);
  await writeFile(helper, "process.stdout.write(JSON.stringify({ " +
    "version:1, success:true, token_type:'urn:ietf:params:oauth:token-type:id_token', " +
    "id_token:'fixture.neander.assertion', expiration_time:Math.floor(Date.now()/1000)+180 }));\n");
  await writeFile(adc, JSON.stringify({
    type: "external_account",
    audience: provider,
    subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
    token_url: "https://sts.googleapis.com/v1/token",
    service_account_impersonation_url: "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/" + account + ":generateAccessToken",
    service_account_impersonation: { token_lifetime_seconds: 600 },
    credential_source: { executable: { command: JSON.stringify(process.execPath) + " " + JSON.stringify(helper), timeout_millis: 5000 } },
  }));

  const expiration = Math.floor(Date.now() / 1000) + 3600;
  const token = () => "fixture." + Buffer.from(JSON.stringify({
    aud: endpoint, exp: expiration, sub: "1234567890",
  })).toString("base64url") + ".signature";

  const [keyPem, certPem] = await Promise.all([readFile(key), readFile(cert)]);
  const tls = server(handler => httpsServer({ key: keyPem, cert: certPem }, handler), async (request, response) => {
    if (request.headers.host === "sts.googleapis.com" && request.url === "/v1/token") {
      const exchange = new URLSearchParams(await body(request));
      events.push("sts");
      assert.equal(request.method, "POST");
      assert.equal(exchange.get("audience"), provider);
      assert.equal(exchange.get("subject_token"), "fixture.neander.assertion");
      assert.equal(exchange.get("requested_token_type"), "urn:ietf:params:oauth:token-type:access_token");
      function reply() {
        return send(response, 200, { access_token: "fixture-federated", token_type: "Bearer", expires_in: 600 });
      }
      if (fault === "sts-stall") {
        resumeCredential = reply;
        return;
      }
      return reply();
    }
    if (request.headers.host === "iamcredentials.googleapis.com" && request.url === iamPath) {
      const requested = JSON.parse(await body(request));
      events.push("iam");
      assert.equal(request.method, "POST");
      assert.equal(request.headers.authorization, "Bearer fixture-federated");
      assert.equal(requested.audience, endpoint);
      assert.equal(requested.includeEmail, true);
      assert.deepEqual(requested.delegates, []);
      if (fault === "iam-denied") return send(response, 403, { error: { message: "private provider denial" } });
      if (fault === "iam-reset") return request.socket.destroy();
      if (fault === "iam-stall") return;
      return send(response, 200, { token: token() });
    }
    if (request.url === actionPath) {
      const data = JSON.parse(await body(request));
      events.push({ action: data });
      assert.equal(request.method, "POST");
      assert.equal(request.headers.authorization, "Bearer " + token());
      assert.deepEqual(Object.keys(data).sort(), ["email", "purpose"]);
      if (fault === "account-redirect") {
        response.writeHead(307, { location: "/unexpected-replay" });
        return response.end();
      }
      return send(response, responseStatus, outcome);
    }
    events.push("unexpected:" + request.url);
    return send(response, 404, { error: "unexpected operation" });
  });
  const tlsPort = await listen(tls);
  endpoint = "https://127.0.0.1:" + tlsPort + actionPath;

  const proxy = httpServer();
  servers.push(proxy);
  proxy.on("connection", remember);
  proxy.on("connect", (request, client, head) => {
    if (!["sts.googleapis.com:443", "iamcredentials.googleapis.com:443"].includes(request.url)) {
      events.push("unexpected connect");
      return client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    }
    const upstream = connect(tlsPort, "127.0.0.1");
    remember(upstream);
    client.once("close", () => upstream.destroy());
    upstream.once("close", () => client.destroy());
    upstream.once("connect", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
  });
  const proxyPort = await listen(proxy);

  const metadata = server(httpServer, async (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    assert.equal(url.pathname, metadataPath);
    assert.equal(request.headers["metadata-flavor"], "Google");
    assert.equal(url.searchParams.get("audience"), endpoint);
    assert.equal(url.searchParams.get("format"), "full");
    events.push("metadata");
    function reply() {
      response.writeHead(fault === "metadata-denied" ? 403 : 200, { "metadata-flavor": "Google" });
      response.end(fault === "metadata-denied" ? "private metadata failure" : token());
    }
    if (fault === "metadata-stall") {
      resumeCredential = reply;
      return;
    }
    reply();
  });
  const metadataPort = await listen(metadata);

  function environment(mode) {
    const env = { ...process.env };
    for (const name of ["K_SERVICE", "CLOUD_RUN_JOB", "CLOUD_RUN_WORKER_POOL", "FUNCTION_NAME",
      "GCE_METADATA_IP", "http_proxy", "https_proxy", "no_proxy", "NODE_USE_ENV_PROXY"]) {
      delete env[name];
    }
    return {
      ...env,
      ...(mode === "published" ? { K_SERVICE: "open-balance-protocol-test" } : {}),
      GOOGLE_APPLICATION_CREDENTIALS: adc,
      GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES: "1",
      GCE_METADATA_HOST: "127.0.0.1:" + metadataPort,
      METADATA_SERVER_DETECTION: "assume-present",
      NEANDER_AUTH_ACCOUNT_LINK_URL: endpoint,
      NODE_EXTRA_CA_CERTS: cert,
      HTTPS_PROXY: "http://127.0.0.1:" + proxyPort,
      HTTP_PROXY: "http://127.0.0.1:" + proxyPort,
      NO_PROXY: "127.0.0.1",
    };
  }
  async function request(mode, purpose = "verify", email = "owner@example.test", count = 1) {
    const source = invoke +
      "const [purpose,email,count] = process.argv.slice(1); " +
      "const results = await Promise.all(Array.from({length:Number(count)},()=>attempt(purpose,email))); " +
      "if (results.length>1) results.push(await attempt(purpose,email)); " +
      "process.stdout.write(JSON.stringify(results.length===1?results[0]:results),()=>process.exit(0));";
    const result = await run(process.execPath, ["--input-type=module", "--eval", source, purpose, email, String(count)], {
      env: environment(mode), timeout: 18_000,
    });
    assert.deepEqual(errors, []);
    return JSON.parse(result.stdout);
  }
  function persistentClient(mode) {
    const source = invoke +
      "import { createInterface } from 'node:readline'; " +
      "for await(const line of createInterface({input:process.stdin})) {" +
      "const {purpose,email}=JSON.parse(line); console.log(JSON.stringify(await attempt(purpose,email))); }";
    const child = spawn(process.execPath, ["--input-type=module", "--eval", source], {
      env: environment(mode), stdio: ["pipe", "pipe", "pipe"],
    });
    child.stderr.resume();
    const lines = createInterface({ input: child.stdout });
    const output = lines[Symbol.asyncIterator]();
    context.after(async () => {
      lines.close();
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill("SIGTERM");
        await exited;
      }
    });
    return {
      async request(purpose, email) {
        child.stdin.write(JSON.stringify({ purpose, email }) + "\n");
        const line = await output.next();
        assert.equal(line.done, false, "The fixture app process exited before answering");
        assert.deepEqual(errors, []);
        return JSON.parse(line.value);
      },
    };
  }

  return {
    events, request, environment, persistentClient,
    fail: value => { fault = value; events.length = 0; },
    recover() {
      assert.equal(typeof resumeCredential, "function", "Expected a held native credential response");
      const reply = resumeCredential;
      resumeCredential = undefined;
      fault = "";
      reply();
    },
    respond: (value, status = 200) => { outcome = value; responseStatus = status; },
  };
}
