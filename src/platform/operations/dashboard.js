import { readFile, stat } from "node:fs/promises";

const SNAPSHOT_PATH = "/var/lib/wqt-dashboard/summary.json";
const MAX_BYTES = 4 * 1024 * 1024;
const PERIOD = 5 * 60;
const WINDOWS = {
  "1h": { seconds: 60 * 60, buckets: 12 },
  "24h": { seconds: 24 * 60 * 60, buckets: 24 },
  "7d": { seconds: 7 * 24 * 60 * 60, buckets: 28 },
};
const SITE_IDS = ["brand", "scoring", "admin"];
const SERVER_IDS = ["origin", "probe"];

const defaultAuthenticate = (req, res, next) => import("../../middleware/auth.js").then(({ authMiddleware }) => authMiddleware(req, res, next));
const defaultAuthorize = (req, res, next) => import("../../middleware/rbac.js").then(({ requireRole }) => requireRole("boss")(req, res, next));

function failure(message = "运维数据暂不可用") {
  const error = new Error(message);
  error.status = 503;
  return error;
}

function integer(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function finitePercent(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100
    ? value
    : null;
}

function finiteNonNegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function readSiteCheck(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.ok !== "boolean") return null;
  const ms = finiteNonNegative(value.ms);
  return ms === null ? null : { ok: value.ok, ms };
}

function siteSamples(samples, id, now) {
  const checks = new Map();
  for (const sample of samples) {
    if (!integer(sample?.time) || sample.time > now) continue;
    const check = readSiteCheck(sample[id]);
    const key = Math.floor(sample.time / PERIOD);
    if (check && (checks.get(key)?.[0] ?? -1) <= sample.time) checks.set(key, [sample.time, check]);
  }
  return [...checks.values()].sort((a, b) => a[0] - b[0]);
}

function percentile(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)];
}

function makeBuckets(entries, current, window) {
  const bucketSeconds = window.seconds / window.buckets;
  const first = current - window.seconds + PERIOD;
  return Array.from({ length: window.buckets }, (_, index) => {
    const at = first + index * bucketSeconds;
    const end = at + bucketSeconds;
    const checks = entries.filter(([time]) => time >= at && time < end);
    const successful = checks.filter(([, check]) => check.ok).map(([, check]) => check.ms);
    return {
      at,
      availability: checks.length ? (successful.length / checks.length) * 100 : null,
      p95Ms: percentile(successful),
      observed: checks.length,
      expected: bucketSeconds / PERIOD,
    };
  });
}

function makeSite(entries, now, current, window) {
  const start = current - window.seconds + PERIOD;
  const visible = entries.filter(([time]) => time >= start && time <= now);
  const successful = visible.filter(([, check]) => check.ok).map(([, check]) => check.ms);
  const lastAt = visible.length ? visible[visible.length - 1][0] : null;
  return {
    id: entries.id,
    lastAt,
    ok: visible.length ? visible.at(-1)[1].ok : null,
    stale: lastAt === null || now - lastAt > 11 * 60,
    availability: visible.length ? (successful.length / visible.length) * 100 : null,
    p95Ms: percentile(successful),
    observed: visible.length,
    expected: window.seconds / PERIOD,
    coverage: (visible.length / (window.seconds / PERIOD)) * 100,
    buckets: makeBuckets(visible, current, window),
  };
}

function normalizeServerRows(rows, now) {
  const latest = new Map();
  for (const row of rows) {
    if (!row || typeof row !== "object" || !SERVER_IDS.includes(row.id) || !integer(row.time)) continue;
    latest.set(`${row.id}:${row.time}`, row);
  }
  const selected = new Map();
  for (const row of latest.values()) {
    const previous = selected.get(row.id);
    if (!previous || row.time >= previous.time) selected.set(row.id, row);
  }
  return SERVER_IDS.map((id) => {
    const row = selected.get(id);
    if (!row) return { id, time: null, stale: true, cpuPct: null, memoryPct: null, diskPct: null, diskFreeMb: null, memoryFreeMb: null, expiresAt: null, healthy: null };
    const future = row.time > now;
    return {
      id,
      time: row.time,
      stale: future || now - row.time > 6 * 60,
      cpuPct: finitePercent(row.cpuPct),
      memoryPct: finitePercent(row.memoryPct),
      diskPct: finitePercent(row.diskPct),
      diskFreeMb: finiteNonNegative(row.diskFreeMb),
      memoryFreeMb: finiteNonNegative(row.memoryFreeMb),
      expiresAt: integer(row.expiresAt) ? row.expiresAt : null,
      healthy: !future && typeof row.healthy === "boolean" ? row.healthy : null,
    };
  });
}

async function loadSnapshot() {
  const file = process.env.WQT_OPS_SNAPSHOT || SNAPSHOT_PATH;
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > MAX_BYTES) throw failure();
    const data = await readFile(file);
    if (data.byteLength > MAX_BYTES) throw failure();
    const value = JSON.parse(data.toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value) || !integer(value.generatedAt) || !Array.isArray(value.samples) || !Array.isArray(value.servers)) throw failure();
    return value;
  } catch (error) {
    if (error?.status === 503) throw error;
    throw failure();
  }
}

export async function operationsDashboard(windowName = "24h", now = Math.floor(Date.now() / 1000)) {
  const window = typeof windowName === "string" && Object.hasOwn(WINDOWS, windowName)
    ? WINDOWS[windowName]
    : null;
  if (!window) {
    const error = new Error("时间窗口不正确");
    error.status = 400;
    throw error;
  }
  const snapshot = await loadSnapshot();
  const current = Math.floor(now / PERIOD) * PERIOD;
  const sites = SITE_IDS.map((id) => {
    const entries = siteSamples(snapshot.samples, id, now);
    entries.id = id;
    return makeSite(entries, now, current, window);
  });
  return {
    now,
    generatedAt: snapshot.generatedAt,
    window: windowName,
    stale: snapshot.generatedAt > now || now - snapshot.generatedAt > 6 * 60,
    sites,
    servers: normalizeServerRows(snapshot.servers, now),
    backup: snapshot.backup && typeof snapshot.backup === "object"
      ? { at: integer(snapshot.backup.at) ? snapshot.backup.at : null, bytes: finiteNonNegative(snapshot.backup.bytes) }
      : { at: null, bytes: null },
    certificateExpiresAt: integer(snapshot.certificateExpiresAt) ? snapshot.certificateExpiresAt : null,
  };
}

export function registerOperationsDashboardRoutes(app, accountModelEnabled, dependencies = {}) {
  const authenticate = dependencies.authenticate || defaultAuthenticate;
  const authorize = dependencies.authorize || defaultAuthorize;
  const wrap = (middleware) => (req, res, next) => Promise.resolve(middleware(req, res, next)).catch(next);
  app.get(
    "/api/admin/operations",
    (req, res, next) => {
      res.set("Cache-Control", "no-store");
      next();
    },
    (req, res, next) => accountModelEnabled() ? next() : res.status(404).json({ error: "接口不存在" }),
    wrap(authenticate),
    wrap(authorize),
    async (req, res, next) => {
      try {
        res.json(await operationsDashboard(req.query.window || "24h"));
      } catch (error) {
        next(error);
      }
    },
  );
}
