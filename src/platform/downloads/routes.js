import { accountActor } from "../accounts/context.js";
import { TextDecoder } from "node:util";
import crypto from "node:crypto";
import path from "node:path";
import { createReadStream } from 'node:fs';
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { dbAll, dbGet, dbRun, withTransaction } from "../../db.js";
import { authMiddleware } from "../../middleware/auth.js";
import { requireRole } from "../../middleware/rbac.js";
import { DOWNLOAD_CATEGORIES, DOWNLOAD_MAX_FILE_BYTES } from "../../../shared/browser/download-categories.js";
const sessionEndpoint = (handler) => async (req, res, next) => {
  try {
    await handler(req, res);
  } catch (error) {
    next(error);
  } finally {
    req.downloadUploadDone?.();
  }
};
const safeMiddleware = (handler) => (req, res, next) =>
  Promise.resolve(handler(req, res, next)).catch(next);

export function isDownloadCenterObject(name) {
  if (typeof name !== "string") return false;
  return path.posix
    .normalize("/" + name.replaceAll("\\", "/"))
    .slice(1)
    .startsWith("download-center/");
}

function downloadFilename(original) {
  let filename = original;
  // Multipart parsers default to latin1 for filename parameters sent as UTF-8.
  if ([...filename].every((char) => char.charCodeAt(0) <= 255)) {
    try {
      filename = new TextDecoder("utf-8", { fatal: true }).decode(
        Buffer.from(filename, "latin1"),
      );
    } catch {
      /* Preserve filenames that were actually encoded as latin1. */
    }
  }
  return (
    filename.replace(/[\\/\r\n\x00-\x1f]/g, "_").slice(0, 180) ||
    "materials.zip"
  );
}

export function hasDownloadEntitlement(req, now = Date.now()) {
  if (req.actor) return req.account?.paid_valid === true;
  return (
    req.accountValidity?.valid === true &&
    req.accountValidity.until != null &&
    req.accountValidity.until > now
  );
}

export function registerDownloadRoutes(
  app,
  {
    ossClient,
    upload,
    authenticate = safeMiddleware(authMiddleware),
    boss = safeMiddleware(requireRole("boss")),
    store = {
      all: dbAll,
      get: dbGet,
      run: dbRun,
      transaction: withTransaction,
    },
  } = {},
) {
  const fields = "id,title,version,filename,size,sha256,created_at,material_key,category";
  const latestMaterials = () => store.all(
    `SELECT ${fields} FROM (SELECT DISTINCT ON (material_key) * FROM download_releases ORDER BY material_key,created_at DESC,id DESC) current_materials ORDER BY category,title,material_key`,
  );
  const latest = (id) => store.get(
    `SELECT r.* FROM download_releases r WHERE r.id=? AND NOT EXISTS (SELECT 1 FROM download_releases newer WHERE newer.material_key=r.material_key AND (newer.created_at,newer.id)>(r.created_at,r.id))`,
    [id],
  );
  const audit = (
    req,
    event,
    status,
    run = store.run,
    releaseId = req.params.id || null,
  ) =>
    run(
      `INSERT INTO download_events(id,request_id,release_id,user_id,identity_id,account_id,organization_id,event,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
      [
        crypto.randomUUID(),
        req.downloadRequestId,
        releaseId,
        req.actor ? null : req.user?.uid || null,
        req.actor?.identityId || null,
        req.actor?.accountId || null,
        req.downloadUser?.enterprise_id ??
          req.userRow?.enterprise_id ??
          req.account?.organization_id ??
          null,
        event,
        status,
        Date.now(),
      ],
    );
  const identify = (req, _res, next) => {
    req.downloadRequestId = crypto.randomUUID();
    next();
  };
  // Record auth rejection before returning it, without trusting claims from rejected tokens.
  const guardedAuth = (req, res, next) => {
    const json = res.json.bind(res);
    res.json = function (body) {
      if (res.statusCode < 400) return json(body);
      res.json = json;
      audit(req, "denied", res.statusCode)
        .then(() => json(body))
        .catch(next);
      return res;
    };
    authenticate(req, res, (error) => {
      res.json = json;
      next(error);
    });
  };
  const entitled = async (req, res, next) => {
    try {
      req.downloadUser = req.actor
        ? { enterprise_id: req.account.organization_id }
        : await store.get("SELECT id,enterprise_id FROM users WHERE id=?", [
            req.user.uid,
          ]);
      if (hasDownloadEntitlement(req)) return next();
      await audit(req, "denied", 403);
      res
        .status(403)
        .json({
          error: "下载资料需要有效的付费权益",
          code: "NO_PAID_ENTITLEMENT",
        });
    } catch (error) {
      next(error);
    }
  };
  app.get(
    "/api/downloads",
    identify,
    guardedAuth,
    entitled,
    sessionEndpoint(async (_req, res) => {
      res.set("Cache-Control", "no-store");
      res.json({
        releases: (await latestMaterials()).map(row => Object.fromEntries(fields.split(',').map(key => [key, row[key]]))),
        categories: DOWNLOAD_CATEGORIES,
      });
    }),
  );
  app.get(
    "/api/downloads/:id/file",
    identify,
    guardedAuth,
    entitled,
    sessionEndpoint(async (req, res) => {
      const row = await latest(req.params.id);
      if (!row || row.id !== req.params.id) {
        await audit(req, "unavailable", 404);
        return res
          .status(404)
          .json({ error: "资料已更新或不存在，请刷新下载中心" });
      }
      await audit(req, "requested", 200);
      let stream;
      try {
        if (!ossClient) throw new Error("OSS unavailable");
        ({ stream } = await ossClient.getStream(row.object_key));
        // The response stays private and downloads as an attachment even for HTML uploads.
        res.set("Cache-Control", "private, no-store");
        res.set("Content-Type", "application/octet-stream");
        res.attachment(row.filename);
        res.set("Content-Length", String(row.size));
        let bytes = 0;
        const counter = new Transform({
          transform(chunk, _encoding, done) {
            bytes += chunk.length;
            done(null, chunk);
          },
          flush(done) {
            done(
              bytes === Number(row.size)
                ? null
                : new Error(
                    "Stored file length does not match release metadata",
                  ),
            );
          },
        });
        await pipeline(stream, counter, res);
      } catch (error) {
        stream?.destroy();
        await audit(
          req,
          "failed",
          error.code === "ERR_STREAM_PREMATURE_CLOSE" ? 499 : 502,
        );
        if (res.headersSent) return;
        res.removeHeader("Content-Length");
        res.status(502).json({ error: "文件传输失败，请重试" });
        return;
      }
      // An audit failure after sending is not a file transfer failure.
      // Keep requested unresolved and expose the failure in server logs.
      try {
        await audit(req, "server_sent", 200);
      } catch (error) {
        console.error(
          "Download completion audit failed",
          req.downloadRequestId,
          error.message,
        );
      }
    }),
  );
  app.get(
    "/api/admin/downloads",
    authenticate,
    boss,
    sessionEndpoint(async (_req, res) => {
      res.set("Cache-Control", "no-store");
      res.json({
        materials: await latestMaterials(),
        categories: DOWNLOAD_CATEGORIES,
        releases: await store.all(
          `SELECT ${fields} FROM download_releases ORDER BY created_at DESC,id DESC LIMIT 100`,
        ),
      });
    }),
  );
  app.get(
    "/api/admin/downloads/events",
    authenticate,
    boss,
    sessionEndpoint(async (_req, res) => {
      res.set("Cache-Control", "no-store");
      res.json({
        events: await store.all(
          `SELECT e.*,r.title,r.version FROM download_events e LEFT JOIN download_releases r ON r.id=e.release_id ORDER BY e.created_at DESC,e.id DESC LIMIT 200`,
        ),
      });
    }),
  );
  app.post(
    "/api/admin/downloads",
    identify,
    authenticate,
    boss,
    upload.single("file"),
    sessionEndpoint(async (req, res) => {
      const title = String(req.body?.title || "").trim();
      const version = String(req.body?.version || "").trim();
      const materialKey = String(req.body?.material_key || 'legacy').trim();
      const category = String(req.body?.category || 'legacy').trim();
      const knownCategory = DOWNLOAD_CATEGORIES.some(item => item.id === category);
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/.test(materialKey) ||
          (materialKey === 'legacy' ? category !== 'legacy' : !knownCategory)) {
        return res.status(400).json({ error: '请提供稳定的资料标识与有效分类' });
      }
      if (
        !title ||
        title.length > 120 ||
        !version ||
        version.length > 80 ||
        !req.file?.size
      )
        return res
          .status(400)
          .json({ error: "请提供资料名称、版本和非空文件" });
      if (!ossClient)
        return res.status(503).json({ error: "服务器未配置文件存储" });
      if (req.file.size > DOWNLOAD_MAX_FILE_BYTES) return res.status(413).json({ error: '文件不能超过 256 MiB' });
      const id = crypto.randomUUID();
      const key = `download-center/${id}`;
      const filename = downloadFilename(req.file.originalname);
      const hash = crypto.createHash('sha256');
      if (req.file.path) {
        for await (const chunk of createReadStream(req.file.path)) hash.update(chunk);
      } else hash.update(req.file.buffer);
      const sha256 = hash.digest('hex');
      let uploaded = false;
      let duplicate;
      try {
        await ossClient.put(key, req.file.path || req.file.buffer, {
          headers: { "x-oss-object-acl": "private" },
        });
        uploaded = true;
        await store.transaction(async (tx) => {
          if (
            req.actor &&
            (await accountActor(req.actor, tx.get, { lock: true }))?.role !==
              "boss"
          )
            throw Object.assign(new Error("发布权限已变化"), { status: 403 });
          let createdAt = Date.now();
          if (materialKey !== 'legacy') {
            // Serialize publications of one item, including simultaneous retries.
            await tx.get('SELECT pg_advisory_xact_lock(hashtext(?))', ['download:' + materialKey]);
            const existing = await tx.get('SELECT * FROM download_releases WHERE material_key=? AND version=?', [materialKey, version]);
            if (existing) {
              if (existing.sha256 !== sha256 || Number(existing.size) !== req.file.size || existing.title !== title || existing.filename !== filename || existing.category !== category) {
                throw Object.assign(new Error('该资料版本已发布且内容不同，请使用新版本号'), { status: 409 });
              }
              duplicate = existing.id;
              return;
            }
            const previous = await tx.get('SELECT created_at FROM download_releases WHERE material_key=? ORDER BY created_at DESC,id DESC LIMIT 1', [materialKey]);
            createdAt = Math.max(createdAt, Number(previous?.created_at || 0) + 1);
          }
          await tx.run(
            `INSERT INTO download_releases(id,title,version,filename,object_key,size,sha256,created_at,material_key,category) VALUES(?,?,?,?,?,?,?,?,?,?)`,
            [
              id,
              title,
              version,
              filename,
              key,
              req.file.size,
              sha256,
              createdAt,
              materialKey,
              category,
            ],
          );
          await audit(req, "published", 201, tx.run, id);
        });
        if (duplicate) {
          await ossClient.delete(key).catch(cleanup => console.error('Duplicate upload cleanup failed', id, cleanup.message));
          return res.status(200).json({ ok: true, id: duplicate, duplicate: true });
        }
        res.status(201).json({ ok: true, id });
      } catch (error) {
        // A connection loss during COMMIT can leave a committed row. Only remove
        // the new object when a fresh read proves it is not referenced.
        let unreferenced = false;
        if (uploaded) {
          try {
            const recorded = await store.get('SELECT id FROM download_releases WHERE id=?', [id]);
            unreferenced = !recorded || recorded.id !== id;
          } catch {
            console.error('Download publication outcome unknown; retaining private object', id);
          }
        }
        if (unreferenced)
          await ossClient
            .delete(key)
            .catch((cleanup) =>
              console.error(
                "Download upload cleanup failed",
                id,
                cleanup.message,
              ),
            );
        throw error;
      }
    }),
  );
  // Keep errors in the added APIs JSON without altering legacy routes.
  app.use(
    ["/api/downloads", "/api/admin/downloads"],
    (error, _req, res, next) => {
      if (res.headersSent) return next(error);
      const status =
        error.code === "LIMIT_FILE_SIZE" ? 413 : error.status || 500;
      if (status >= 500)
        console.error("Download center request failed", error.message);
      res
        .status(status)
        .json({
          error:
            status === 413
              ? "文件不能超过 256 MiB"
              : status >= 500
                ? "下载中心暂不可用，请重试"
                : error.message,
        });
    },
  );
}
