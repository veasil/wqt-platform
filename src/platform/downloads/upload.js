import multer from 'multer';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DOWNLOAD_MAX_FILE_BYTES } from '../../../shared/browser/download-categories.js';

// Scope capacity to the download publisher, without changing other upload routes.
export function createDownloadUpload({ limit = DOWNLOAD_MAX_FILE_BYTES, directory = tmpdir() } = {}) {
  let active = false;
  const storage = {
    _handleFile(req, file, done) {
      const target = path.join(req.downloadTempDir, crypto.randomUUID());
      const output = createWriteStream(target, { flags: 'wx', mode: 0o600 });
      let sourceFailed = false;
      const abort = () => file.stream.destroy(new Error('Upload aborted'));
      req.once('aborted', abort);
      // Multer handles source errors itself and decrements its pending counter.
      file.stream.once('error', () => { sourceFailed = true; output.destroy(); });
      output.once('error', error => { if (!sourceFailed) done(error); });
      output.once('finish', () => done(null, { path: target, size: output.bytesWritten }));
      output.once('close', () => req.removeListener('aborted', abort));
      file.stream.pipe(output);
    },
    _removeFile(_req, file, done) {
      unlink(file.path).then(() => done(), error => done(error.code === 'ENOENT' ? undefined : error));
    },
  };
  return {
    single(field) {
      const parse = multer({ storage, limits: { fileSize: limit, files: 1, fields: 5, fieldSize: 1024, parts: 7 } }).single(field);
      return function multerMiddleware(req, res, next) {
        if (active) return res.status(429).set('Retry-After', '10').json({ error: '已有资料正在上传，请稍后重试' });
        active = true;
        let temp, done = false, responseClosed = false, parsingDone = false, workDone = true;
        const cleanup = async () => {
          if (done || !parsingDone || !responseClosed || !workDone) return;
          done = true;
          try { if (temp) await rm(temp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
          catch (error) { console.error('Download temporary upload cleanup failed', temp, error.message); }
          finally { active = false; }
        };
        const close = () => { responseClosed = true; void cleanup(); };
        req.downloadUploadDone = () => { workDone = true; void cleanup(); };
        res.once('finish', close);res.once('close', close);
        mkdtemp(path.join(directory, 'wqt-download-')).then(folder => {
          temp = folder;req.downloadTempDir = folder;
          if (req.aborted || res.destroyed) { parsingDone = true;responseClosed = true;void cleanup();return; }
          parse(req, res, error => {
            parsingDone = true;
            if (req.aborted || res.destroyed) { responseClosed = true;void cleanup();return; }
            workDone = !!error;
            next(error);
          });
        }).catch(error => { parsingDone = true;responseClosed = true;void cleanup();next(error); });
      };
    },
  };
}
