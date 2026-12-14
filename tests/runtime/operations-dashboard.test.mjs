import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { operationsDashboard, registerOperationsDashboardRoutes } from "../../src/platform/operations/dashboard.js";

async function snapshotFile(value) {
  const dir = await mkdtemp(join(tmpdir(), "wqt-operations-"));
  const file = join(dir, "summary.json");
  await writeFile(file, JSON.stringify(value));
  return { file, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

const base = {
  generatedAt: 1_000_000,
  samples: [
    { time: 999_900, brand: { ok: true, ms: 100 }, scoring: { ok: true, ms: 200 }, admin: { ok: false, ms: 300 } },
    { time: 999_900, brand: { ok: false, ms: 999 }, scoring: { ok: true, ms: 250 }, admin: { ok: true, ms: 400 } },
    { time: 1_000_200, brand: { ok: true, ms: 1_000_000 }, scoring: { ok: true, ms: 400 }, admin: { ok: true, ms: 500 } },
  ],
  servers: [
    { id: "origin", time: 999_900, cpuPct: 20, memoryPct: 30, diskPct: 40, diskFreeMb: 50, memoryFreeMb: 60, expiresAt: 2_000_000, healthy: true },
    { id: "origin", time: 999_900, cpuPct: 21, memoryPct: 31, diskPct: 41, diskFreeMb: 51, memoryFreeMb: 61, expiresAt: 2_000_001, healthy: true },
    { id: "probe", time: 1_000_100, cpuPct: 101, memoryPct: 20, healthy: true },
    { id: "unknown", time: 1_000_000, healthy: true },
  ],
  backup: { at: 999_800, bytes: 12 },
  certificateExpiresAt: 2_000_000,
};

test("operations aggregation uses fixed windows, last duplicate and excludes future records", async () => {
  const fixture = await snapshotFile(base);
  process.env.WQT_OPS_SNAPSHOT = fixture.file;
  try {
    const result = await operationsDashboard("24h", 1_000_000);
    assert.equal(result.window, "24h");
    assert.equal(result.sites[0].observed, 1);
    assert.equal(result.sites[0].ok, false);
    assert.equal(result.sites[0].p95Ms, null);
    assert.equal(result.sites[0].stale, false);
    assert.equal(result.sites[0].expected, 288);
    assert.equal(result.servers[0].cpuPct, 21);
    assert.equal(result.servers[1].cpuPct, null);
    assert.equal(result.servers[1].healthy, null);
  } finally {
    delete process.env.WQT_OPS_SNAPSHOT;
    await fixture.cleanup();
  }
});

test("unknown, missing, expired and future data never claims health", async () => {
  const fixture = await snapshotFile({
    generatedAt: 1_000_001,
    samples: [{ time: 1_000_001, brand: { ok: true, ms: 1 } }],
    servers: [{ id: "origin", time: 1_000_001, healthy: true }],
  });
  process.env.WQT_OPS_SNAPSHOT = fixture.file;
  try {
    const result = await operationsDashboard("1h", 1_000_000);
    assert.equal(result.stale, true);
    assert.equal(result.sites[0].observed, 0);
    assert.equal(result.sites[0].ok, null);
    assert.equal(result.sites[0].stale, true);
    assert.equal(result.servers[0].stale, true);
    assert.equal(result.servers[0].healthy, null);
    assert.equal(result.servers[0].cpuPct, null);
    assert.equal(result.servers[1].stale, true);
  } finally {
    delete process.env.WQT_OPS_SNAPSHOT;
    await fixture.cleanup();
  }
});

test("window accepts only own properties and rejects arrays/duplicates", async () => {
  const fixture = await snapshotFile({ generatedAt: 1, samples: [], servers: [] });
  process.env.WQT_OPS_SNAPSHOT = fixture.file;
  try {
    for (const value of ["constructor", "__proto__", [], "1h\u0000"]) {
      await assert.rejects(() => operationsDashboard(value, 1), (error) => error.status === 400);
    }
    const result = await operationsDashboard("7d", 1);
    assert.equal(result.sites[0].buckets.length, 28);
  } finally {
    delete process.env.WQT_OPS_SNAPSHOT;
    await fixture.cleanup();
  }
});

test("route applies no-store to anonymous, forbidden, revoked and successful responses", async () => {
  let route;
  const app = { get(_path, ...handlers) { route = handlers; } };
  let revoked = false;
  let forbidden = false;
  const authenticate = (_req, res, next) => revoked ? res.status(401).json({ error: "未登录" }) : next();
  const authorize = (_req, res, next) => forbidden ? res.status(403).json({ error: "无权限" }) : next();
  registerOperationsDashboardRoutes(app, () => true, { authenticate, authorize });
  const invoke = async () => {
    let finish;
    const completed = new Promise((resolve) => { finish = resolve; });
    const response = { headers: {}, statusCode: 200, set(name, value) { this.headers[name] = value; return this; }, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; finish(); return this; } };
    const req = { query: { window: "24h" } };
    let index = 0;
    await new Promise((resolve, reject) => {
      const next = (error) => { if (error) reject(error); else run(); };
      const run = () => {
        if (index >= route.length) return resolve();
        const handler = route[index++];
        Promise.resolve(handler(req, response, next)).then(() => {
          if (index >= route.length && response.body !== undefined) resolve();
        }).catch(reject);
      };
      run();
      completed.then(resolve, reject);
    });
    return response;
  };
  const fixture = await snapshotFile({ generatedAt: 1, samples: [], servers: [] });
  process.env.WQT_OPS_SNAPSHOT = fixture.file;
  try {
    let response = await invoke();
    assert.equal(response.headers["Cache-Control"], "no-store");
    assert.equal(response.statusCode, 200);
    forbidden = true;
    response = await invoke();
    assert.equal(response.statusCode, 403);
    assert.equal(response.headers["Cache-Control"], "no-store");
    forbidden = false;
    revoked = true;
    response = await invoke();
    assert.equal(response.statusCode, 401);
    assert.equal(response.headers["Cache-Control"], "no-store");
  } finally {
    delete process.env.WQT_OPS_SNAPSHOT;
    await fixture.cleanup();
  }
});

test("retries, first period, partial current period and missing buckets", async () => {
  const now = 1_000_000;
  const fixture = await snapshotFile({ generatedAt: now, servers: [], samples: [
    null, { time: 999900 - 287 * 300, brand: {ok:false, ms:12} },
    { time: 999950, brand: {ok:true, ms:52} },
    { time: 999920, brand: {ok:false, ms:90} },
    { time: now + 1, brand: {ok:false, ms:123} },
  ] });
  process.env.WQT_OPS_SNAPSHOT = fixture.file;
  try {
    const [site] = (await operationsDashboard("24h", now)).sites;
    assert.equal(site.observed, 2);
    assert.equal(site.ok, true);
    assert.equal(site.availability, 50);
    assert.equal(site.p95Ms, 52);
    assert.equal(site.buckets[0].availability, 0);
    assert.equal(site.buckets[1].availability, null);
    assert.equal(site.buckets.at(-1).availability, 100);
  } finally {
    delete process.env.WQT_OPS_SNAPSHOT;
    await fixture.cleanup();
  }
});
