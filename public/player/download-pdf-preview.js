// Render locally so mobile browsers do not depend on a built-in PDF plugin.
export async function mountPdfPreview(blob, container, signal) {
  const pdfjs = await import('/vendor/pdfjs/pdf.min.mjs');
  if (signal.aborted) return;
  pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs';
  const data = new Uint8Array(await blob.arrayBuffer());
  if (signal.aborted) return;
  const loading = pdfjs.getDocument({ data, cMapUrl: '/vendor/pdfjs/cmaps/', cMapPacked: true, standardFontDataUrl: '/vendor/pdfjs/standard_fonts/', wasmUrl: '/vendor/pdfjs/wasm/', isEvalSupported: false, enableXfa: false });
  let renderTask, observer, sequence = 0;
  const dispose = () => { sequence++; observer?.disconnect(); renderTask?.cancel(); void loading.destroy().catch(() => {}); };
  signal.addEventListener('abort', dispose, { once: true });
  let pdf;
  try { pdf = await loading.promise; }
  catch (error) { dispose(); throw error; }
  if (signal.aborted) return;
  container.innerHTML = '<div class="download-pdf"><div class="download-pdf-toolbar" aria-label="PDF 阅读工具"><button type="button" class="button" data-pdf-prev aria-label="上一页">←</button><span data-pdf-page aria-live="polite"></span><button type="button" class="button" data-pdf-next aria-label="下一页">→</button><span class="download-pdf-divider"></span><button type="button" class="button" data-pdf-zoom-out aria-label="缩小">−</button><button type="button" class="button" data-pdf-zoom-in aria-label="放大">＋</button></div><div class="download-pdf-viewport" tabindex="0" aria-label="PDF 当前页"></div><p class="download-pdf-text"></p></div>';
  const viewport = container.querySelector('.download-pdf-viewport'), label = container.querySelector('[data-pdf-page]');
  let pageNumber = 1, zoom = 1;
  const button = key => container.querySelector('[data-pdf-' + key + ']');
  async function render() {
    const own = ++sequence;
    renderTask?.cancel();
    viewport.setAttribute('aria-busy', 'true');
    button('prev').disabled = pageNumber === 1; button('next').disabled = pageNumber === pdf.numPages;
    button('zoom-out').disabled = zoom <= 1; button('zoom-in').disabled = zoom >= 3;
    label.textContent = `${pageNumber} / ${pdf.numPages}`;
    try {
      const page = await pdf.getPage(pageNumber);
      if (signal.aborted || sequence !== own) return;
      const base = page.getViewport({ scale: 1 });
      const scale = Math.max(100, viewport.clientWidth - 32) / base.width * zoom;
      const view = page.getViewport({ scale });
      const ratio = Math.min(devicePixelRatio || 1, 2, Math.sqrt(16000000 / (view.width * view.height)), 8192 / Math.max(view.width, view.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(view.width * ratio); canvas.height = Math.ceil(view.height * ratio);
      canvas.style.width = `${view.width}px`; canvas.style.height = `${view.height}px`;
      canvas.setAttribute('role', 'img'); canvas.setAttribute('aria-label', `PDF 第 ${pageNumber} 页`);
      renderTask = page.render({ canvasContext: canvas.getContext('2d'), viewport: view, transform: [ratio, 0, 0, ratio, 0, 0] });
      await renderTask.promise;
      if (signal.aborted || sequence !== own) return;
      canvas.dataset.rendered = 'true'; viewport.replaceChildren(canvas); viewport.scrollTop = 0;
      const text = await page.getTextContent();
      if (!signal.aborted && sequence === own) container.querySelector('.download-pdf-text').textContent = text.items.map(item => item.str || '').join(' ');
    } catch (error) {
      if (!signal.aborted && sequence === own && error.name !== 'RenderingCancelledException') {
        const message = document.createElement('p'); message.textContent = '这一页无法显示，请下载后查看。'; viewport.replaceChildren(message);
      }
    } finally { if (!signal.aborted && sequence === own) viewport.setAttribute('aria-busy', 'false'); }
  }
  button('prev').onclick = () => { pageNumber = Math.max(1, pageNumber - 1); void render(); };
  button('next').onclick = () => { pageNumber = Math.min(pdf.numPages, pageNumber + 1); void render(); };
  button('zoom-in').onclick = () => { zoom = Math.min(3, zoom + .5); void render(); };
  button('zoom-out').onclick = () => { zoom = Math.max(1, zoom - .5); void render(); };
  let previousWidth = viewport.clientWidth;
  observer = new ResizeObserver(() => { if (viewport.clientWidth !== previousWidth) { previousWidth = viewport.clientWidth; void render(); } });
  observer.observe(viewport);
  await render();
}
