import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { registerOperationsDashboardRoutes } from "../../src/platform/operations/dashboard.js";

test("real accounts middleware, signature, live role and binding on HTTP with isolated storage", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ops-access-"));
  process.env.WQT_OPS_SNAPSHOT = join(dir, "snapshot.json");
  process.env.WQT_ACCOUNT_MODEL = "accounts";
  const fake = { role: "boss", bound: true, valid: true };
  globalThis.operationsFixture = fake;
  const hooks = registerHooks({
    load(url, context, next) {
      let source;
      if (url.endsWith("/src/config.js")) source = 'export const config={JWT_SECRET:"unit-test-only",SERVER_ENV:"test"}';
      if (url.endsWith("/src/services/identity-sessions.js")) source = 'export const identitySession=()=>globalThis.operationsFixture.valid';
      if (url.endsWith("/src/db.js")) source = `
        export const dbAll = null, dbRun = null;
        export function dbGet(sql) {
          const f = globalThis.operationsFixture;
          if (sql.includes('FROM identities')) return {id: 1, credential_version: 1};
          if (sql.includes('FROM accounts')) return {id: 2, role: f.role, status:'active',organization_id:3};
          if (sql.includes('FROM account_bindings')) return f.bound ? {id:4} : null;
          throw Error('unexpected query');
        }`;
      return source ? {format:"module",shortCircuit:true,source} : next(url, context);
    },
  });
  const app = express();
  registerOperationsDashboardRoutes(app, () => process.env.WQT_ACCOUNT_MODEL === "accounts");
  app.use((error, req, res, next) => res.sendStatus(error.status || 500));
  const server = app.listen(0, "127.0.0.1");
  t.after(async () => {
    server.close();
    hooks.deregister();
    delete globalThis.operationsFixture;
    delete process.env.WQT_OPS_SNAPSHOT;
    delete process.env.WQT_ACCOUNT_MODEL;
    await rm(dir, { recursive: true, force: true });
  });
  await new Promise(resolve => server.once("listening", resolve));
  const { signIdentityToken } = await import("../../src/platform/accounts/auth.js");
  const token = signIdentityToken({id:1, credential_version:1}, {jti:"unit",expiresAt:Date.now()+60000}, 2);
  async function expect(status, bearer = token) {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/operations`,
      { headers: bearer ? {Authorization:"Bearer "+bearer} : {} });
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.status, status);
    assert.doesNotMatch(await res.text(), /unexpectedField/);
  }
  await expect(401, "");
  await expect(401, token+"bad");
  await expect(503);
  await writeFile(process.env.WQT_OPS_SNAPSHOT, JSON.stringify({generatedAt:1,samples:[],servers:[],unexpectedField:"x"}));
  await expect(200);
  fake.role = "operator";
  await expect(403);
  fake.role = "boss";
  fake.bound = false;
  await expect(403);
  fake.valid = false;
  await expect(401);
  process.env.WQT_ACCOUNT_MODEL = "legacy";
  await expect(404);
});
