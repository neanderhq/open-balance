import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { CRC32C } from "@google-cloud/storage";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import pg from "pg";
import { freePort } from "./test-server.mjs";

const password = "fictional-acceptance-1";
const ownerEmail = "owner@example.test";
const financeEmail = "finance@example.test";
const billingEmail = "billing@example.test";
const outsiderEmail = "outsider@example.test";
const quotaRecipients = [
  "quota-first", "quota-second", "quota-invite", "quota-account", "quota-retry", "quota-dispatch", "quota-invite-retry",
  "quota-account-deferred", "quota-workspace-recovered", "quota-account-ready-1", "quota-account-ready-2", "quota-account-ready-3",
].map(name => name + "@example.test");
const workspaceName = "Cobalt Stair Studio";
const customerName = "Écoute — 東京 — <Harbor & Finch> Analytics";
const longCustomer = "Málaga <Finance & Operations> — " + "SociétéInternationale".repeat(4);
const captures = process.env.OPEN_BALANCE_EVIDENCE_DIR;
const walkthrough = process.env.OPEN_BALANCE_WALKTHROUGH === "1";
const phone = process.env.OPEN_BALANCE_PHONE === "1";

const dates = offset => {
  const value = new Date();
  value.setUTCDate(value.getUTCDate() + offset);
  return value.toISOString().slice(0,10);
};

function sendJson(response,status,body,headers={}) {
  response.writeHead(status,{"content-type":"application/json",...headers});
  response.end(JSON.stringify(body));
}

async function readRequest(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function protocolServer(native) {
  const recipients = new Set([ownerEmail,financeEmail,billingEmail,outsiderEmail,...quotaRecipients]);
  const messages = [];
  const submissions = [];
  const objects = new Map();
  const accountRequests = [];
  let loseAccountResponse = false;
  let schedule;
  let outcome = "accepted";
  function hashes(bytes) {
    const crc = new CRC32C();
    crc.update(bytes);
    return { crc32c:crc.toString(), md5Hash:createHash("md5").update(bytes).digest("base64") };
  }
  const server = createServer(async (request,response) => {
    try {
      const url = new URL(request.url,"http://127.0.0.1");
      const accountPath = "/cloud/auth/account-link";
      const audience = "http://" + request.headers.host + accountPath;
      if (url.pathname === "/computeMetadata/v1/instance/service-accounts/default/identity") {
        assert.equal(request.headers["metadata-flavor"],"Google");
        assert.equal(url.searchParams.get("audience"),audience);
        const payload = Buffer.from(JSON.stringify({aud:audience,exp:Math.floor(Date.now()/1000)+3600,sub:"123456"})).toString("base64url");
        response.writeHead(200,{"metadata-flavor":"Google"});
        return response.end("open-balance-fixture." + payload + ".signature");
      }
      if (url.pathname === accountPath && request.method === "POST") {
        const header = request.headers.authorization ?? "";
        assert.match(header,/^Bearer open-balance-fixture\.[\w-]+\.signature$/);
        const claims = JSON.parse(Buffer.from(header.split(".")[1],"base64url").toString());
        assert.equal(claims.aud,audience);
        const data = JSON.parse((await readRequest(request)).toString());
        assert.deepEqual(Object.keys(data).sort(),["email","purpose"]);
        assert.ok(recipients.has(data.email));
        assert.ok(["reset","verify"].includes(data.purpose));
        accountRequests.push(data);
        const code = await native.accountCode(data.purpose,data.email);
        if (loseAccountResponse) {
          loseAccountResponse = false;
          request.socket.destroy();
          return;
        }
        return sendJson(response,200,code === null ? {status:"no_action"} : {status:"issued",code},{"cache-control":"no-store"});
      }
      if (url.pathname === "/v2/email/outbound-emails" && request.method === "POST") {
        const data = JSON.parse((await readRequest(request)).toString());
        assert.equal(data.Destination.ToAddresses.length,1);
        assert.ok(recipients.has(data.Destination.ToAddresses[0]),"Unexpected envelope recipient");
        assert.equal(data.FromEmailAddress,"sender@example.test");
        const state = outcome;
        outcome = "accepted";
        submissions.push(data.Destination.ToAddresses[0]);
        if (state === "temporary") return sendJson(response,429,{message:"Controlled SES throttling"},{ "x-amzn-errortype":"TooManyRequestsException" });
        if (state === "rejected") return sendJson(response,400,{message:"Controlled SES rejection"},{"x-amzn-errortype":"MessageRejected"});
        messages.push(data);
        if (state === "unknown") {
          request.socket.destroy();
          return;
        }
        return sendJson(response,200,{MessageId:"fixture-" + messages.length});
      }
      if (url.pathname.startsWith("/schedules/")) {
        if (request.method === "GET" && !schedule) return sendJson(response,404,{message:"No schedule"},{"x-amzn-errortype":"ResourceNotFoundException"});
        if (request.method === "GET") return sendJson(response,200,schedule);
        schedule = JSON.parse((await readRequest(request)).toString());
        return sendJson(response,200,{ScheduleArn:"arn:aws:scheduler:ap-south-1:000000000000:schedule/open-balance-fixture/open-balance-dispatch"});
      }
      if (request.method === "POST" && url.pathname.includes("/upload/") && url.pathname.includes("/b/")) {
        assert.equal(url.searchParams.get("ifGenerationMatch"),"0");
        const payload = await readRequest(request);
        const object = url.searchParams.get("name") ?? (/["]name["]\s*:\s*"([^"]+)"/.exec(payload.toString("utf8",0,2000))?.[1]);
        const start = payload.indexOf("%PDF-");
        const boundary = /boundary="?([^";]+)"?/i.exec(request.headers["content-type"] ?? "")?.[1];
        assert.ok(boundary,"Expected the SDK multipart boundary");
        const end = payload.indexOf("\r\n--"+boundary,start);
        assert.equal(typeof object,"string");
        assert.ok(start >= 0 && end > start,"A real PDF must be uploaded");
        const pdf = payload.subarray(start,end);
        if (objects.has(object)) return sendJson(response,412,{error:{code:412,message:"Precondition failed"}});
        objects.set(object,pdf);
        return sendJson(response,200,{bucket:"open-balance-fixture",name:object,size:String(pdf.length),generation:"1",...hashes(pdf)});
      }
      const objectMatch = /\/b\/open-balance-fixture\/o\/(.+)$/.exec(url.pathname);
      if (request.method === "GET" && objectMatch) {
        const data = objects.get(decodeURIComponent(objectMatch[1]));
        if (!data) return sendJson(response,404,{error:{code:404,message:"No object"}});
        const {crc32c,md5Hash} = hashes(data);
        response.writeHead(200,{"content-type":"application/pdf","content-length":data.length,"x-goog-hash":"crc32c="+crc32c+",md5="+md5Hash});
        return response.end(data);
      }
      return sendJson(response,404,{message:"Unexpected provider operation: " + request.method + " " + url.pathname});
    } catch (error) {
      console.error("Fixture error", error.message);
      sendJson(response,500,{message:"Protocol fixture assertion failed"});
    }
  });
  await new Promise((resolve,reject) => server.listen(0,"127.0.0.1",resolve).once("error",reject));
  return {
    url:"http://127.0.0.1:" + server.address().port,
    messages, submissions, objects, accountRequests, get schedule() { return schedule; },
    fail: state => { outcome = state; },
    failAccountResponse: () => { loseAccountResponse = true; },
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

async function firebaseFixture() {
  const port = await freePort();
  const project = "demo-open-balance-" + randomUUID().slice(0,8);
  const dir = await mkdtemp(join(tmpdir(),"open-balance-auth-"));
  const url = "http://127.0.0.1:" + port;
  const config = join(dir,"firebase.json");
  await writeFile(config,JSON.stringify({ emulators:{ auth:{ host:"127.0.0.1",port }, hub:{ port:await freePort() }, logging:{ port:await freePort() }, ui:{ enabled:false } } }));
  const firebase = process.env.FIREBASE_BIN || "firebase";
  const child = spawn(firebase,["emulators:start","--only","auth","--project",project,"--config",config],{ cwd:dir,stdio:["ignore","pipe","pipe"] });
  let failed;
  // Emulator stdout contains one-time codes during this run. Keep it out of test logs.
  child.stdout.resume();
  child.stderr.resume();
  child.on("error",error => { failed = error; });
  const close = async () => {
    if (child.pid && child.exitCode === null) {
      await new Promise(resolve => { child.once("exit",resolve); child.kill("SIGTERM"); });
    }
    await rm(dir,{recursive:true,force:true});
  };
  try {
    let tenant;
    for (let i=0;i<100;i++) {
      if (failed) throw failed;
      try {
        const res = await fetch(url + "/identitytoolkit.googleapis.com/v2/projects/" + project + "/tenants",{
          method:"POST",headers:{ authorization:"Bearer owner","content-type":"application/json" },
          body:JSON.stringify({ displayName:"Open Balance fixture",allowPasswordSignup:true,enableEmailLinkSignin:false }),
          signal:AbortSignal.timeout(500),
        });
        if (!res.ok) throw new Error("Identity fixture tenancy " + res.status);
        tenant = (await res.json()).name.split("/").at(-1);
        break;
      } catch (error) {
        if (error.message.startsWith("Identity fixture tenancy")) throw error;
        await delay(100);
      }
    }
    if (!tenant) throw new Error("Identity Platform emulator did not initialize.");
    const authToken = async (operation, email, value=password) => {
      const res = await fetch(url+"/identitytoolkit.googleapis.com/v1/accounts:"+operation+"?key=open-balance-fixture",{
        method:"POST",headers:{"content-type":"application/json"},
        body:JSON.stringify({email,password:value,tenantId:tenant,returnSecureToken:true}),
      });
      assert.equal(res.status,200);
      return (await res.json()).idToken;
    };
    const accountCode = async (purpose, email) => {
      const endpoint = url+"/identitytoolkit.googleapis.com/v1/projects/"+project+"/tenants/"+tenant+"/accounts:sendOobCode";
      const res = await fetch(endpoint,{
        method:"POST",headers:{authorization:"Bearer owner","content-type":"application/json"},
        body:JSON.stringify({requestType:purpose==="verify"?"VERIFY_EMAIL":"PASSWORD_RESET",email,returnOobLink:true}),
      });
      const value = await res.json();
      if (!res.ok && ["EMAIL_NOT_FOUND","USER_NOT_FOUND"].includes(value.error?.message)) return null;
      assert.equal(res.status,200);
      const code = new URL(value.oobLink).searchParams.get("oobCode");
      assert.ok(code);
      return code;
    };
    return {url,project,tenant,tokenFor:(email,value)=>authToken("signInWithPassword",email,value),
      signUp:email=>authToken("signUp",email),accountCode,close};
  } catch (error) {
    await close();
    throw error;
  }
}

function findMail(messages,subject,recipient) {
  const mail = messages.findLast(data => data.Content.Simple.Subject.Data.startsWith(subject) && data.Destination.ToAddresses[0] === recipient);
  assert.ok(mail,"Expected message " + subject + " for the requested test mailbox");
  return mail;
}

function actionUrl(mail,origin) {
  const text = mail.Content.Simple.Body.Text.Data;
  const match = /\bhttps?:\/\/\S+/.exec(text);
  if (!match) throw new Error("Expected a text action URL");
  const url = new URL(match[0]);
  assert.equal(url.origin,origin);
  assert.ok(mail.Content.Simple.Body.Html.Data.includes(url.href.replaceAll("&","&amp;")));
  return url.href;
}

async function verifyAccount(page, messages, origin, recipient) {
  await expect.poll(() => {
    const mail = messages.findLast(m => m.Destination.ToAddresses[0] === recipient && m.Content.Simple.Subject.Data.startsWith("Verify"));
    return mail ? actionUrl(mail, origin) : "";
  }, {timeout:16_000}).not.toBe("");
  await page.goto(actionUrl(findMail(messages,"Verify",recipient),origin));
  await page.getByRole("button",{name:"Verify email address"}).click();
  await page.getByRole("heading",{name:"Email verified"}).waitFor();
  await page.getByRole("link",{name:"Back to Open Balance"}).click();
  const confirm = page.getByRole("button",{name:"I’ve verified my email"});
  await confirm.or(page.getByRole("heading",{name:/Create a workspace|Join the finance team|Open Balance workspace/})).first().waitFor();
  if (await confirm.isVisible()) await confirm.click();
}

async function register(page,email) {
  await page.getByRole("button",{name:"Create an account"}).click();
  await page.getByLabel("Email address").fill(email);
  await page.getByLabel("Password",{exact:false}).fill(password);
  await page.getByRole("button",{name:"Create account",exact:true}).click();
  await page.getByRole("heading",{name:"Check your email"}).waitFor();
}

async function choose(page, name, option) {
  await page.getByRole("combobox",{name}).click();
  await page.getByRole("option",{name:option,exact:true}).click();
}

async function audit(page, name, expectedView = true) {
  if (!captures || walkthrough) return;
  const originalSize = page.viewportSize();
  const reports = [];
  for (const size of [{width:1440,height:900},{width:820,height:900},{width:375,height:812},{width:1280,height:600},{width:375,height:600}]) {
    await page.setViewportSize(size);
    await page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.allSettled(document.getAnimations().filter(animation=>animation.effect?.getTiming().iterations!==Infinity).map(animation=>animation.finished));
    });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
    const scan = (size.width===1440 || size.height===812) ? await new AxeBuilder({page}).withTags(["wcag2a","wcag2aa","wcag21a","wcag21aa"]).analyze() : undefined;
    reports.push({size,expectedView,overflow,axe:scan?.violations.map(item => ({id:item.id,impact:item.impact,nodes:item.nodes.map(node => node.target)}))});
    await page.screenshot({path:join(captures,name+"-"+size.width+"x"+size.height+".png"),fullPage:true});
  }
  if (originalSize) {
    await page.setViewportSize(originalSize);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  }
  await writeFile(join(captures,name+".json"),JSON.stringify(reports,null,2)+"\n");
}

async function saveEmailCaptures(browser, messages, origin, issued, stressed) {
  if (!captures) return;
  const selected = [
    ["account-verification",findMail(messages,"Verify",ownerEmail)],
    ["password-reset",findMail(messages,"Reset",ownerEmail)],
    ["finance-invite",messages.find(data => data.Content.Simple.Subject.Data.includes(" in Open Balance") && data.Destination.ToAddresses[0]===financeEmail)],
    ["issued-invoice",issued],
    ["issued-invoice-stress",stressed],
    ["overdue-reminder",findMail(messages,"Overdue invoice",billingEmail)],
  ];
  const shots = await browser.newPage();
  for (const [kind,mail] of selected) {
    assert.ok(mail);
    const content = mail.Content.Simple;
    const replace = text => text.replace(/(oobCode|invite)=([^&#"'\s]+)/g,"$1=REDACTED");
    const html = replace(content.Body.Html.Data);
    const text = replace(content.Body.Text.Data);
    await writeFile(join(captures,kind+".sender.json"),JSON.stringify({
      subject:content.Subject.Data,to:mail.Destination.ToAddresses,replyTo:mail.ReplyToAddresses ?? [],
      html,text,attachments:content.Attachments?.map(file => ({filename:file.FileName,type:file.ContentType})) ?? [],
      origin,linkCodes:"redacted after exercising the actual action",
    },null,2)+"\n");
    for (const width of [640,375]) {
      await shots.setViewportSize({width,height:720});
      await shots.setContent(html);
      await shots.locator("img").evaluateAll(images => images.forEach(image => image.remove()));
      assert.equal(await shots.evaluate(() => document.documentElement.scrollWidth<=innerWidth),true);
      if (await shots.getByRole("link").count()) {
        await shots.keyboard.press("Tab");
        await expect(shots.getByRole("link")).toBeFocused();
      }
      await shots.screenshot({path:join(captures,kind+"-"+width+".png"),fullPage:true});
    }
  }
  await shots.close();
}

export async function createProductFixture({ origin, containerUrl, databaseUrl }) {
  const native = await firebaseFixture();
  let protocol;
  try {
    protocol = await protocolServer(native);
  } catch (error) {
    await native.close();
    throw error;
  }
  const environment = {
    NEANDER_AUTH_PROJECT_ID:native.project,NEANDER_AUTH_TENANT_ID:native.tenant,
    NEANDER_AUTH_DOMAIN:native.project+".example.test",NEANDER_AUTH_API_KEY:"open-balance-fixture",NEANDER_AUTH_PROVIDERS:"password",
    FIREBASE_AUTH_EMULATOR_HOST:new URL(containerUrl(native.url)).host,OPEN_BALANCE_LOCAL_AUTH_URL:native.url,
    NEANDER_AUTH_ACCOUNT_LINK_URL:new URL("/cloud/auth/account-link",containerUrl(protocol.url)).href,
    GCE_METADATA_HOST:new URL(containerUrl(protocol.url)).host,METADATA_SERVER_DETECTION:"assume-present",
    AWS_ENDPOINT_URL:containerUrl(protocol.url),AWS_REGION:"ap-south-1",AWS_ACCESS_KEY_ID:"fixture-key",AWS_SECRET_ACCESS_KEY:"fixture-secret",
    AWS_SES_CONFIGURATION_SET:"open-balance-fixture",NEANDER_EMAIL_FROM:"sender@example.test",
    AWS_SCHEDULER_GROUP:"open-balance-fixture",AWS_SCHEDULER_EXECUTION_ROLE_ARN:"arn:aws:iam::000000000000:role/fixture",
    OPEN_BALANCE_TICK_ARN:"arn:aws:lambda:ap-south-1:000000000000:function:fixture",
    GOOGLE_CLOUD_PROJECT:"open-balance-fixture",NEANDER_STORAGE_BUCKET:"open-balance-fixture",
    STORAGE_EMULATOR_HOST:new URL("/storage/v1",containerUrl(protocol.url)).href,
    OPEN_BALANCE_TEST_RECIPIENTS:[ownerEmail,financeEmail,billingEmail,outsiderEmail,...quotaRecipients].join(","),OPEN_BALANCE_DEMO:"1",
    OPEN_BALANCE_RECOVERY_RECIPIENTS:[ownerEmail,financeEmail].join(","),
  };
  const call = async (uri, token, method="GET", body) => await fetch(origin+"/api/app"+uri,{
    method,headers:{ ...(token?{authorization:"Bearer "+token}:{}), ...(body!==undefined?{"content-type":"application/json"}:{}) },
    body:body===undefined?undefined:JSON.stringify(body),
  });
  const tick = async () => {
    assert.ok(protocol.schedule,"Expected a native Scheduler registration");
    const {token} = JSON.parse(protocol.schedule.Target.Input);
    const res = await fetch(origin+"/api/jobs/tick",{method:"POST",headers:{authorization:"Bearer "+token}});
    assert.equal(res.status,200);
  };

  async function verifyMailBudgets(workspaceId, owner, finance, otherOwner) {
    const [firstRecipient, secondRecipient, inviteRecipient, accountRecipient, retryRecipient,
      dispatchRecipient, inviteRetryRecipient, deferredAccountRecipient, recoveredWorkspaceRecipient, ...accountBacklogRecipients] = quotaRecipients;
    const workspace = "/workspaces/" + workspaceId;
    const {workspaces:[otherWorkspace]} = await call("/workspaces",otherOwner).then(res=>res.json());
    const other = "/workspaces/" + otherWorkspace.id;
    const policy = (path, token, enabled) => call(path+"/policy",token,"PATCH",{days:[1],enabled});
    assert.equal((await policy(workspace,owner,false)).status,200);
    assert.equal((await call(other+"/team",otherOwner,"POST",{email:financeEmail})).status,200);
    const inviteUrl = new URL(actionUrl(findMail(protocol.messages,"Join ",financeEmail),origin));
    const invite = new URLSearchParams(inviteUrl.hash.slice(1)).get("invite");
    assert.equal((await call("/accept-invite",finance,"POST",{token:invite})).status,200);

    async function draft(path, recipient) {
      const customer = await call(path+"/customers",finance,"POST",{name:"Quota fixture",billingEmail:recipient,billingAddress:""});
      assert.equal(customer.status,200);
      const invoice = await call(path+"/invoices",finance,"POST",{
        key:randomUUID(),customerId:(await customer.json()).id,issueDate:dates(-5),dueDate:dates(-3),currency:"USD",notes:"",
        lines:[{description:"Fictional service",unitPrice:"10.00",quantity:"1"}],
      });
      assert.equal(invoice.status,200);
      return path+"/invoices/"+(await invoice.json()).id;
    }
    const first = await draft(workspace,firstRecipient);
    const second = await draft(other,secondRecipient);
    const issue = (path, recipient) => call(path+"/issue",finance,"POST",{version:1,recipient});
    const delivered = recipient => protocol.submissions.filter(value=>value===recipient).length;
    const db = new pg.Client({connectionString:databaseUrl});
    await db.connect();
    try {
      const {rows:[member]} = await db.query("select uid from members where workspace_id=$1 and email=$2",[workspaceId,financeEmail]);
      const actorBudget = phase => phase+":actor:"+member.uid;
      const workspaceBudget = phase => phase+":workspace:"+workspaceId;
      async function setUsage(scope, count) {
        await db.query("insert into mail_budgets (scope,used_at) values ($1,array_fill(now(),array[$2::int])) "+
          "on conflict(scope) do update set used_at=excluded.used_at",[scope,count]);
      }
      async function ageUsage(scope, age = "25 hours") {
        const result = await db.query("update mail_budgets set used_at=array(" +
          "select debit-$2::interval from unnest(used_at) as debits(debit)) where scope=$1",[scope,age]);
        assert.equal(result.rowCount,1);
      }
      async function outbox(path, kind = "invoice") {
        return (await db.query("select id,state,attempts from outbox where invoice_id=$1 and kind=$2",[path.split("/").at(-1),kind])).rows[0];
      }
      async function invitationOutbox(id, recipient) {
        return (await db.query("select o.id,o.invite_id,o.state,o.attempts from outbox o join invites i on i.id=o.invite_id " +
          "where o.workspace_id=$1 and o.kind='invite' and i.email=$2",[id,recipient])).rows[0];
      }
      const makeReady = id => db.query("update outbox set available_at=now() where id=$1",[id]);

      await setUsage(actorBudget("admission"),29);
      await setUsage(workspaceBudget("admission"),19);
      await setUsage(actorBudget("dispatch"),29);
      await setUsage(workspaceBudget("dispatch"),19);
      assert.equal((await issue(first,firstRecipient)).status,200);
      assert.equal((await outbox(first)).state,"accepted");
      assert.equal(delivered(firstRecipient),1);

      // Real issuance spent the final actor slot and the final workspace slot.
      assert.equal((await issue(second,secondRecipient)).status,429);
      assert.equal((await call(second,finance).then(res=>res.json())).invoice.number,null);
      assert.equal((await call(workspace+"/team",owner,"POST",{email:inviteRecipient})).status,429);
      assert.equal(delivered(inviteRecipient),0);
      assert.equal((await call(other+"/team",otherOwner,"POST",{email:inviteRecipient})).status,200);
      assert.equal(delivered(inviteRecipient),1);

      const unverified = await native.signUp(accountRecipient);
      await setUsage("dispatch:workspace-mail",60);
      const inviteForDispatch = await call(other+"/team",otherOwner,"POST",{email:dispatchRecipient});
      assert.equal(inviteForDispatch.status,200);
      const deferredInvite = await invitationOutbox(otherWorkspace.id,dispatchRecipient);
      assert.equal(deferredInvite?.state,"queued","A full workspace dispatch budget must defer the invitation");
      assert.equal(deferredInvite.attempts,0);
      assert.equal(delivered(dispatchRecipient),0);

      assert.equal((await call("/verify",unverified,"POST",{})).status,200);
      assert.equal((await call("/reset",undefined,"POST",{email:accountRecipient})).status,200);
      findMail(protocol.messages,"Verify",accountRecipient);
      findMail(protocol.messages,"Reset",accountRecipient);
      assert.equal(delivered(accountRecipient),2);
      assert.equal(delivered(dispatchRecipient),0);
      await ageUsage("dispatch:workspace-mail","2 minutes");
      await makeReady(deferredInvite.id);
      await tick();
      assert.deepEqual(await invitationOutbox(otherWorkspace.id,dispatchRecipient),{...deferredInvite,state:"accepted",attempts:1});
      assert.equal(delivered(dispatchRecipient),1);

      await ageUsage(actorBudget("admission"));
      assert.equal((await issue(second,secondRecipient)).status,200);
      const {id} = await outbox(second);
      assert.deepEqual(await outbox(second),{id,state:"queued",attempts:0});
      assert.equal(delivered(secondRecipient),0);

      await ageUsage(actorBudget("dispatch"));
      await makeReady(id);
      protocol.fail("temporary");
      await tick();
      assert.deepEqual(await outbox(second),{id,state:"queued",attempts:1});
      assert.equal(delivered(secondRecipient),1);
      await setUsage(actorBudget("dispatch"),30);
      await makeReady(id);
      await tick();
      assert.deepEqual(await outbox(second),{id,state:"queued",attempts:1});
      assert.equal(delivered(secondRecipient),1);
      await ageUsage(actorBudget("dispatch"));
      await makeReady(id);
      await tick();
      assert.deepEqual(await outbox(second),{id,state:"accepted",attempts:2});
      assert.equal(delivered(secondRecipient),2);

      // Exercise reminder admission and dispatch independently through the scheduler.
      const firstInvoiceId = first.split("/").at(-1);
      const allowReminderRetry = () => db.query("update invoices set reminder_retry_at=null where id=$1",[firstInvoiceId]);
      await db.query("update invoices set sent_at=now()-interval '1 minute' where id=any($1::uuid[])",
        [[firstInvoiceId,second.split("/").at(-1)]]);
      const {rows:reminderBacklog} = await db.query(`insert into invoices
        (workspace_id,creation_key,creation_hash,customer_id,number,issue_date,due_date,currency,total_minor,lines,
          finalized_at,sent_at,snapshot,issued_by)
        select i.workspace_id,gen_random_uuid(),i.creation_hash,i.customer_id,10000+n,i.issue_date-10,i.due_date-10,
          i.currency,i.total_minor,i.lines,i.finalized_at,i.sent_at,i.snapshot,i.issued_by
        from invoices i cross join generate_series(1,40) as backlog(n)
        where i.workspace_id=$1 and i.id=$2 returning id`,[workspaceId,firstInvoiceId]);
      const backlogIds = reminderBacklog.map(({id})=>id);
      assert.equal(backlogIds.length,40);
      assert.equal((await policy(workspace,owner,true)).status,200);
      assert.equal((await policy(other,otherOwner,true)).status,200);
      await tick();
      assert.equal(await outbox(first,"reminder"),undefined);
      assert.equal((await outbox(second,"reminder"))?.state,"accepted",
        "The second workspace must send its reminder despite the first workspace's older backlog");
      assert.equal(delivered(firstRecipient),1);
      assert.equal(delivered(secondRecipient),3);
      assert.equal((await db.query("select 1 from outbox where workspace_id=$1 and invoice_id=any($2::uuid[])",
        [workspaceId,backlogIds])).rowCount,0);
      await db.query("delete from invoices where workspace_id=$1 and id=any($2::uuid[])",[workspaceId,backlogIds]);

      // The workspace and its owner have room. The issuer's admission limit still applies.
      await ageUsage(workspaceBudget("admission"));
      await setUsage(actorBudget("admission"),30);
      await allowReminderRetry();
      await tick();
      assert.equal(await outbox(first,"reminder"),undefined,"The issuer's full admission budget must defer the reminder");
      assert.equal(delivered(firstRecipient),1);

      await ageUsage(actorBudget("admission"));
      await allowReminderRetry();
      await tick();
      const reminder = await outbox(first,"reminder");
      assert.deepEqual(reminder,{id:reminder.id,state:"queued",attempts:0});
      assert.equal(delivered(firstRecipient),1);

      await ageUsage(workspaceBudget("dispatch"));
      await setUsage(actorBudget("dispatch"),30);
      await makeReady(reminder.id);
      await tick();
      assert.deepEqual(await outbox(first,"reminder"),reminder,"The issuer's full dispatch budget must keep the reminder queued");
      assert.equal(delivered(firstRecipient),1);

      await ageUsage(actorBudget("dispatch"));
      await makeReady(reminder.id);
      await tick();
      assert.deepEqual(await outbox(first,"reminder"),{id:reminder.id,state:"accepted",attempts:1});
      assert.equal(delivered(firstRecipient),2);

      const retry = await draft(other,retryRecipient);
      protocol.fail("rejected");
      assert.equal((await issue(retry,retryRecipient)).status,200);
      const failed = await outbox(retry);
      assert.equal(failed.state,"rejected");
      await setUsage(actorBudget("admission"),30);
      assert.equal((await call(retry+"/retry",finance,"POST")).status,429);
      assert.deepEqual(await outbox(retry),failed);
      assert.equal(delivered(retryRecipient),1);
      await ageUsage(actorBudget("admission"));
      assert.equal((await call(retry+"/retry",finance,"POST")).status,200);
      assert.deepEqual(await outbox(retry),{id:failed.id,state:"accepted",attempts:1});
      assert.equal(delivered(retryRecipient),2);

      const sendInvitation = () => call(workspace+"/team",owner,"POST",{email:inviteRetryRecipient});
      protocol.fail("rejected");
      assert.equal((await sendInvitation()).status,200);
      const rejectedInvite = await invitationOutbox(workspaceId,inviteRetryRecipient);
      assert.equal(rejectedInvite?.state,"rejected");
      assert.equal(delivered(inviteRetryRecipient),1);

      await setUsage(workspaceBudget("admission"),20);
      assert.equal((await sendInvitation()).status,429);
      assert.deepEqual(await invitationOutbox(workspaceId,inviteRetryRecipient),rejectedInvite);
      assert.equal(delivered(inviteRetryRecipient),1);

      const recoveredInvoice = await draft(workspace,recoveredWorkspaceRecipient);
      assert.equal((await issue(recoveredInvoice,recoveredWorkspaceRecipient)).status,429);
      assert.equal(await outbox(recoveredInvoice),undefined);
      assert.equal(delivered(recoveredWorkspaceRecipient),0);

      await ageUsage(workspaceBudget("admission"));
      await ageUsage("dispatch:workspace-mail","2 minutes");
      const deferredAccount = await native.signUp(deferredAccountRecipient);
      await setUsage("dispatch:account-mail",30);
      const beforeVerify = protocol.submissions.length;
      assert.equal((await call("/verify",deferredAccount,"POST",{})).status,200);
      for (const recipient of accountBacklogRecipients) {
        const account = await native.signUp(recipient);
        assert.equal((await call("/verify",account,"POST",{})).status,200);
      }
      const {rows:queuedVerifications} = await db.query("select id,attempts from outbox where kind='verify' and state='queued'");
      assert.equal(queuedVerifications.length,4,"A full account dispatch budget must defer verification mail");
      assert.ok(queuedVerifications.every(row=>row.attempts===0));
      assert.equal(protocol.submissions.length,beforeVerify);

      assert.equal((await issue(recoveredInvoice,recoveredWorkspaceRecipient)).status,200);
      assert.equal((await outbox(recoveredInvoice)).state,"accepted");
      assert.equal(delivered(recoveredWorkspaceRecipient),1);
      assert.equal(delivered(deferredAccountRecipient),0);

      await setUsage("dispatch:workspace-mail",60);
      assert.equal((await sendInvitation()).status,200);
      assert.deepEqual(await invitationOutbox(workspaceId,inviteRetryRecipient),{...rejectedInvite,state:"queued",attempts:0});
      await ageUsage("dispatch:workspace-mail","2 minutes");
      await ageUsage("dispatch:account-mail","2 minutes");
      await makeReady(rejectedInvite.id);
      for (const {id} of queuedVerifications) await makeReady(id);
      const beforeMixedTick = protocol.submissions.length;
      await tick();
      assert.deepEqual(await invitationOutbox(workspaceId,inviteRetryRecipient),{...rejectedInvite,state:"accepted",attempts:1});
      assert.equal(delivered(inviteRetryRecipient),2);
      const verificationRecipients = [deferredAccountRecipient,...accountBacklogRecipients];
      const mixedSubmissions = protocol.submissions.slice(beforeMixedTick);
      assert.equal(mixedSubmissions.length,4);
      assert.ok(mixedSubmissions.includes(inviteRetryRecipient),"The workspace delivery must reach SES in the mixed tick");
      assert.equal(mixedSubmissions.filter(recipient=>verificationRecipients.includes(recipient)).length,3,
        "Account mail must share the tick and use the spare slots");

      await tick();
      for (const recipient of verificationRecipients) {
        findMail(protocol.messages,"Verify",recipient);
        assert.equal(delivered(recipient),1);
      }
    } finally {
      await db.end();
    }
  }

  async function navigate(page, name) {
    const navigation = page.getByRole("button",{name:"Open navigation",exact:true});
    if (await navigation.isVisible()) {
      await navigation.press("Enter");
      const rail = page.getByRole("dialog",{name:"Navigation"});
      await expect(rail).toBeFocused();
      await page.keyboard.press("Tab");
      assert.equal(await rail.evaluate(element=>element.contains(document.activeElement)),true);
      await page.keyboard.press("Escape");
      await expect(navigation).toBeFocused();
      await navigation.press("Enter");
      await expect(rail).toBeFocused();
    }
    const target = page.getByRole("navigation",{name:"Workspace"}).getByRole("button",{name,exact:true});
    if (phone) {
      await target.focus();
      await expect(target).toBeFocused();
      await page.keyboard.press("Enter");
    } else {
      await target.click();
    }
  }
  const quiz = async (page, label, value) => {
    await page.getByLabel(label).fill(value);
  };

  async function verify({restart}) {
    if (captures) await mkdir(captures,{recursive:true});
    const browser = await chromium.launch(walkthrough ? { slowMo:140 } : {});
    const dimensions = phone ? {width:375,height:812} : {width:1440,height:900};
    const started = Date.now();
    const timeline = [];
    const stage = name => timeline.push({ name, seconds: (Date.now()-started)/1000 });
    const options = {viewport:dimensions,...(captures?{recordVideo:{dir:join(captures,"video"),size:dimensions}}:{})};
    const ownerContext = await browser.newContext(options);
    const financeContext = await browser.newContext(options);
    const owner = await ownerContext.newPage();
    const finance = await financeContext.newPage();
    const errors = [];
    owner.on("pageerror",error => errors.push(error.message));
    finance.on("pageerror",error => errors.push(error.message));
    try {
      stage("Owner opens Open Balance");
      await owner.goto(origin);
      await owner.getByRole("heading",{name:"Welcome back"}).waitFor();
      await audit(owner,"01-entry");
      const refusedTarget = await call("/reset",undefined,"POST",{email:"outside-allowlist@example.test"});
      assert.deepEqual(await refusedTarget.json(),{requested:true});
      assert.equal(protocol.accountRequests.length,0);
      const missingAccount = await call("/reset",undefined,"POST",{email:outsiderEmail});
      assert.deepEqual(await missingAccount.json(),{requested:true});
      assert.deepEqual(protocol.accountRequests,[{purpose:"reset",email:outsiderEmail}]);
      assert.equal(protocol.messages.length,0);
      await register(owner,ownerEmail);
      await verifyAccount(owner,protocol.messages,origin,ownerEmail);
      await owner.getByRole("heading",{name:"Create a workspace"}).waitFor();
      stage("Owner sets up a workspace");
      await audit(owner,"02-workspace-setup");
      await quiz(owner,"Workspace name",workspaceName);
      await quiz(owner,"Billing reply address",ownerEmail);
      await owner.getByRole("button",{name:"Create workspace",exact:true}).click();
      await owner.getByRole("heading",{name:"Open Balance workspace"}).waitFor();
      await audit(owner,"03-empty-invoices");
      await navigate(owner,"Workspace settings");
      stage("Owner invites Finance and enables reminders");
      await quiz(owner,"Finance email address",financeEmail);
      await owner.getByRole("button",{name:"Send Finance invitation"}).click();
      await expect(owner.getByRole("status").filter({hasText:"Invitation · Accepted"})).toBeVisible();
      const invitation = actionUrl(findMail(protocol.messages,"Join ",financeEmail),origin);
      await owner.getByRole("switch",{name:"Enable overdue reminders"}).click();
      await quiz(owner,"Overdue days","1, 10");
      await owner.getByRole("button",{name:"Save reminder schedule"}).click();
      await expect(owner.getByRole("status").filter({hasText:"Reminder schedule saved."})).toBeVisible();
      await audit(owner,"04-workspace-settings");
      await owner.getByRole("button",{name:"Load fictional data"}).click();
      await owner.getByRole("button",{name:"Examples are loaded"}).waitFor();
      await navigate(owner,"Invoices");
      await expect(owner.getByText("Harbor Finch Analytics",{exact:true}).first()).toBeVisible();
      await audit(owner,"05-invoices");
      await owner.getByRole("button",{name:"Filter",exact:true}).press("Enter");
      await choose(owner,"Filter field","Status");
      await owner.getByRole("searchbox",{name:"Filter value"}).or(owner.getByRole("textbox",{name:"Filter value"})).fill("Overdue");
      await expect(owner.getByText("Overdue",{exact:true}).first()).toBeVisible();
      await expect(owner.getByText("Paid",{exact:true})).toHaveCount(0);
      await owner.getByRole("button",{name:"Clear",exact:true}).press("Enter");

      const outsideContext=await browser.newContext();
      const outsidePage=await outsideContext.newPage();
      await outsidePage.goto(origin);
      await register(outsidePage,outsiderEmail);
      await verifyAccount(outsidePage,protocol.messages,origin,outsiderEmail);
      const outsider=await native.tokenFor(outsiderEmail);
      const inviteToken=new URLSearchParams(new URL(invitation).hash.slice(1)).get("invite");
      assert.equal((await call("/accept-invite",outsider,"POST",{token:inviteToken})).status,404);
      await outsidePage.goto(invitation);
      await outsidePage.getByRole("heading",{name:"Join the finance team"}).waitFor();
      await outsidePage.getByRole("button",{name:"Accept Finance invitation"}).click();
      await expect(outsidePage.getByRole("alert").filter({hasText:/invitation/i})).toBeVisible();
      await outsidePage.getByRole("button",{name:"Continue without invitation"}).click();
      await outsidePage.getByRole("heading",{name:"Create a workspace"}).waitFor();

      stage("Finance opens the invitation in another browser");
      await finance.goto(invitation);
      await register(finance,financeEmail);
      await verifyAccount(finance,protocol.messages,origin,financeEmail);
      await finance.getByRole("heading",{name:"Join the finance team"}).waitFor();
      await audit(finance,"06-invited-finance");
      await finance.getByRole("button",{name:"Accept Finance invitation"}).click();
      await finance.getByRole("heading",{name:"Open Balance workspace"}).waitFor();
      const beforeLoss = { links:protocol.accountRequests.length,mail:protocol.messages.length };
      protocol.failAccountResponse();
      const lostCode = await call("/reset",undefined,"POST",{email:financeEmail});
      assert.equal(lostCode.status,503);
      assert.deepEqual(await lostCode.json(),{error:"The request could not complete. Try again."});
      assert.deepEqual(await (await call("/reset",undefined,"POST",{email:financeEmail})).json(),{requested:true});
      assert.equal(protocol.accountRequests.length,beforeLoss.links+1);
      assert.equal(protocol.messages.length,beforeLoss.mail);

      const ownerToken=await native.tokenFor(ownerEmail);
      const financeToken=await native.tokenFor(financeEmail);
      const membership=await call("/workspaces",financeToken).then(res=>res.json());
      assert.equal(membership.workspaces[0].role,"finance");
      const workspace="/workspaces/"+membership.workspaces[0].id;
      assert.equal((await call(workspace+"/policy",financeToken,"PATCH",{days:[1],enabled:true})).status,403);
      assert.equal((await call("/accept-invite",financeToken,"POST",{token:new URLSearchParams(new URL(invitation).hash.slice(1)).get("invite")})).status,404);

      await navigate(finance,"New invoice");
      stage("Finance creates the customer and itemized invoice");
      await finance.getByRole("button",{name:"Add customer"}).click();
      const customerDialog=finance.getByRole("dialog");
      await customerDialog.getByLabel("Customer name").fill(customerName);
      await customerDialog.getByLabel("Billing email address").fill(billingEmail);
      await customerDialog.getByLabel("Billing address").fill("118 Juniper Lane\nPortland, OR 97205");
      await customerDialog.getByRole("button",{name:"Save customer"}).click();
      await customerDialog.waitFor({state:"hidden"});
      await choose(finance,"Customer",customerName);
      await quiz(finance,"Issue date",dates(-20));
      await quiz(finance,"Due date",dates(-3));
      await quiz(finance,"Description 1","Implementation services");
      await quiz(finance,"Quantity 1","2");
      await quiz(finance,"Unit price 1","2450.75");
      await finance.getByRole("button",{name:"Add line item"}).click();
      await quiz(finance,"Description 2","Support retainer");
      await quiz(finance,"Unit price 2","880.50");
      await expect(finance.getByText("Total USD 5,782.00")).toBeVisible();
      await audit(finance,"07-invoice-editor");
      await finance.getByRole("button",{name:"Save draft"}).click();
      await finance.getByRole("button",{name:"Review and send"}).waitFor();
      await finance.getByRole("button",{name:"Review and send"}).click();
      const review=finance.getByRole("dialog",{name:"Review invoice delivery"});
      await expect(review.getByText(billingEmail,{exact:true})).toBeVisible();
      await audit(finance,"08-review-invoice");
      stage("Finance issues the invoice and downloads the PDF");
      await review.getByRole("button",{name:"Issue and email invoice"}).press("Enter");
      await finance.getByRole("button",{name:"Record external payment"}).waitFor({timeout:20_000});
      await finance.getByText("Overdue",{exact:true}).last().waitFor();
      const invoiceId=new URL(finance.url()).hash.split("/").at(-1);
      const invoiceUrl=workspace+"/invoices/"+invoiceId;

      const email=findMail(protocol.messages,"Invoice INV-",billingEmail);
      const simple=email.Content.Simple;
      assert.match(simple.Body.Text.Data,/Écoute .*東京.*<Harbor & Finch>/);
      assert.match(simple.Body.Html.Data,/&lt;Harbor &amp; Finch&gt;/);
      const original=Buffer.from(simple.Attachments[0].RawContent,"base64");
      assert.match(original.toString("ascii",0,8),/^%PDF-/);
      const downloadPromise=finance.waitForEvent("download");
      await finance.getByRole("button",{name:"Download PDF"}).click();
      const file=await downloadPromise;
      assert.match(file.suggestedFilename(),/^INV-\d+\.pdf$/);
      if (captures) await file.saveAs(join(captures,"issued-invoice.pdf"));
      assert.deepEqual(Buffer.from(await (await call(invoiceUrl+"/pdf",financeToken)).arrayBuffer()),original);
      assert.equal((await call(invoiceUrl+"/pdf")).status,401);

      const sent=(await call(invoiceUrl,ownerToken).then(res=>res.json())).invoice;
      const replay=await call(invoiceUrl+"/issue",ownerToken,"POST",{version:sent.version-1,recipient:billingEmail});
      assert.equal(replay.status,200);
      assert.equal((await replay.json()).invoice.number,sent.number);
      assert.equal(protocol.messages.filter(data=>data.Content.Simple.Subject.Data===simple.Subject.Data).length,1);
      await expect.poll(async()=>{ await Promise.all([tick(),tick()]);return protocol.messages.filter(data=>data.Content.Simple.Subject.Data.startsWith("Overdue invoice")).length; },
        {timeout:50_000,intervals:[1000,2000,3000]}).toBe(1);
      await Promise.all([tick(),tick()]);
      const reminder=findMail(protocol.messages,"Overdue invoice",billingEmail);
      stage("The overdue reminder is accepted");
      assert.deepEqual(Buffer.from(reminder.Content.Simple.Attachments[0].RawContent,"base64"),original);
      await finance.getByRole("button",{name:"Activity",exact:true}).click();
      await expect(finance.getByText("Reminder accepted by email provider",{exact:true})).toBeVisible();
      await audit(finance,"09-reminder-activity");

      stage("Finance records the external payment");
      await finance.getByRole("button",{name:"Record external payment"}).press("Enter");
      const payment=finance.getByRole("dialog",{name:"Record external payment"});
      await payment.getByLabel("External payment reference").fill("=CONTROLLED-BANK-2026");
      await audit(finance,"10-record-payment");
      await payment.getByRole("button",{name:"Record full payment"}).click();
      await payment.waitFor({state:"hidden"});
      await finance.getByRole("button",{name:"Invoice",exact:true}).click();
      await expect(finance.getByText("No further reminders will be sent.")).toBeVisible();
      await audit(finance,"11-paid");
      const repeatPayment = {paidOn:dates(0),method:"Bank transfer",reference:"=CONTROLLED-BANK-2026"};
      assert.equal((await call(invoiceUrl+"/payments",financeToken,"POST",repeatPayment)).status,200);
      assert.equal((await call(invoiceUrl+"/payments",financeToken,"POST",{...repeatPayment, reference:"different"})).status,409);
      await call(workspace+"/policy",ownerToken,"PATCH",{days:[1,2,10],enabled:true});
      await Promise.all([tick(),tick()]);
      assert.equal(protocol.messages.filter(data=>data.Content.Simple.Subject.Data.startsWith("Overdue invoice")).length,1);

      const apiPaymentCsv=await call(workspace+"/export/payments",financeToken).then(res=>res.text());
      assert.match(apiPaymentCsv,/"USD","5782.00","Bank transfer","'=CONTROLLED-BANK-2026"/);
      const apiInvoiceCsv=await call(workspace+"/export/invoices",financeToken).then(res=>res.text());
      assert.match(apiInvoiceCsv,/"USD","5782.00","Paid"/);
      stage("Finance downloads reconciliation CSV");
      await navigate(finance,"Reconciliation");
      await audit(finance,"12-reconciliation");
      const csvEvent=finance.waitForEvent("download");
      await finance.getByRole("button",{name:"Download payments"}).click();
      assert.equal((await csvEvent).suggestedFilename(),"payments.csv");

      await restart();
      await finance.reload();
      await expect(finance.getByText("No further reminders will be sent.")).toBeVisible();
      assert.equal(await call(workspace+"/export/payments",financeToken).then(res=>res.text()),apiPaymentCsv);
      await audit(finance,"13-reopened");
      stage("Settled invoice and payment survive reopening");

      const freshContext=await browser.newContext();
      const fresh=await freshContext.newPage();
      const resetFixture=databaseUrl ? new pg.Client({connectionString:databaseUrl}) : undefined;
      const reservedPrefix="reset-budget:browser-fixture:"+randomUUID()+":";
      if(resetFixture) await resetFixture.connect();
      let reset, recoveryProofCookie;
      try {
        const attempts=protocol.accountRequests.length;
        if (resetFixture) {
          const openWorkspaces=token=>freshContext.request.get(origin+"/api/app/workspaces",{headers:{authorization:"Bearer "+token}});
          const resetInBrowser=email=>freshContext.request.post(origin+"/api/app/reset",{data:{email},timeout:2500});
          await resetFixture.query("BEGIN");
          await resetFixture.query("SELECT pg_advisory_xact_lock(21576241, 1)");
          try {
            const [dashboard,...deferred]=await Promise.all([
              openWorkspaces(ownerToken),
              ...[ownerEmail,financeEmail,outsiderEmail].map(resetInBrowser),
            ]);
            assert.equal(dashboard.status(),200);
            for (const result of deferred) {
              assert.equal(result.status(),429);
              assert.deepEqual(await result.json(),{error:"Password reset is busy. Wait a moment and try again."});
            }
            assert.equal(protocol.accountRequests.length,attempts);
          } finally {
            await resetFixture.query("ROLLBACK");
          }
          const ownerWorkspace=membership.workspaces[0].id;
          await resetFixture.query("UPDATE workspaces SET created_at=statement_timestamp()-interval '8 days' WHERE id=$1",[ownerWorkspace]);
          // The isolated fixture already exercised password reset for the second account earlier.
          await resetFixture.query("UPDATE auth_rates SET requested_at=statement_timestamp()-interval '3 minutes'");
          await resetFixture.query(`INSERT INTO auth_rates(rate_key,requested_at)
            SELECT $1 || tick, statement_timestamp() FROM generate_series(1, 24 - (
              SELECT count(*)::int FROM auth_rates
              WHERE starts_with(rate_key, 'reset-budget:') AND requested_at>=statement_timestamp()-interval '2 minutes'
            )) tick`,[reservedPrefix]);
          const ordinary=await call("/reset",undefined,"POST",{email:ownerEmail});
          assert.deepEqual(await ordinary.json(),{requested:true});
          assert.equal(protocol.accountRequests.length,attempts);
          const newAccount=await openWorkspaces(outsider);
          assert.equal(newAccount.status(),200);
          assert.equal(newAccount.headers()["set-cookie"],undefined);
          const created=await call("/workspaces",outsider,"POST",{name:"Independent fixture",billingEmail:outsiderEmail});
          assert.equal(created.status,200);
          const independent=await created.json();
          await resetFixture.query("UPDATE workspaces SET created_at=statement_timestamp()-interval '8 days' WHERE id=$1",[independent.id]);
          const agedAccount=await openWorkspaces(outsider);
          assert.equal(agedAccount.status(),200);
          assert.equal(agedAccount.headers()["set-cookie"],undefined);
          assert.deepEqual(await (await resetInBrowser(outsiderEmail)).json(),{requested:true});
          assert.equal(protocol.accountRequests.length,attempts);
          assert.equal((await openWorkspaces(ownerToken)).status(),200);
          assert.equal((await openWorkspaces(financeToken)).status(),200);
          const recognized=(await freshContext.cookies(origin+"/api/app/reset")).find(cookie=>cookie.name==="open_balance_recovery");
          assert.ok(recognized?.httpOnly,"the browser has a private recovery proof");
          recoveryProofCookie=`${recognized.name}=${recognized.value}`;
          assert.equal(recognized.value.split("~").length,2,"both established accounts retain their proof in the same browser");
          await resetFixture.query("BEGIN");
          let verifiedReset;
          try {
            await resetFixture.query("SELECT pg_advisory_xact_lock(21576241, 1)");
            verifiedReset=resetInBrowser(financeEmail);
            const ordinaryRequests=[ownerEmail,financeEmail].map(email=>call("/reset",undefined,"POST",{email}));
            let waiting=false;
            for(let attempt=0;attempt<30&&!waiting;attempt++) {
              const {rows:[lock]}=await resetFixture.query(`SELECT EXISTS (
                SELECT FROM pg_locks WHERE locktype='advisory' AND classid=21576241 AND objid=1 AND NOT granted
              ) AS waiting`);
              waiting=lock.waiting;
              if(!waiting)await delay(20);
            }
            assert.ok(waiting,"the verified reset waits for the shared budget");
            for(const response of await Promise.all(ordinaryRequests)) {
              assert.equal(response.status,429);
              assert.deepEqual(await response.json(),{error:"Password reset is busy. Wait a moment and try again."});
            }
            assert.equal(protocol.accountRequests.length,attempts);
          } finally {
            await resetFixture.query("ROLLBACK");
          }
          assert.deepEqual(await (await verifiedReset).json(),{requested:true});
          assert.equal(protocol.accountRequests.length,attempts+1);
        }
        await fresh.goto(origin);
        await fresh.getByRole("button",{name:"Forgot password?"}).click();
        await fresh.getByLabel("Email address").fill(ownerEmail);
        await fresh.getByRole("button",{name:"Request reset link"}).click();
        await fresh.getByRole("status").filter({hasText:"a reset link has been requested"}).waitFor();
        assert.equal(protocol.accountRequests.length,attempts+(resetFixture ? 2 : 1));
        reset=actionUrl(findMail(protocol.messages,"Reset",ownerEmail),origin);
      } finally {
        if (resetFixture) {
          try { await resetFixture.query("DELETE FROM auth_rates WHERE starts_with(rate_key,$1)",[reservedPrefix]); }
          finally { await resetFixture.end(); }
        }
      }
      await fresh.goto(reset);
      await fresh.getByLabel(/^New password/).fill(password+"-changed");
      await fresh.getByRole("button",{name:"Reset password",exact:true}).click();
      await fresh.getByRole("heading",{name:"Password changed"}).waitFor();
      await fresh.goto(reset);
      await fresh.getByLabel(/^New password/).fill(password+"-invalid");
      await fresh.getByRole("button",{name:"Reset password",exact:true}).click();
      await expect(fresh.getByRole("alert").filter({hasText:/unavailable or expired/})).toBeVisible();
      const refreshedOwner=await native.tokenFor(ownerEmail,password+"-changed");

      await freshContext.close();
      await outsidePage.getByLabel("Workspace name").fill("Juniper Ledger Studio");
      await outsidePage.getByRole("button",{name:"Create workspace",exact:true}).click();
      await outsidePage.getByRole("heading",{name:"Open Balance workspace"}).waitFor();
      assert.equal((await call(invoiceUrl,outsider)).status,404);
      assert.equal((await call(invoiceUrl+"/pdf",outsider)).status,404);
      assert.equal((await call(workspace+"/export/payments",outsider)).status,404);
      await outsideContext.close();

      const inviteOutside = await call(workspace+"/team",refreshedOwner,"POST",{email:outsiderEmail});
      assert.equal(inviteOutside.status,200);
      const expiring = actionUrl(findMail(protocol.messages,"Join ",outsiderEmail),origin);
      if (databaseUrl) {
        const fixtureDb=new pg.Client({connectionString:databaseUrl});
        await fixtureDb.connect();
        try { await fixtureDb.query("update invites set expires_at=now()-interval '1 second' where workspace_id=$1 and email=$2",
          [membership.workspaces[0].id,outsiderEmail]); }
        finally { await fixtureDb.end(); }
        assert.equal((await call("/accept-invite",outsider,"POST",{
          token:new URLSearchParams(new URL(expiring).hash.slice(1)).get("invite"),
        })).status,404);
      }
      const earlier = protocol.messages.length;
      const missingEmail = await call("/reset",null,"POST",{email:billingEmail});
      assert.deepEqual(await missingEmail.json(),{requested:true});
      assert.equal(protocol.messages.length,earlier);

      const list=await call(workspace,refreshedOwner).then(res=>res.json());
      const customer=list.customers.find(row=>row.name===customerName);
      const newDraft={key:randomUUID(),customerId:customer.id,issueDate:dates(0),dueDate:dates(10),currency:"KWD",
        lines:[{description:"Regional review",unitPrice:"4.125",quantity:"2"}],notes:"Exact three-decimal fixture"};
      const badPrice={...newDraft,key:randomUUID(),currency:"USD"};
      assert.equal((await call(workspace+"/invoices",financeToken,"POST",badPrice)).status,400);
      const badDate={...newDraft,key:randomUUID(),dueDate:dates(-1)};
      assert.equal((await call(workspace+"/invoices",financeToken,"POST",badDate)).status,400);
      const creates=await Promise.all([call(workspace+"/invoices",refreshedOwner,"POST",newDraft),
        call(workspace+"/invoices",financeToken,"POST",newDraft)]);
      assert.deepEqual(creates.map(res=>res.status),[200,200]);
      const results=await Promise.all(creates.map(res=>res.json()));
      assert.equal(results[0].id,results[1].id);
      const uri=workspace+"/invoices/"+results[0].id;
      assert.equal((await call(uri,financeToken,"PATCH",{...newDraft,version:1,notes:"Edited amount and memo"})).status,200);
      assert.equal((await call(uri,financeToken,"PATCH",{...newDraft,version:1,notes:"Stale update"})).status,409);
      const edited=(await call(uri,financeToken).then(res=>res.json())).invoice;
      assert.equal(edited.notes,"Edited amount and memo");
      assert.equal(edited.total_minor,"8250");
      protocol.fail("rejected");
      const issueData={version:edited.version,recipient:billingEmail};
      const issuance=await Promise.all([call(uri+"/issue",refreshedOwner,"POST",issueData),call(uri+"/issue",financeToken,"POST",issueData)]);
      assert.deepEqual(issuance.map(res=>res.status),[200,200]);
      const failed=(await call(uri,refreshedOwner).then(res=>res.json())).invoice;
      assert.equal(failed.delivery,"rejected");
      const recovered=(await call(uri+"/retry",refreshedOwner,"POST").then(res=>res.json())).invoice;
      assert.equal(recovered.delivery,"accepted");
      assert.equal(failed.number,recovered.number);
      assert.notEqual(failed.number,sent.number);

      const lost=(await call(workspace+"/invoices",refreshedOwner,"POST",{...newDraft,key:randomUUID()}).then(res=>res.json())).id;
      const lostUri=workspace+"/invoices/"+lost;
      protocol.fail("unknown");
      await call(lostUri+"/issue",refreshedOwner,"POST",{version:1,recipient:billingEmail});
      const uncertain=(await call(lostUri,refreshedOwner).then(res=>res.json())).invoice;
      assert.equal(uncertain.delivery,"unknown");
      assert.equal((await call(lostUri+"/retry",refreshedOwner,"POST")).status,409);
      await Promise.all([call(lostUri+"/issue",refreshedOwner,"POST",{version:1,recipient:billingEmail}),tick()]);
      const lostMessages=protocol.messages.filter(mail=>mail.Content.Simple.Subject.Data.startsWith("Invoice INV-"+String(uncertain.number).padStart(5,"0")));
      assert.equal(lostMessages.length,1);

      const stressCustomer=(await call(workspace+"/customers",refreshedOwner,"POST",{
        name:longCustomer,billingEmail,billingAddress:"Tokyo, Japan",
      }).then(res=>res.json())).id;
      const stressInvoice=(await call(workspace+"/invoices",refreshedOwner,"POST",{
        ...newDraft,customerId:stressCustomer,key:randomUUID(),
      }).then(res=>res.json())).id;
      const stress=(await call(workspace+"/invoices/"+stressInvoice+"/issue",refreshedOwner,"POST",{...issueData,version:1}).then(res=>res.json())).invoice;
      assert.equal(stress.delivery,"accepted");
      const stressed=findMail(protocol.messages,"Invoice INV-"+String(stress.number).padStart(5,"0"),billingEmail);
      assert.ok(stressed.Content.Simple.Body.Text.Data.includes(longCustomer));
      assert.ok(stressed.Content.Simple.Body.Html.Data.includes("&lt;Finance &amp; Operations&gt;"));

      const blocked=(await call(workspace+"/customers",refreshedOwner,"POST",{name:"Reserved mail fixture",billingEmail:"unapproved@example.test",billingAddress:""}).then(res=>res.json())).id;
      const blockedDraft=(await call(workspace+"/invoices",refreshedOwner,"POST",{...newDraft,customerId:blocked,key:randomUUID()}).then(res=>res.json())).id;
      assert.equal((await call(workspace+"/invoices/"+blockedDraft+"/issue",refreshedOwner,"POST",{version:1,recipient:"unapproved@example.test"})).status,422);
      assert.equal((await call(workspace+"/invoices/"+blockedDraft,refreshedOwner).then(res=>res.json())).invoice.number,null);
      assert.ok(databaseUrl,"A disposable PostgreSQL database is required for mail-budget verification.");
      await verifyMailBudgets(membership.workspaces[0].id,refreshedOwner,financeToken,outsider);
      const team=await call(workspace+"/team",refreshedOwner).then(res=>res.json());
      const member=team.members.find(row=>row.email===financeEmail);
      assert.equal((await call(workspace+"/team/"+member.uid,refreshedOwner,"DELETE")).status,200);
      assert.equal((await call(invoiceUrl+"/pdf",financeToken)).status,404);
      if(databaseUrl&&recoveryProofCookie){
        const fixtureDb=new pg.Client({connectionString:databaseUrl});
        await fixtureDb.connect();
        const prefix="reset-budget:removed-member-fixture:"+randomUUID()+":";
        try{
          await fixtureDb.query("UPDATE auth_rates SET requested_at=statement_timestamp()-interval '3 minutes'");
          await fixtureDb.query(`INSERT INTO auth_rates(rate_key,requested_at)
            SELECT $1 || tick, statement_timestamp() FROM generate_series(1,24) tick`,[prefix]);
          const since=protocol.accountRequests.length;
          const fromProof=email=>fetch(origin+"/api/app/reset",{
            method:"POST",headers:{"content-type":"application/json",cookie:recoveryProofCookie},body:JSON.stringify({email}),
          });
          assert.deepEqual(await (await fromProof(financeEmail)).json(),{requested:true});
          assert.equal(protocol.accountRequests.length,since);
          assert.deepEqual(await (await fromProof(ownerEmail)).json(),{requested:true});
          assert.deepEqual(protocol.accountRequests.slice(since),[{purpose:"reset",email:ownerEmail}]);
          await fixtureDb.query("DELETE FROM auth_rates WHERE starts_with(rate_key,$1)",[prefix]);
          assert.deepEqual(await (await fromProof(financeEmail)).json(),{requested:true});
          assert.deepEqual(protocol.accountRequests.slice(since+1),[{purpose:"reset",email:financeEmail}]);
        }finally{
          try{await fixtureDb.query("DELETE FROM auth_rates WHERE starts_with(rate_key,$1)",[prefix]);}
          finally{await fixtureDb.end();}
        }
      }
      assert.deepEqual(errors,[]);
      await saveEmailCaptures(browser,protocol.messages,origin,email,stressed);
    } catch (error) {
      if (captures) {
        await owner.screenshot({path:join(captures,"failed-owner.png"),fullPage:true}).catch(() => {});
        await finance.screenshot({path:join(captures,"failed-finance.png"),fullPage:true}).catch(() => {});
      }
      throw error;
    } finally {
      await ownerContext.close();
      await financeContext.close();
      if (captures) {
        const paths={owner:await owner.video()?.path(),finance:await finance.video()?.path(),timeline};
        await writeFile(join(captures,"video-paths.json"),JSON.stringify(paths,null,2)+"\n");
      }
      await browser.close();
    }
  }

  return {environment,verify,close:async()=>{ await protocol.close();await native.close(); }};
}
