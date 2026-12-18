/* ===== File viewer: PDF (with annotations), images, text/code, audio, video ===== */
import { sb, esc, fmtSize, fmtDate, toast } from './config.js';
import { extOf } from './files.js';
import { S, signedUrl, downloadDocument, markAccess } from './store.js';
import { icons, fail, modal, confirmDialog, relTime } from './ui.js';
pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';

const IMG = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'avif', 'ico'];
const TXT = ['txt', 'md', 'json', 'csv', 'xml', 'yml', 'yaml', 'html', 'htm', 'css', 'js', 'mjs', 'ts', 'jsx', 'tsx', 'py', 'java', 'c', 'cpp', 'h', 'hpp', 'cs', 'go', 'rs', 'rb', 'php', 'sh', 'bat', 'sql', 'kt', 'swift', 'r', 'lua', 'pl', 'dart', 'ini', 'toml', 'log', 'tex', 'vue', 'scss'];
export const kindOf = d => { const e = extOf(d.original_filename || d.name); if (e === 'pdf') return 'pdf'; if (IMG.includes(e)) return 'img'; if (TXT.includes(e) || d.file_type?.startsWith('text/')) return 'txt';
  if (['mp3', 'wav', 'ogg', 'm4a', 'aac'].includes(e)) return 'audio'; if (['mp4', 'webm', 'mov', 'mkv'].includes(e)) return 'video'; return 'none'; };
export { signedUrl };
export const downloadDoc = doc => downloadDocument(doc);
const COLORS = ['#F2C14E', '#8FD3B6', '#9CC3F0', '#F2A7A0'];
const KIND_LABEL = { highlight: 'Highlight', comment: 'Comment', note: 'Note', bookmark: 'Bookmark' };

export async function openViewer(doc, { page: startPage = 1 } = {}) {
  const v = document.getElementById('viewer'), kind = kindOf(doc), annotatable = kind === 'pdf' && S.v3;
  // fitMode 'auto': page width fits the screen but is never enlarged past 125 %; 'width': fills the width; null: manual zoom.
  let pdf = null, page = Math.max(1, startPage | 0), scale = 1, fitMode = 'auto', task = null, notes = [], mode = null, color = COLORS[0], sideOpen = annotatable && window.innerWidth > 1100;
  v.innerHTML = `<div class="v-bar">
      <button class="v-btn" data-v="close" aria-label="Close viewer"><i data-lucide="x"></i></button>
      <div class="v-title"><strong>${esc(doc.name)}</strong><span>${esc(extOf(doc.original_filename || doc.name).toUpperCase() || 'File')}, ${fmtSize(doc.file_size)}, uploaded ${fmtDate(doc.created_at)}</span></div>
      <div class="v-controls">${kind === 'pdf' ? `<div class="v-group"><button class="v-btn" data-v="prev" aria-label="Previous page"><i data-lucide="chevron-left"></i></button><label class="v-page-input"><input id="vPage" inputmode="numeric" aria-label="Page number" value="${page}"><span id="vPages">/ –</span></label><button class="v-btn" data-v="next" aria-label="Next page"><i data-lucide="chevron-right"></i></button></div>` : ''}
      ${kind === 'pdf' || kind === 'img' ? `<div class="v-group"><button class="v-btn" data-v="out" aria-label="Zoom out"><i data-lucide="zoom-out"></i></button><button class="v-btn" data-v="fit">Fit</button><button class="v-btn" data-v="in" aria-label="Zoom in"><i data-lucide="zoom-in"></i></button></div>` : ''}
      ${annotatable ? `<div class="v-group v-tools"><button class="v-btn" data-v="mode-note" title="Click on the page to add a note"><i data-lucide="sticky-note"></i><span>Note</span></button><button class="v-btn" data-v="bookmark"><i data-lucide="bookmark"></i><span>Bookmark</span></button><button class="v-btn" data-v="side" aria-pressed="${sideOpen}"><i data-lucide="panel-right"></i><span>Annotations</span></button></div>` : ''}
      <div class="v-group v-full"><button class="v-btn" data-v="full" aria-label="Full screen"><i data-lucide="maximize"></i></button></div></div>
      <button class="v-btn primary v-dl" data-v="dl"><i data-lucide="download"></i><span>Download</span></button>
    </div>
    <div class="v-main"><div class="v-stage" id="vStage"><p class="v-msg">Opening…</p></div>${annotatable ? `<aside class="v-side" id="vSide" ${sideOpen ? '' : 'hidden'}><div class="v-side-head"><h3>Annotations</h3><span id="vCount"></span></div><p class="v-help">Select text to highlight or comment. Use Note to pin a remark anywhere on a page.</p><div id="vList"></div></aside>` : ''}</div>
    <div class="sel-tools" id="selTools" hidden>${COLORS.map((c, i) => `<button class="swatch" data-color="${c}" style="--sw:${c}" aria-label="Highlight colour ${i + 1}" ${i === 0 ? 'aria-pressed="true"' : ''}></button>`).join('')}<button class="v-btn" data-v="hl"><i data-lucide="highlighter"></i>Highlight</button><button class="v-btn" data-v="cm"><i data-lucide="message-square-plus"></i>Comment</button></div>`;
  v.hidden = false; document.body.classList.add('viewer-open'); icons(v);
  const stage = v.querySelector('#vStage'); markAccess(doc, 'preview');

  const pageEl = () => stage.querySelector('.v-page');
  const stagePad = () => { const cs = getComputedStyle(stage); return parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight); };
  const fitScale = pg => { const w = Math.max(160, stage.clientWidth - stagePad() - 2), natural = pg.getViewport({ scale: 1.25 }).width, fit = w / natural; return Math.max(0.2, fitMode === 'width' ? Math.min(fit, 4) : Math.min(fit, 1)); };
  async function draw() {
    if (!pdf) return;
    task?.cancel?.();
    const pg = await pdf.getPage(page);
    if (fitMode) scale = fitScale(pg);
    const cssVp = pg.getViewport({ scale: scale * 1.25 });
    let dpr = Math.min(window.devicePixelRatio || 1, 2); while (cssVp.width * cssVp.height * dpr * dpr > 16e6 && dpr > 0.5) dpr -= 0.25;   // iOS canvas limit
    const vp = pg.getViewport({ scale: scale * 1.25 * dpr });
    stage.innerHTML = `<div class="v-page" style="width:${cssVp.width}px;height:${cssVp.height}px"><canvas></canvas><div class="textLayer"></div><div class="anno-layer"></div></div>`;
    const c = stage.querySelector('canvas'); c.width = vp.width; c.height = vp.height; c.style.width = cssVp.width + 'px'; c.style.height = cssVp.height + 'px';
    try { task = pg.render({ canvasContext: c.getContext('2d'), viewport: vp }); await task.promise; } catch (e) { if (e?.name !== 'RenderingCancelledException') console.warn(e); }
    if (annotatable) {
      const tl = stage.querySelector('.textLayer'); tl.style.setProperty('--scale-factor', cssVp.scale);
      try { await pdfjsLib.renderTextLayer({ textContentSource: await pg.getTextContent(), container: tl, viewport: cssVp, textDivs: [] }).promise; } catch (e) { console.warn('Text layer unavailable', e); }
      paintAnnotations();
    }
    v.querySelector('#vPage').value = page; v.querySelector('#vPages').textContent = `/ ${pdf.numPages}`;
  }
  function paintAnnotations() {
    const layer = stage.querySelector('.anno-layer'); if (!layer) return;
    layer.innerHTML = notes.filter(n => n.page_number === page && n.kind !== 'bookmark').map(n => n.kind === 'note'
      ? `<button class="anno-pin" data-anno="${n.id}" style="left:${n.rects[0]?.x * 100}%;top:${n.rects[0]?.y * 100}%" title="${esc(n.body || 'Note')}" aria-label="Note: ${esc(n.body || '')}"><i data-lucide="sticky-note"></i></button>`
      : n.rects.map(r => `<span class="anno-hl${n.kind === 'comment' ? ' has-comment' : ''}" data-anno="${n.id}" title="${esc(n.body || n.quote || '')}" style="left:${r.x * 100}%;top:${r.y * 100}%;width:${r.w * 100}%;height:${r.h * 100}%;--hl:${n.color}"></span>`).join('')).join('');
    icons(layer);
  }
  function renderList() {
    const list = v.querySelector('#vList'); if (!list) return;
    v.querySelector('#vCount').textContent = notes.length ? String(notes.length) : '';
    if (!notes.length) { list.innerHTML = '<p class="v-empty">No annotations yet.</p>'; return; }
    const pages = [...new Set(notes.map(n => n.page_number))].sort((a, b) => a - b);
    list.innerHTML = pages.map(p => `<section><h4>Page ${p}</h4>${notes.filter(n => n.page_number === p).map(n => `<article class="anno-item" data-anno-item="${n.id}">
      <button class="anno-jump" data-jump="${p}" data-anno="${n.id}"><span class="anno-kind" style="--hl:${n.color}">${KIND_LABEL[n.kind]}</span>${n.quote ? `<q>${esc(n.quote.slice(0, 160))}</q>` : ''}${n.body ? `<span class="anno-body">${esc(n.body)}</span>` : ''}<small>${esc(relTime(n.updated_at || n.created_at))}</small></button>
      <span class="anno-acts"><button class="icon-btn" data-edit="${n.id}" aria-label="Edit"><i data-lucide="pencil"></i></button><button class="icon-btn" data-del="${n.id}" aria-label="Delete"><i data-lucide="trash-2"></i></button></span></article>`).join('')}</section>`).join('');
    icons(list);
  }
  async function loadNotes() {
    const { data, error } = await sb.from('pdf_annotations').select('*').eq('document_id', doc.id).order('page_number').order('created_at');
    if (error) { console.warn(error.message); return; } notes = data || []; renderList(); paintAnnotations();
  }
  async function saveNote(row) {
    const { data, error } = await sb.from('pdf_annotations').insert({ document_id: doc.id, user_id: S.user.id, ...row }).select().single();
    if (error) return fail(error, 'The annotation was not saved.');
    notes.push(data); notes.sort((a, b) => a.page_number - b.page_number); renderList(); paintAnnotations(); toast(`${KIND_LABEL[row.kind]} saved.`);
  }
  const askText = (title, value = '', ok = 'Save') => modal({ title, ok, body: `<label class="field">Text<textarea name="t" rows="4" maxlength="5000" autofocus>${esc(value)}</textarea></label>`, onOk: d => d.querySelector('[name=t]').value.trim() });

  function selectionRects() {
    const sel = window.getSelection(); const pe = pageEl(); if (!sel || sel.isCollapsed || !pe) return null;
    const range = sel.getRangeAt(0); if (!pe.querySelector('.textLayer').contains(range.commonAncestorContainer)) return null;
    const box = pe.getBoundingClientRect(); const rects = [];
    for (const r of range.getClientRects()) {
      if (r.width < 2 || r.height < 2) continue;
      const x = (r.left - box.left) / box.width, y = (r.top - box.top) / box.height, w = r.width / box.width, h = r.height / box.height;
      const prev = rects[rects.length - 1];
      if (prev && Math.abs(prev.y - y) < 0.004 && Math.abs(prev.h - h) < 0.006 && x <= prev.x + prev.w + 0.01) { prev.w = Math.max(prev.x + prev.w, x + w) - prev.x; continue; }
      rects.push({ x: +x.toFixed(5), y: +y.toFixed(5), w: +w.toFixed(5), h: +h.toFixed(5) });
    }
    return rects.length ? { rects: rects.slice(0, 200), quote: sel.toString().replace(/\s+/g, ' ').trim().slice(0, 5000) } : null;
  }
  const selTools = v.querySelector('#selTools');
  const onSelect = () => {
    if (!annotatable || !selTools) return; const s = selectionRects();
    if (!s) { selTools.hidden = true; return; }
    const r = window.getSelection().getRangeAt(0).getBoundingClientRect();
    selTools.hidden = false; selTools.style.left = Math.max(8, Math.min(window.innerWidth - selTools.offsetWidth - 8, r.left + r.width / 2 - selTools.offsetWidth / 2)) + 'px';
    selTools.style.top = Math.max(60, r.top - selTools.offsetHeight - 8) + 'px';
  };
  document.addEventListener('selectionchange', onSelect);

  try {
    if (kind === 'pdf') {
      const load = async () => { pdf = await pdfjsLib.getDocument({ url: await signedUrl(doc.storage_path), isEvalSupported: false }).promise; };
      try { await load(); } catch { await load(); }
      page = Math.min(page, pdf.numPages); await draw(); if (annotatable) loadNotes();
    } else if (kind === 'img') {
      stage.innerHTML = '<img id="vImg" alt="" class="v-img">'; stage.querySelector('#vImg').src = await signedUrl(doc.storage_path);   // SVGs via <img> never run scripts
    } else if (kind === 'txt') {
      const txt = await (await fetch(await signedUrl(doc.storage_path))).text(); const pre = document.createElement('pre'); pre.className = 'v-code';
      pre.textContent = txt.length > 500000 ? txt.slice(0, 500000) + '\n\n… preview truncated. Download the file to see all of it.' : txt; stage.replaceChildren(pre);
    } else if (kind === 'audio' || kind === 'video') {
      const el = document.createElement(kind); el.controls = true; el.preload = 'metadata'; el.className = 'v-media'; el.src = await signedUrl(doc.storage_path); let retried = false;
      el.onerror = async () => { if (retried) { stage.innerHTML = '<p class="v-msg">This browser cannot play this file. You can still download it.</p>'; return; } retried = true; const t = el.currentTime; el.src = await signedUrl(doc.storage_path); el.currentTime = t; };
      stage.replaceChildren(el);
    } else stage.innerHTML = '<p class="v-msg">Preview is not available for this file type. You can still download it.</p>';
  } catch (e) { console.warn(e); stage.innerHTML = '<p class="v-msg">This file could not be opened. Close the viewer and try again.</p>'; }

  const fit = async () => { if (kind === 'img') { scale = 1; const i = v.querySelector('#vImg'); i.style.width = ''; i.style.maxWidth = ''; i.classList.remove('zoomed'); return; } if (!pdf) return; fitMode = fitMode === 'width' ? 'auto' : 'width'; draw(); };
  const zoomImg = () => { const i = v.querySelector('#vImg'); i.classList.add('zoomed'); i.style.maxWidth = 'none'; i.style.width = scale * 100 + '%'; };
  // Re-fit when the screen rotates, the window is resized or the annotations panel opens or closes.
  let fitTimer = 0, lastW = stage.clientWidth;
  const ro = new ResizeObserver(() => { if (!pdf || !fitMode || Math.abs(stage.clientWidth - lastW) < 4) return; lastW = stage.clientWidth; clearTimeout(fitTimer); fitTimer = setTimeout(draw, 120); });
  ro.observe(stage);
  const close = () => { ro.disconnect(); document.removeEventListener('keydown', onKey); document.removeEventListener('selectionchange', onSelect); v.hidden = true; v.innerHTML = ''; pdf?.destroy(); document.body.classList.remove('viewer-open'); if (document.fullscreenElement) document.exitFullscreen(); };
  const onKey = e => {
    if (document.querySelector('dialog[open]')) return;
    if (e.key === 'Escape') { if (mode) { mode = null; stage.classList.remove('placing'); } else close(); }
    if (pdf && !/INPUT|TEXTAREA/.test(document.activeElement?.tagName)) { if (e.key === 'ArrowRight' && page < pdf.numPages) { page++; draw(); } if (e.key === 'ArrowLeft' && page > 1) { page--; draw(); } }
  };
  document.addEventListener('keydown', onKey);
  v.querySelector('#vPage')?.addEventListener('change', e => { const n = parseInt(e.target.value, 10); if (pdf && n >= 1 && n <= pdf.numPages) { page = n; draw(); } else e.target.value = page; });
  stage.addEventListener('click', async e => {
    const hit = e.target.closest('[data-anno]'); if (hit) { const n = notes.find(x => x.id === hit.dataset.anno); if (n) { sideOpen = true; v.querySelector('#vSide').hidden = false; const el = v.querySelector(`[data-anno-item="${n.id}"]`); el?.scrollIntoView({ block: 'nearest' }); el?.classList.add('flash'); setTimeout(() => el?.classList.remove('flash'), 1200); } return; }
    if (mode === 'note' && pageEl()?.contains(e.target)) {
      const box = pageEl().getBoundingClientRect(); const pt = { x: +((e.clientX - box.left) / box.width).toFixed(5), y: +((e.clientY - box.top) / box.height).toFixed(5), w: 0, h: 0 };
      mode = null; stage.classList.remove('placing'); v.querySelector('[data-v="mode-note"]').setAttribute('aria-pressed', 'false');
      const body = await askText('Add a note'); if (body) saveNote({ kind: 'note', page_number: page, rects: [pt], body, color: '#F2C14E' });
    }
  });
  v.onclick = async e => {
    const sw = e.target.closest('[data-color]'); if (sw) { color = sw.dataset.color; selTools.querySelectorAll('[data-color]').forEach(b => b.setAttribute('aria-pressed', String(b === sw))); return; }
    const jump = e.target.closest('[data-jump]'); if (jump) { const p = +jump.dataset.jump; if (p !== page) { page = p; await draw(); } return; }
    const ed = e.target.closest('[data-edit]'); if (ed) { const n = notes.find(x => x.id === ed.dataset.edit); const body = await askText(`Edit ${KIND_LABEL[n.kind].toLowerCase()}`, n.body || ''); if (body === null) return;
      const { data, error } = await sb.from('pdf_annotations').update({ body: body || null }).eq('id', n.id).select().single(); if (error) return fail(error); Object.assign(n, data); renderList(); paintAnnotations(); return; }
    const del = e.target.closest('[data-del]'); if (del) { if (!(await confirmDialog('Delete annotation?', 'This annotation will be removed from the document.', 'Delete', { danger: true }))) return;
      const { error } = await sb.from('pdf_annotations').delete().eq('id', del.dataset.del); if (error) return fail(error); notes = notes.filter(n => n.id !== del.dataset.del); renderList(); paintAnnotations(); return; }
    const a = e.target.closest('[data-v]')?.dataset.v; if (!a) return;
    if (a === 'prev' && pdf && page > 1) { page--; draw(); }
    if (a === 'next' && pdf && page < pdf.numPages) { page++; draw(); }
    if (a === 'in') { fitMode = null; scale = Math.min(scale * 1.2, 4); kind === 'img' ? zoomImg() : draw(); }
    if (a === 'out') { fitMode = null; scale = Math.max(scale / 1.2, 0.2); kind === 'img' ? zoomImg() : draw(); }
    if (a === 'fit') fit();
    if (a === 'full') document.fullscreenElement ? document.exitFullscreen() : v.requestFullscreen?.();
    if (a === 'dl') downloadDocument(doc).catch(err => fail(err, 'Download failed. Try again.'));
    if (a === 'close') close();
    if (a === 'side') { sideOpen = !sideOpen; v.querySelector('#vSide').hidden = !sideOpen; e.target.closest('[data-v]').setAttribute('aria-pressed', String(sideOpen)); }
    if (a === 'mode-note') { mode = mode === 'note' ? null : 'note'; stage.classList.toggle('placing', mode === 'note'); e.target.closest('[data-v]').setAttribute('aria-pressed', String(mode === 'note')); if (mode) toast('Click on the page where the note should go.'); }
    if (a === 'bookmark') { const body = await modal({ title: `Bookmark page ${page}`, ok: 'Save bookmark', body: `<label class="field">Label<input name="t" maxlength="200" value="Page ${page}" autofocus></label>`, onOk: d => d.querySelector('[name=t]').value.trim() || `Page ${page}` }); if (body) saveNote({ kind: 'bookmark', page_number: page, rects: [], body, color: '#9CC3F0' }); }
    if (a === 'hl' || a === 'cm') {
      const s = selectionRects(); if (!s) return; selTools.hidden = true;
      let body = null; if (a === 'cm') { body = await askText('Add a comment'); if (!body) return; }
      window.getSelection().removeAllRanges(); saveNote({ kind: a === 'hl' ? 'highlight' : 'comment', page_number: page, rects: s.rects, quote: s.quote, body, color });
    }
  };
}
