/* ===== Document comparison ===== */
import { sb, esc, fmtSize, fmtDate } from '../config.js';
import { extOf, sha256Hex } from '../files.js';
import { fetchDocBlob } from '../store.js';
import { pageHead, icons, emptyState, fail, plural, toast } from '../ui.js';
import { pickDocuments } from '../picker.js';
import { canExtract, extractText, EXTRACTABLE } from '../lib/extract.js';
import { getJSZip } from '../lib/loaders.js';
import { diffText, hunks, comparePages, similarity } from '../lib/diff.js';

const MAX_ROWS = 4000;
export async function render(main, { signal }) {
  const slots = { a: null, b: null }; let onlyChanges = true, last = null;
  main.innerHTML = pageHead({ title: 'Compare documents', sub: 'See what was added, removed or changed between two versions of a document. Works with PDF, Word, PowerPoint, OpenDocument and text files.' }) + `
    <div class="compare-pick">${['a', 'b'].map((k, i) => `<section class="panel slot" data-slot="${k}"><h2>${i === 0 ? 'Original' : 'Changed version'}</h2><div class="slot-body"></div>
      <div class="btn-row"><button class="btn sm" data-c="lib"><i data-lucide="library"></i>From library</button><button class="btn sm ghost" data-c="dev"><i data-lucide="hard-drive-upload"></i>From this device</button><input type="file" hidden data-dev accept="${EXTRACTABLE.map(e => '.' + e).join(',')}"></div></section>`).join('')}</div>
    <div class="compare-go"><button class="btn primary lg" data-c="run" disabled><i data-lucide="git-compare"></i>Compare</button></div><div id="cmpOut"></div>`;
  icons(main);
  const drawSlot = k => { const s = slots[k], el = main.querySelector(`[data-slot="${k}"] .slot-body`); el.innerHTML = s ? `<p class="slot-file"><i data-lucide="file-text"></i><strong>${esc(s.name)}</strong><small>${fmtSize(s.size)}${s.doc ? `, uploaded ${fmtDate(s.doc.created_at)}` : ', from this device'}</small></p>` : '<p class="muted">No file chosen.</p>'; icons(el); main.querySelector('[data-c=run]').disabled = !(slots.a && slots.b); };
  drawSlot('a'); drawSlot('b');
  async function load(k, name, blob, doc = null) {
    const ext = extOf(name); if (!canExtract(ext)) return toast(`Comparison is not available for .${ext} files.`, 'err');
    slots[k] = { name, ext, blob, doc, size: blob.size }; drawSlot(k); main.querySelector('#cmpOut').innerHTML = '';
  }
  async function extract(s) {
    if (s.pages) return s;
    const res = await extractText(s.blob, s.ext, { JSZip: ['docx', 'pptx', 'odt', 'odp'].includes(s.ext) ? await getJSZip() : undefined });
    s.pages = res.pages; s.paged = res.paged; s.pageCount = res.pageCount; s.hash = s.doc?.content_hash || await sha256Hex(s.blob); s.empty = res.empty; return s;
  }
  function renderResult() {
    const { a, b, d, pagesCmp } = last; const out = main.querySelector('#cmpOut');
    const rows = onlyChanges ? hunks(d.rows, 2) : d.rows; const shown = rows.slice(0, MAX_ROWS);
    const sim = Math.round(similarity(a.pages.join(' '), b.pages.join(' ')) * 100);
    const words = ops => ops.map(o => o.op === '=' ? esc(o.a) : o.op === '-' ? `<del>${esc(o.a)}</del>` : `<ins>${esc(o.b)}</ins>`).join('');
    const left = ops => ops.filter(o => o.op !== '+').map(o => o.op === '=' ? esc(o.a) : `<del>${esc(o.a)}</del>`).join(''), right = ops => ops.filter(o => o.op !== '-').map(o => o.op === '=' ? esc(o.b) : `<ins>${esc(o.b)}</ins>`).join('');
    out.innerHTML = `
      ${a.empty || b.empty ? `<div class="filter-note"><i data-lucide="circle-alert"></i>${esc(a.empty ? a.name : b.name)} has no readable text. Scanned PDFs need OCR (in the file's details) before they can be compared.</div>` : ''}
      <section class="panel cmp-summary"><div class="cmp-stats"><div><strong>${sim}%</strong><span>similar wording</span></div><div class="s-add"><strong>${d.stats.added}</strong><span>lines added</span></div><div class="s-del"><strong>${d.stats.removed}</strong><span>lines removed</span></div><div class="s-chg"><strong>${d.stats.changed}</strong><span>lines changed</span></div></div>
        <table class="meta-table"><thead><tr><th></th><th>Original</th><th>Changed version</th></tr></thead><tbody>
          <tr><th>Name</th><td>${esc(a.name)}</td><td>${esc(b.name)}</td></tr><tr><th>Type</th><td>.${esc(a.ext)}</td><td>.${esc(b.ext)}</td></tr>
          <tr><th>Size</th><td>${fmtSize(a.size)}</td><td>${fmtSize(b.size)}</td></tr><tr><th>${a.paged || b.paged ? 'Pages' : 'Parts'}</th><td>${a.pageCount}</td><td>${b.pageCount}</td></tr>
          <tr><th>Uploaded</th><td>${a.doc ? fmtDate(a.doc.created_at) : 'From this device'}</td><td>${b.doc ? fmtDate(b.doc.created_at) : 'From this device'}</td></tr>
          <tr><th>SHA-256</th><td colspan="2">${a.hash === b.hash ? 'Identical files (same checksum)' : 'Different files'}</td></tr></tbody></table></section>
      ${pagesCmp ? `<section class="panel"><h2 class="panel-title">Pages</h2><ul class="page-cmp">${pagesCmp.map(p => `<li class="pc-${p.status}" title="${p.status === 'changed' ? Math.round(p.similarity * 100) + '% similar' : p.status}"><span>${p.page}</span><small>${{ same: 'Same', changed: 'Changed', added: 'Added', removed: 'Removed' }[p.status]}</small></li>`).join('')}</ul></section>` : ''}
      <section class="panel diff-panel"><div class="panel-head"><h2>Text differences</h2><label class="switch"><input type="checkbox" id="onlyCh" ${onlyChanges ? 'checked' : ''}><span>Only show changes</span></label></div>
        ${d.rows.every(r => r.type === 'same') ? '<p class="muted">The text is identical.</p>' : `<div class="diff" role="table"><div class="diff-head" role="row"><span role="columnheader">Original</span><span role="columnheader">Changed version</span></div>
        ${shown.map(r => r.type === 'skip' ? `<div class="diff-skip" role="row">${plural(r.count, 'unchanged line')}</div>`
          : r.type === 'same' ? `<div class="diff-row same" role="row"><span>${esc(r.a)}</span><span>${esc(r.b)}</span></div>`
          : r.type === 'removed' ? `<div class="diff-row removed" role="row"><span><del>${esc(r.a)}</del></span><span></span></div>`
          : r.type === 'added' ? `<div class="diff-row added" role="row"><span></span><span><ins>${esc(r.b)}</ins></span></div>`
          : `<div class="diff-row changed" role="row"><span>${left(r.words)}</span><span>${right(r.words)}</span></div>`).join('')}</div>
        ${rows.length > MAX_ROWS ? `<p class="hint">Showing the first ${MAX_ROWS} lines of differences.</p>` : ''}`}</section>`;
    icons(out);
    out.querySelector('#onlyCh')?.addEventListener('change', e => { onlyChanges = e.target.checked; renderResult(); });
  }
  main.addEventListener('click', async e => {
    const c = e.target.closest('[data-c]')?.dataset.c; const k = e.target.closest('[data-slot]')?.dataset.slot;
    if (c === 'dev') return e.target.closest('[data-slot]').querySelector('[data-dev]').click();
    if (c === 'lib') { const p = await pickDocuments({ title: 'Choose a document', multiple: false, okLabel: 'Use', filter: { extensions: EXTRACTABLE } }); if (!p) return;
      const body = main.querySelector(`[data-slot="${k}"] .slot-body`); body.innerHTML = `<p class="muted">Loading ${esc(p[0].name)}…</p>`; main.querySelector('[data-c=run]').disabled = true;
      try { await load(k, p[0].name, await fetchDocBlob(p[0]), p[0]); } catch (err) { fail(err); drawSlot(k); } }
    if (c === 'run') {
      const btn = e.target.closest('[data-c]'); btn.disabled = true; btn.classList.add('busy');
      try {
        const [a, b] = [await extract(slots.a), await extract(slots.b)];
        const d = diffText(a.pages.join('\n\n'), b.pages.join('\n\n'));
        last = { a, b, d, pagesCmp: a.paged && b.paged ? comparePages(a.pages, b.pages) : null }; renderResult();
      } catch (err) { fail(err, 'The documents could not be compared.'); }
      finally { btn.disabled = false; btn.classList.remove('busy'); }
    }
  }, { signal });
  main.addEventListener('change', async e => { const inp = e.target.closest('[data-dev]'); if (!inp?.files[0]) return; await load(inp.closest('[data-slot]').dataset.slot, inp.files[0].name, inp.files[0]); inp.value = ''; }, { signal });
}
