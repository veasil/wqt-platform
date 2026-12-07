import { DOWNLOAD_MAX_FILE_BYTES } from '/shared/browser/download-categories.js';

const types = { png: ['image', 'image/png'], jpg: ['image', 'image/jpeg'], jpeg: ['image', 'image/jpeg'], pdf: ['pdf', 'application/pdf'], mp4: ['video', 'video/mp4'] };
const extension = name => String(name || '').split('.').pop().toLowerCase();
export const previewKind = filename => types[extension(filename)]?.[0] || null;
let activeClose = null;

function matchesSignature(bytes, ext) {
  if (ext === 'png') return [137,80,78,71,13,10,26,10].every((value, i) => bytes[i] === value);
  if (ext === 'jpg' || ext === 'jpeg') return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  if (ext === 'pdf') return new TextDecoder().decode(bytes.slice(0, 5)) === '%PDF-';
  return bytes.length >= 12 && new TextDecoder().decode(bytes.slice(4, 8)) === 'ftyp';
}

export function openDownloadPreview(row, trigger, onDownload) {
  const kind = previewKind(row.filename);
  if (!kind) return;
  activeClose?.();
  const dialog = document.createElement('dialog');
  dialog.className = 'download-preview';
  dialog.setAttribute('aria-labelledby', 'download-preview-title');
  dialog.innerHTML = `<header class="download-preview-heading"><div><p>资料预览</p><h2 id="download-preview-title"></h2></div><button type="button" class="button download-preview-close" aria-label="关闭预览" autofocus>✕</button></header>
    <div class="download-preview-body" aria-busy="true"></div>
    <footer class="download-preview-footer"><p class="download-preview-status" role="status" aria-live="polite"></p><button type="button" class="button download-action" data-preview-download>下载文件 ↓</button></footer>`;
  dialog.querySelector('h2').textContent = row.title;
  const body = dialog.querySelector('.download-preview-body');
  body.dataset.kind = kind;
  const status = dialog.querySelector('.download-preview-status');
  const downloadButton = dialog.querySelector('[data-preview-download]');
  let controller, objectUrl, fileBlob, disposed = false;
  const clearMedia = () => {
    const video = body.querySelector('video');
    if (video) { video.pause(); video.removeAttribute('src'); video.load(); }
    body.replaceChildren();
    if (objectUrl) { URL.revokeObjectURL(objectUrl); objectUrl = null; }
    fileBlob = null;
  };
  const close = () => {
    if (disposed) return;
    disposed = true; controller?.abort(); clearMedia();
    if (dialog.open) dialog.close();
    dialog.remove();
    if (activeClose === close) activeClose = null;
    if (trigger?.isConnected) trigger.focus({ preventScroll: true });
  };
  activeClose = close;
  dialog.querySelector('.download-preview-close').onclick = close;
  dialog.addEventListener('cancel', event => { event.preventDefault(); close(); });
  dialog.addEventListener('close', close);
  downloadButton.onclick = () => onDownload?.(fileBlob);
  document.body.append(dialog); dialog.showModal();

  async function load() {
    controller?.abort(); clearMedia();
    const attempt = new AbortController(); controller = attempt;
    const isCurrent = () => !disposed && controller === attempt;
    downloadButton.disabled = true;
    body.setAttribute('aria-busy', 'true');
    body.innerHTML = '<div class="download-preview-message"><span class="download-preview-symbol" aria-hidden="true">↓</span><h3>正在准备预览</h3><p></p><progress aria-label="预览加载进度"></progress></div>';
    body.querySelector('p').textContent = kind === 'video' ? '视频接收完成后即可播放，关闭可取消。' : '接收完成后将在这里显示。';
    status.textContent = '正在连接…';
    const progress = body.querySelector('progress');
    try {
      const response = await fetch('/api/downloads/' + encodeURIComponent(row.id) + '/file', { headers: { Authorization: 'Bearer ' + localStorage.getItem('WQT_AUTH_TOKEN') }, cache: 'no-store', signal: attempt.signal });
      if (!response.ok) { const error = await response.json().catch(() => ({})); throw new Error(error.error || '预览加载失败，请重试'); }
      const total = Number(response.headers.get('content-length')) || 0;
      if (total > DOWNLOAD_MAX_FILE_BYTES) throw new Error('文件过大，请下载后查看');
      let received = 0;
      const chunks = [], reader = response.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (!isCurrent()) { await reader.cancel(); return; }
        if (done) break;
        received += value.byteLength;
        if (received > DOWNLOAD_MAX_FILE_BYTES) { await reader.cancel(); throw new Error('文件过大，请下载后查看'); }
        chunks.push(value);
        if (total) { progress.max = total; progress.value = received; }
        status.textContent = `已接收 ${(received / 1048576).toFixed(1)} MB${total ? ' / ' + (total / 1048576).toFixed(1) + ' MB' : ''}`;
      }
      if (!isCurrent()) return;
      const ext = extension(row.filename), blob = new Blob(chunks, { type: types[ext][1] });
      const signature = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
      if (!isCurrent()) return;
      if (!matchesSignature(signature, ext)) throw new Error('文件内容与格式不符，无法预览');
      fileBlob = blob;
      if (kind === 'pdf') {
        const { mountPdfPreview } = await import('./download-pdf-preview.js');
        if (!isCurrent()) return;
        await mountPdfPreview(blob, body, attempt.signal);
        if (isCurrent()) status.textContent = 'PDF · 可翻页、放大查看';
        return;
      }
      objectUrl = URL.createObjectURL(blob);
      const media = document.createElement(kind === 'image' ? 'img' : 'video');
      const mediaError = () => { if (isCurrent()) showError('浏览器无法显示此文件，请重试或下载后查看'); };
      media.addEventListener('error', mediaError, { once: true });
      if (kind === 'image') media.alt = row.title;
      if (kind === 'video') { media.controls = true; media.playsInline = true; media.preload = 'metadata'; }
      media.src = objectUrl;
      body.replaceChildren(media);
      status.textContent = kind === 'video' ? 'MP4 · 点击播放，关闭即停止。' : '图片 · 已按窗口适配';
    } catch (error) {
      if (isCurrent() && error.name !== 'AbortError') { attempt.abort(); showError(error.message || '预览加载失败，请重试'); }
    } finally { if (isCurrent()) { body.setAttribute('aria-busy', 'false'); downloadButton.disabled = false; } }
  }
  function showError(message) {
    clearMedia(); body.setAttribute('aria-busy', 'false');
    body.innerHTML = '<div class="download-preview-message"><span class="download-preview-symbol" aria-hidden="true">!</span><h3>暂时无法预览</h3><p></p><button type="button" class="button" data-preview-retry>重新加载</button></div>';
    body.querySelector('p').textContent = message;
    body.querySelector('[data-preview-retry]').onclick = load;
    status.textContent = '也可以下载文件，在本机打开。';
  }
  void load();
}
