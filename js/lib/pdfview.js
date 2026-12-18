/* ===== Read-only PDF reader that fits the screen (share page, vault preview) =====
   Renders with pdf.js (global pdfjsLib) into canvases sized to the container width, so a PDF never
   opens zoomed in on a phone or tablet. Pages render lazily as they scroll into view and re-render
   when the container is resized or rotated. Zoom buttons scale relative to "fit width". */

const MAX_PAGES = 300, MAX_CANVAS_PIXELS = 16e6;   // iOS Safari refuses canvases above ~16.7 million pixels

export async function renderPdf(container, source, { maxFitScale = 1.6, label = 'Document' } = {}) {
  const lib = globalThis.pdfjsLib;
  if (!lib) throw new Error('The PDF viewer could not be loaded. Download the file to open it.');
  if (!lib.GlobalWorkerOptions.workerSrc) lib.GlobalWorkerOptions.workerSrc = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';
  container.innerHTML = `<div class="pdfv" role="region" aria-label="${label.replace(/"/g, '&quot;')}">
    <div class="pdfv-bar"><span class="pdfv-count" aria-live="polite">Loading…</span><span class="grow"></span>
      <div class="pdfv-zoom" role="group" aria-label="Zoom"><button type="button" class="icon-btn" data-z="out" aria-label="Zoom out">−</button><button type="button" class="btn sm ghost" data-z="fit">Fit</button><button type="button" class="icon-btn" data-z="in" aria-label="Zoom in">+</button></div></div>
    <div class="pdfv-scroll"><div class="pdfv-pages"></div></div></div>`;
  const scroller = container.querySelector('.pdfv-scroll'), pagesEl = container.querySelector('.pdfv-pages'), count = container.querySelector('.pdfv-count');
  const pdf = await lib.getDocument({ ...source, isEvalSupported: false }).promise;
  const n = Math.min(pdf.numPages, MAX_PAGES);
  const first = (await pdf.getPage(1)).getViewport({ scale: 1 });
  const pages = Array.from({ length: n }, (_, i) => ({ i: i + 1, w: first.width, h: first.height, el: null, drawn: 0, task: null }));
  let zoom = 1, fitScale = 1, destroyed = false;

  pagesEl.innerHTML = pages.map(p => `<div class="pdfv-page" data-p="${p.i}" aria-label="Page ${p.i} of ${pdf.numPages}"><canvas></canvas></div>`).join('')
    + (pdf.numPages > n ? `<p class="hint pdfv-more">Showing the first ${n} of ${pdf.numPages} pages. Download the file to see the rest.</p>` : '');
  pages.forEach(p => { p.el = pagesEl.querySelector(`[data-p="${p.i}"]`); });
  count.textContent = pdf.numPages === 1 ? '1 page' : `${pdf.numPages} pages`;

  const padX = () => { const cs = getComputedStyle(pagesEl); return (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0); };
  const width = () => Math.max(160, scroller.clientWidth - padX() - 1);
  function layout() {
    fitScale = Math.min(maxFitScale, width() / first.width);
    const s = fitScale * zoom;
    pages.forEach(p => { p.el.style.width = Math.floor(p.w * s) + 'px'; p.el.style.height = Math.floor(p.h * s) + 'px'; });
    pagesEl.classList.toggle('zoomed', zoom > 1.001);
  }
  async function draw(p) {
    const s = fitScale * zoom; if (p.drawn === s || destroyed) return;
    p.drawn = s; p.task?.cancel?.();
    try {
      const page = await pdf.getPage(p.i);
      const base = page.getViewport({ scale: 1 });
      if (base.width !== p.w || base.height !== p.h) { p.w = base.width; p.h = base.height; layout(); }
      const css = page.getViewport({ scale: s });
      let dpr = Math.min(window.devicePixelRatio || 1, 2);
      while (css.width * css.height * dpr * dpr > MAX_CANVAS_PIXELS && dpr > 0.5) dpr -= 0.25;
      const vp = page.getViewport({ scale: s * dpr });
      const c = document.createElement('canvas'); c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
      p.task = page.render({ canvasContext: c.getContext('2d'), viewport: vp });
      await p.task.promise;
      if (!destroyed && p.drawn === s) p.el.replaceChildren(c);
    } catch (e) { if (e?.name !== 'RenderingCancelledException') { p.drawn = 0; console.warn('PDF page', p.i, e); } }
  }
  const visible = new Set();
  const io = new IntersectionObserver(entries => entries.forEach(e => { const p = pages[+e.target.dataset.p - 1]; if (e.isIntersecting) { visible.add(p); draw(p); } else visible.delete(p); }), { rootMargin: '600px 0px' });
  pages.forEach(p => io.observe(p.el));
  let t = 0;
  const ro = new ResizeObserver(() => { clearTimeout(t); t = setTimeout(() => { const before = fitScale; layout(); if (Math.abs(before - fitScale) > 0.01) visible.forEach(draw); }, 120); });
  ro.observe(scroller);
  container.querySelector('.pdfv-zoom').addEventListener('click', e => {
    const z = e.target.closest('[data-z]')?.dataset.z; if (!z) return;
    zoom = z === 'fit' ? 1 : z === 'in' ? Math.min(zoom * 1.25, 4) : Math.max(zoom / 1.25, 0.5);
    layout(); visible.forEach(draw);
  });
  layout();
  return { pdf, pageCount: pdf.numPages, destroy() { destroyed = true; io.disconnect(); ro.disconnect(); pages.forEach(p => p.task?.cancel?.()); pdf.destroy(); } };
}
