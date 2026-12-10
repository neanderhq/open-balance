import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import pg from "pg";
import ts from "typescript";

const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      return nextResolve(new URL("../" + specifier.slice(2) + ".ts", import.meta.url).href, context);
    }
    if (context.parentURL?.endsWith(".ts") && specifier.startsWith("./") && !specifier.endsWith(".ts")) {
      return nextResolve(specifier + ".ts", context);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (!url.endsWith("/server/http.ts")) return nextLoad(url, context);
    // HttpError uses a TypeScript parameter property, which cannot just be stripped.
    return {
      shortCircuit: true,
      format: "module",
      source: ts.transpileModule(readFileSync(new URL(url), "utf8"), {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext },
      }).outputText,
    };
  },
});
const { acceptInvite, revokeInvite } = await import("../server/accounts.ts");
hook.deregister();

test("only the workspace owner can revoke a pending invitation and prevent acceptance", async context => {
  const workspaceId = randomUUID();
  const otherWorkspaceId = randomUUID();
  const inviteId = randomUUID();
  const invitee = { uid: "invitee", email: "invitee@example.test", verified: true };
  const owner = { uid: "owner", email: "owner@example.test", verified: true };
  const finance = { uid: "finance", email: "finance@example.test", verified: true };
  const otherOwner = { uid: "other-owner", email: "other-owner@example.test", verified: true };
  const token = randomBytes(32).toString("base64url");
  const tokenHash = createHash("sha256").update(token).digest();
  const members = [
    { uid: owner.uid, workspaceId, role: "owner" },
    { uid: finance.uid, workspaceId, role: "finance" },
    { uid: otherOwner.uid, workspaceId: otherWorkspaceId, role: "owner" },
  ];
  let revoked = false;
  let delivery = "queued";

  const client = {
    async query(sql, params) {
      if (/^(begin|commit|rollback|set local\b)/.test(sql)) return { rows: [] };
      if (sql.includes("from members m join workspaces")) {
        return { rows: members.filter(member => member.uid === params[0] && member.workspaceId === params[1]) };
      }
      if (sql.startsWith("update invites set revoked_at")) {
        assert.match(sql, /where workspace_id=\$1 and id=\$2 and used_at is null and revoked_at is null and expires_at>now\(\)/);
        if (params[0] !== workspaceId || params[1] !== inviteId || revoked) return { rows: [] };
        revoked = true;
        return { rows: [{ id: inviteId }] };
      }
      if (sql.startsWith("update outbox set state='cancelled'")) {
        const update = /^update outbox set state='cancelled' where workspace_id=\$1 and invite_id=\$2 and state in \(([^)]+)\)$/.exec(sql);
        assert.ok(update, "Cancellation must be scoped to the workspace, invitation and delivery states");
        const cancellableStates = update[1].split(",").map(state => state.trim());
        assert.deepEqual(cancellableStates.sort(), ["'processing'", "'queued'", "'rejected'"]);
        assert.deepEqual(params, [workspaceId, inviteId]);
        if (cancellableStates.includes("'" + delivery + "'")) delivery = "cancelled";
        return { rows: [] };
      }
      if (sql.startsWith("select id,workspace_id,email from invites")) {
        assert.match(sql, /revoked_at is null.*for update$/);
        assert.deepEqual(params, [tokenHash]);
        return { rows: revoked ? [] : [{ id: inviteId, workspace_id: workspaceId, email: invitee.email }] };
      }
      if (sql.startsWith("insert into members")) {
        members.push({ uid: params[1], workspaceId: params[0], role: "finance" });
        return { rows: [] };
      }
      assert.fail("Unexpected query in invitation test");
    },
    release() {},
  };
  const previousDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "postgresql://localhost/invitation_fixture";
  context.after(() => {
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
  });
  context.mock.method(pg.Pool.prototype, "connect", async () => client);

  await assert.rejects(revokeInvite(finance, workspaceId, inviteId), { status: 403 });
  await assert.rejects(revokeInvite(otherOwner, workspaceId, inviteId), { status: 404 });
  await assert.rejects(revokeInvite(otherOwner, otherWorkspaceId, inviteId), { status: 404 });
  assert.equal(revoked, false);
  assert.equal(delivery, "queued");

  for (const [initialDelivery, expectedDelivery] of [
    ["queued", "cancelled"],
    ["processing", "cancelled"],
    ["rejected", "cancelled"],
    ["submitting", "submitting"],
    ["accepted", "accepted"],
    ["unknown", "unknown"],
  ]) {
    revoked = false;
    delivery = initialDelivery;
    assert.deepEqual(await revokeInvite(owner, workspaceId, inviteId), { revoked: true });
    assert.equal(revoked, true);
    assert.equal(delivery, expectedDelivery, `Delivery state after revocation from ${initialDelivery}`);
    await assert.rejects(acceptInvite(invitee, { token }), { status: 404 });
    assert.equal(members.some(member => member.uid === invitee.uid), false);
  }
});
