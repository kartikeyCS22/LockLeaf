/* ===== PDF tools: merge, split, extract, rotate, rearrange, delete pages (real files via pdf-lib) ===== */
import { sb, esc, fmtSize, toast } from '../config.js';
import { extOf } from '../files.js';
import { S, fetchDocBlob, folderOptions } from '../store.js';
import { pageHead, icons, emptyState, fail, saveBlob, plural, modal } from '../ui.js';
import { pickDocuments } from '../picker.js';
import { getPDFLib } from '../lib/loaders.js';
import * as ops from '../lib/pdfops.js';
import { enqueue, uploadNewVersion } from '../uploads.js';

const TOOLS = [['merge', 'Merge', 'combine'], ['split', 'Split', 'scissors'], ['extract', 'Extract pages', 'file-output'], ['rotate', 'Rotate', 'rotate-cw'], ['reorder', 'Rearrange', 'arrow-down-up'], ['delete', 'Delete pages', 'file-minus']];
const HELP = { merge: 'Combine two or more PDFs into one, in the order shown.', split: 'Split one PDF into several files by page ranges, or into single pages.', extract: 'Pick the pages you want and save them as a new PDF.',
  rotate: 'Rotate individual pages or the whole document.', reorder: 'Drag pages into a new order, or use the arrows.', delete: 'Mark the pages to remove and save the rest.' };

export async function render(main, { args, signal }) {
  let tool = TOOLS.some(t => t[0] === args[0]) ? args[0] : 'merge', sources = [], pages = [], results = [];
  main.innerHTML = pageHead({ title: 'PDF tools', sub: 'Edit PDFs from your library or this device. Changes happen in your browser and produce new PDF files; your originals are never changed unless you save a new version.' }) + `
    <div class="tool-tabs" role="tablist">${TOOLS.map(([id, l, ic]) => `<button role="tab" data-tool="${id}" aria-selected="${id === tool}"><i data-lucide="${ic}"></i>${l}</button>`).join('')}</div>
    <section class="panel pdf-work"><p class="tool-help" id="help"></p><div class="source-bar"><button class="btn" data-p="library"><i data-lucide="library"></i>Choose from library</button><button class="btn" data-p="device"><i data-lucide="hard-drive-upload"></i>Open from this device</button><input type="file" id="pdfPick" accept="application/pdf,.pdf" hidden></div>
      <div id="workspace"></div><div class="work-foot" id="workFoot"></div></section>
    <section id="results"></section>`;
  icons(main);
  const $m = s => main.querySelector(s);
  const multi = () => tool === 'merge';
  async function addSource(name, buf, doc = null) {
    try {
      const PDFLib = await getPDFLib(); const count = await ops.pageCount(PDFLib, buf.slice(0));
      const src = { id: crypto.randomUUID(), name, buf, doc, count };
      if (multi()) sources.push(src); else { sources = [src]; pages = Array.from({ length: count }, (_, i) => ({ page: i + 1, rotate: 0, selected: false, removed: false })); }
      results = []; draw();
    } catch (e) { fail(e); }
  }
  function draw() {
    $m('#help').textContent = HELP[tool]; const ws = $m('#workspace'), foot = $m('#workFoot');
    if (!sources.length) { ws.innerHTML = emptyState('file-text', multi() ? 'Add the PDFs to merge' : 'Choose a PDF to start', multi() ? 'Add at least two files. You can change their order.' : 'Pick one from your library or open one from this device.'); foot.innerHTML = ''; icons(ws); drawResults(); return; }
    if (multi()) {
      ws.innerHTML = `<ol class="source-list">${sources.map((s, i) => `<li data-sid="${s.id}"><span class="order-n">${i + 1}</span><span class="file-ico cat-document"><i data-lucide="file-text"></i></span><span class="row-main"><strong>${esc(s.name)}</strong><small>${plural(s.count, 'page')}, ${fmtSize(s.buf.byteLength)}</small></span><span class="row-acts"><button class="icon-btn" data-move="-1" aria-label="Move up" ${i === 0 ? 'disabled' : ''}><i data-lucide="arrow-up"></i></button><button class="icon-btn" data-move="1" aria-label="Move down" ${i === sources.length - 1 ? 'disabled' : ''}><i data-lucide="arrow-down"></i></button><button class="icon-btn" data-remove aria-label="Remove"><i data-lucide="x"></i></button></span></li>`).join('')}</ol>`;
      foot.innerHTML = `<span class="muted">${plural(sources.reduce((a, s) => a + s.count, 0), 'page')} in total</span><button class="btn primary" data-run ${sources.length < 2 ? 'disabled' : ''}><i data-lucide="combine"></i>Merge PDFs</button>`;
    } else {
      const s = sources[0];
      const controls = tool === 'split' ? `<div class="split-opts"><label class="radio-row"><input type="radio" name="splitmode" value="each" checked> <span>Every page as its own PDF</span></label><label class="radio-row"><input type="radio" name="splitmode" value="ranges"> <span>By ranges</span></label><input id="ranges" placeholder="For example 1-3, 4-6, 7-" aria-label="Page ranges"></div>`
        : tool === 'extract' || tool === 'delete' ? `<div class="split-opts"><input id="ranges" placeholder="Type pages, for example 1-3, 8" aria-label="Pages"><button class="btn sm ghost" data-apply-ranges>Select these pages</button><button class="btn sm ghost" data-clear-sel>Clear selection</button></div>`
        : tool === 'rotate' ? '<div class="split-opts"><button class="btn sm ghost" data-rotate-all="-90"><i data-lucide="rotate-ccw"></i>Rotate all left</button><button class="btn sm ghost" data-rotate-all="90"><i data-lucide="rotate-cw"></i>Rotate all right</button></div>' : '';
      ws.innerHTML = `<div class="source-head"><span class="file-ico cat-document"><i data-lucide="file-text"></i></span><span class="row-main"><strong>${esc(s.name)}</strong><small>${plural(s.count, 'page')}, ${fmtSize(s.buf.byteLength)}${s.doc ? ', from your library' : ', from this device'}</small></span></div>${controls}
        ${tool === 'split' ? '' : `<ol class="page-grid mode-${tool}">${pages.map((p, i) => `<li data-pi="${i}" class="${p.selected ? 'selected' : ''} ${p.removed ? 'removed' : ''}" draggable="${tool === 'reorder'}">
          <button class="thumb" data-thumb aria-pressed="${tool === 'delete' ? p.removed : p.selected}" aria-label="Page ${p.page}"><canvas data-page="${p.page}" style="transform:rotate(${p.rotate}deg)"></canvas></button>
          <span class="pg-n">Page ${p.page}${((p.rotate % 360) + 360) % 360 ? `, turned ${((p.rotate % 360) + 360) % 360}°` : ''}</span>
          ${tool === 'rotate' ? `<span class="pg-acts"><button class="icon-btn" data-rot="-90" aria-label="Rotate page ${p.page} left"><i data-lucide="rotate-ccw"></i></button><button class="icon-btn" data-rot="90" aria-label="Rotate page ${p.page} right"><i data-lucide="rotate-cw"></i></button></span>` : ''}
          ${tool === 'reorder' ? `<span class="pg-acts"><button class="icon-btn" data-shift="-1" aria-label="Move page ${p.page} earlier" ${i === 0 ? 'disabled' : ''}><i data-lucide="arrow-left"></i></button><button class="icon-btn" data-shift="1" aria-label="Move page ${p.page} later" ${i === pages.length - 1 ? 'disabled' : ''}><i data-lucide="arrow-right"></i></button></span>` : ''}</li>`).join('')}</ol>`}`;
      const n = tool === 'extract' ? pages.filter(p => p.selected).length : tool === 'delete' ? pages.filter(p => p.removed).length : 0;
      const label = { split: 'Split PDF', extract: n ? `Extract ${plural(n, 'page')}` : 'Extract pages', rotate: 'Save rotated PDF', reorder: 'Save new order', delete: n ? `Delete ${plural(n, 'page')}` : 'Delete pages' }[tool];
      foot.innerHTML = `<span class="muted">${tool === 'extract' ? (n ? `${plural(n, 'page')} selected` : 'Click pages to select them') : tool === 'delete' ? (n ? `${plural(n, 'page')} marked for removal` : 'Click pages to mark them for removal') : ''}</span><button class="btn primary" data-run ${(tool === 'extract' || tool === 'delete') && !n ? 'disabled' : ''}>${esc(label)}</button>`;
      renderThumbs(s);
    }
    icons(main); drawResults();
  }
  let thumbDoc = null, thumbFor = null;
  async function renderThumbs(src) {
    if (tool === 'split') return;
    if (thumbFor !== src.id) { thumbDoc?.destroy(); thumbDoc = await pdfjsLib.getDocument({ data: new Uint8Array(src.buf.slice(0)) }).promise; thumbFor = src.id; }
    const io = new IntersectionObserver(async entries => {
      for (const en of entries) { if (!en.isIntersecting) continue; io.unobserve(en.target); const c = en.target; try { const pg = await thumbDoc.getPage(+c.dataset.page); const vp = pg.getViewport({ scale: 110 / pg.getViewport({ scale: 1 }).width }); c.width = vp.width; c.height = vp.height; await pg.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise; } catch { /* page preview unavailable */ } }
    }, { rootMargin: '200px' });
    main.querySelectorAll('canvas[data-page]').forEach(c => io.observe(c));
    signal.addEventListener('abort', () => io.disconnect());
  }
  function drawResults() {
    const box = $m('#results');
    box.innerHTML = results.length ? `<section class="panel"><div class="panel-head"><h2>Result${results.length > 1 ? 's' : ''}</h2><label class="field inline">Save to<select id="saveFolder">${folderOptions(null, sources[0]?.doc?.folder_id || null)}</select></label></div>
      <ul class="row-list">${results.map((r, i) => `<li data-ri="${i}"><span class="file-ico cat-document"><i data-lucide="file-check-2"></i></span><span class="row-main"><strong>${esc(r.name)}</strong><small>${plural(r.pages, 'page')}, ${fmtSize(r.bytes.byteLength)}</small></span>
        <span class="row-acts"><button class="btn sm ghost" data-r="download"><i data-lucide="download"></i>Download</button><button class="btn sm" data-r="save"><i data-lucide="save"></i>Save to My Files</button>${r.versionOf ? '<button class="btn sm ghost" data-r="version"><i data-lucide="file-up"></i>Save as new version</button>' : ''}</span></li>`).join('')}</ul>
      ${results.length > 1 ? '<div class="btn-row"><button class="btn" data-r="save-all"><i data-lucide="save-all"></i>Save all to My Files</button></div>' : ''}</section>` : '';
    icons(box);
  }
  const stem = n => n.replace(/\.pdf$/i, '');
  async function run(btn) {
    btn.disabled = true; btn.classList.add('busy');
    try {
      const PDFLib = await getPDFLib(); const s = sources[0]; results = [];
      if (tool === 'merge') { const bytes = await ops.mergePdfs(PDFLib, sources.map(x => x.buf.slice(0))); results = [{ name: `${stem(sources[0].name)} (merged).pdf`, bytes, pages: sources.reduce((a, x) => a + x.count, 0) }]; }
      if (tool === 'split') {
        const mode = main.querySelector('[name=splitmode]:checked').value;
        const ranges = mode === 'each' ? Array.from({ length: s.count }, (_, i) => [i + 1, i + 1]) : ops.parseRanges(main.querySelector('#ranges').value, s.count);
        if (ranges.length > 200) throw new Error('That would create more than 200 files. Use ranges instead.');
        const parts = await ops.splitPdf(PDFLib, s.buf.slice(0), ranges);
        results = parts.map((bytes, i) => ({ name: `${stem(s.name)} (${ranges[i][0] === ranges[i][1] ? `page ${ranges[i][0]}` : `pages ${ranges[i][0]}-${ranges[i][1]}`}).pdf`, bytes, pages: ranges[i][1] - ranges[i][0] + 1 }));
      }
      if (tool === 'extract') { const sel = pages.filter(p => p.selected).map(p => p.page); results = [{ name: `${stem(s.name)} (extract).pdf`, bytes: await ops.extractPages(PDFLib, s.buf.slice(0), sel), pages: sel.length }]; }
      if (tool === 'delete') { const keep = pages.filter(p => !p.removed); results = [{ name: `${stem(s.name)} (edited).pdf`, bytes: await ops.deletePages(PDFLib, s.buf.slice(0), pages.filter(p => p.removed).map(p => p.page)), pages: keep.length, versionOf: s.doc }]; }
      if (tool === 'rotate' || tool === 'reorder') { results = [{ name: `${stem(s.name)} (${tool === 'rotate' ? 'rotated' : 'reordered'}).pdf`, bytes: await ops.applyPageEdits(PDFLib, s.buf.slice(0), pages.map(p => ({ page: p.page, rotate: p.rotate }))), pages: pages.length, versionOf: s.doc }]; }
      if (tool === 'extract' || tool === 'split' || tool === 'merge') results.forEach(r => { r.versionOf = null; });
      toast(results.length > 1 ? `Created ${results.length} PDFs.` : 'PDF ready.'); drawResults(); $m('#results').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
    } catch (e) { fail(e, 'The PDF could not be processed.'); }
    finally { btn.disabled = false; btn.classList.remove('busy'); }
  }
  const asFile = r => new File([r.bytes], r.name, { type: 'application/pdf' });
  async function saveResults(list) {
    const folder = main.querySelector('#saveFolder')?.value || null;
    const promises = await enqueue(list.map(asFile), folder, { silent: true });
    const out = await Promise.allSettled(promises); const ok = out.filter(o => o.status === 'fulfilled').length;
    toast(ok === list.length ? `Saved ${plural(ok, 'file')} to My Files.` : `Saved ${ok} of ${list.length}. ${out.find(o => o.status === 'rejected')?.reason?.message || ''}`, ok === list.length ? 'ok' : 'err');
  }
  main.addEventListener('click', async e => {
    const t = e.target.closest('[data-tool]'); if (t) { tool = t.dataset.tool; main.querySelectorAll('[data-tool]').forEach(b => b.setAttribute('aria-selected', String(b === t))); if (!multi() && sources.length) { const s = sources[0]; sources = [s]; pages = Array.from({ length: s.count }, (_, i) => ({ page: i + 1, rotate: 0, selected: false, removed: false })); } results = []; return draw(); }
    const p = e.target.closest('[data-p]')?.dataset.p;
    if (p === 'device') return $m('#pdfPick').click();
    if (p === 'library') { const picked = await pickDocuments({ title: multi() ? 'Choose PDFs to merge' : 'Choose a PDF', multiple: multi(), filter: { extensions: ['pdf'] }, okLabel: 'Use' }); if (!picked) return;
      for (const d of picked) { try { await addSource(d.name, await (await fetchDocBlob(d)).arrayBuffer(), d); } catch (err) { fail(err); } } return; }
    const li = e.target.closest('[data-sid]');
    if (li && e.target.closest('[data-remove]')) { sources = sources.filter(s => s.id !== li.dataset.sid); return draw(); }
    if (li && e.target.closest('[data-move]')) { const i = sources.findIndex(s => s.id === li.dataset.sid), j = i + +e.target.closest('[data-move]').dataset.move; [sources[i], sources[j]] = [sources[j], sources[i]]; return draw(); }
    const pi = e.target.closest('[data-pi]'); const pg = pi && pages[+pi.dataset.pi];
    if (pg && e.target.closest('[data-rot]')) { pg.rotate += +e.target.closest('[data-rot]').dataset.rot; return draw(); }
    if (pg && e.target.closest('[data-shift]')) { const i = +pi.dataset.pi, j = i + +e.target.closest('[data-shift]').dataset.shift; [pages[i], pages[j]] = [pages[j], pages[i]]; return draw(); }
    if (pg && e.target.closest('[data-thumb]')) { if (tool === 'extract') pg.selected = !pg.selected; else if (tool === 'delete') pg.removed = !pg.removed; else if (tool === 'rotate') pg.rotate += 90; else return; return draw(); }
    const ra = e.target.closest('[data-rotate-all]'); if (ra) { pages.forEach(x => { x.rotate += +ra.dataset.rotateAll; }); return draw(); }
    if (e.target.closest('[data-apply-ranges]')) { try { const sel = new Set(ops.expandRanges(ops.parseRanges(main.querySelector('#ranges').value, sources[0].count))); pages.forEach(x => { if (tool === 'delete') x.removed = sel.has(x.page); else x.selected = sel.has(x.page); }); draw(); } catch (err) { toast(err.message, 'err'); } return; }
    if (e.target.closest('[data-clear-sel]')) { pages.forEach(x => { x.selected = false; x.removed = false; }); return draw(); }
    const run_ = e.target.closest('[data-run]'); if (run_) return run(run_);
    const r = e.target.closest('[data-r]')?.dataset.r; const res = results[+e.target.closest('[data-ri]')?.dataset.ri];
    if (r === 'download') saveBlob(new Blob([res.bytes], { type: 'application/pdf' }), res.name);
    if (r === 'save') saveResults([res]); if (r === 'save-all') saveResults(results);
    if (r === 'version') { const ok = await modal({ title: 'Save as new version?', ok: 'Save new version', body: `<p class="lead">The edited PDF becomes the current version of “${esc(res.versionOf.name)}”. The original stays in its version history.</p>` }); if (!ok) return;
      try { const v = await uploadNewVersion(res.versionOf, new File([res.bytes], res.versionOf.original_filename || res.versionOf.name, { type: 'application/pdf' }), `Edited with PDF tools (${tool})`); toast(`Saved as version ${v.current_version}.`); } catch (err) { fail(err); } }
  }, { signal });
  $m('#pdfPick').addEventListener('change', async e => { for (const f of e.target.files) { if (extOf(f.name) !== 'pdf') { toast(`${f.name} is not a PDF.`, 'err'); continue; } await addSource(f.name, await f.arrayBuffer()); } e.target.value = ''; }, { signal });
  // drag and drop reordering
  let dragFrom = null;
  main.addEventListener('dragstart', e => { const li = e.target.closest('[data-pi]'); if (li && tool === 'reorder') { dragFrom = +li.dataset.pi; e.dataTransfer.effectAllowed = 'move'; } }, { signal });
  main.addEventListener('dragover', e => { if (dragFrom !== null && e.target.closest('[data-pi]')) e.preventDefault(); }, { signal });
  main.addEventListener('drop', e => { const li = e.target.closest('[data-pi]'); if (dragFrom === null || !li) return; e.preventDefault(); const to = +li.dataset.pi; const [m] = pages.splice(dragFrom, 1); pages.splice(to, 0, m); dragFrom = null; draw(); }, { signal });
  signal.addEventListener('abort', () => thumbDoc?.destroy());
  draw();
}
