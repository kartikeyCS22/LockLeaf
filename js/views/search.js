/* ===== Advanced search: file details and full-text search inside documents ===== */
import { sb, esc, toast } from '../config.js';
import { extOf } from '../files.js';
import { S, docCols, loadTags, loadCollections, loadFolders, folderOptions, fetchDocBlob, runBulk } from '../store.js';
import { pageHead, icons, emptyState, errorBox, skeleton, FILE_KINDS, kindLabel, DOC_CATEGORIES, tagChip, segmented, plural, debounce, iconFor, catClass, fail } from '../ui.js';
import { createFileList } from '../filelist.js';
import { canExtract, extractText } from '../lib/extract.js';
import { getJSZip } from '../lib/loaders.js';
import { href, refresh } from '../router.js';

const P = { q: '', mode: 'files', kinds: [], exts: '', docCats: [], tags: [], tagMode: 'all', folder: '', sub: true, collection: '', minMb: '', maxMb: '', from: '', to: '', openedFrom: '', openedTo: '', fav: false, sort: 'created_at.desc', integrity: false };

export async function render(main, { args, signal }) {
  await Promise.all([loadTags(), loadCollections(), loadFolders()]);
  // #/search/<query>  or a preset: @tag=<id>, @category=<id>, @integrity
  const a0 = args[0];
  if (a0?.startsWith('@')) {
    const [k, v] = a0.slice(1).split('=');
    Object.assign(P, { q: '', mode: 'files', integrity: k === 'integrity', tags: k === 'tag' && v ? [v] : [], docCats: k === 'category' && v ? [v] : [] });
  } else if (a0 !== undefined) P.q = a0;
  const checks = (name, opts, sel) => opts.map(([v, l]) => `<label class="check-pill"><input type="checkbox" data-p="${name}" value="${v}" ${sel.includes(v) ? 'checked' : ''}><span>${esc(l)}</span></label>`).join('');
  main.innerHTML = pageHead({ title: 'Search', sub: 'Combine filters to find exactly what you need, or search the text inside your documents.' }) + `
    <div class="search-top"><div class="search-big"><i data-lucide="search"></i><input type="search" id="sq" value="${esc(P.q)}" placeholder="${P.mode === 'text' ? 'Words inside your documents' : 'Name or description'}" aria-label="Search"></div>${segmented('mode', [['files', 'File details'], ['text', 'Inside documents']], P.mode)}</div>
    <div class="search-layout">
      <aside class="filter-panel" id="filters" ${P.mode === 'text' ? 'hidden' : ''}>
        ${P.integrity ? '<div class="filter-note"><i data-lucide="shield-alert"></i>Showing files that failed an integrity check. <button class="link" data-clear-integrity>Show all</button></div>' : ''}
        <details open><summary>File type</summary><div class="check-grid">${checks('kinds', FILE_KINDS.map(k => [k, kindLabel(k)]), P.kinds)}</div><label class="field">Extensions<input data-p="exts" value="${esc(P.exts)}" placeholder="pdf, docx"></label></details>
        <details ${P.docCats.length ? 'open' : ''}><summary>Category</summary><div class="check-grid">${checks('docCats', DOC_CATEGORIES.map(([id, l]) => [id, l]), P.docCats)}</div></details>
        ${S.tags.length ? `<details ${P.tags.length ? 'open' : ''}><summary>Tags</summary><div class="check-grid">${S.tags.map(t => `<label class="check-chip"><input type="checkbox" data-p="tags" value="${t.id}" ${P.tags.includes(t.id) ? 'checked' : ''}>${tagChip(t)}</label>`).join('')}</div>
          <label class="field inline">Match <select data-p="tagMode"><option value="all" ${P.tagMode === 'all' ? 'selected' : ''}>all selected tags</option><option value="any" ${P.tagMode === 'any' ? 'selected' : ''}>any selected tag</option></select></label></details>` : ''}
        <details ${P.folder || P.collection ? 'open' : ''}><summary>Location</summary><label class="field">Folder<select data-p="folder">${folderOptions(null, P.folder || null, 'Anywhere')}</select></label><label class="check"><input type="checkbox" data-p="sub" ${P.sub ? 'checked' : ''}> Include subfolders</label>
          ${S.collections.length ? `<label class="field">Collection<select data-p="collection"><option value="">Any</option>${S.collections.map(c => `<option value="${c.id}" ${P.collection === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></label>` : ''}</details>
        <details ${P.minMb || P.maxMb ? 'open' : ''}><summary>Size</summary><div class="form-grid"><label class="field">Min (MB)<input type="number" min="0" step="0.1" data-p="minMb" value="${esc(P.minMb)}"></label><label class="field">Max (MB)<input type="number" min="0" step="0.1" data-p="maxMb" value="${esc(P.maxMb)}"></label></div></details>
        <details ${P.from || P.to || P.openedFrom || P.openedTo ? 'open' : ''}><summary>Dates</summary><div class="form-grid"><label class="field">Uploaded from<input type="date" data-p="from" value="${esc(P.from)}"></label><label class="field">to<input type="date" data-p="to" value="${esc(P.to)}"></label>
          <label class="field">Last opened from<input type="date" data-p="openedFrom" value="${esc(P.openedFrom)}"></label><label class="field">to<input type="date" data-p="openedTo" value="${esc(P.openedTo)}"></label></div></details>
        <label class="check"><input type="checkbox" data-p="fav" ${P.fav ? 'checked' : ''}> Favourites only</label>
        <label class="field">Sort<select data-p="sort">${[['created_at.desc', 'Newest first'], ['created_at.asc', 'Oldest first'], ['name.asc', 'Name A–Z'], ['file_size.desc', 'Largest first'], ['file_size.asc', 'Smallest first'], ['last_accessed_at.desc', 'Recently opened']].map(([v, l]) => `<option value="${v}" ${P.sort === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
        <button class="btn ghost sm" data-reset><i data-lucide="rotate-ccw"></i>Reset filters</button>
      </aside>
      <section class="search-results"><p class="result-count" id="rcount" aria-live="polite"></p><div id="results"></div></section>
    </div>`;
  icons(main);
  const results = main.querySelector('#results'), rcount = main.querySelector('#rcount'); let list = null;
  const day = (d, end) => d ? new Date(d + (end ? 'T23:59:59.999' : 'T00:00:00')).toISOString() : null;
  function runFiles() {
    main.querySelector('#filters').hidden = false;
    list = createFileList(results, { signal, query: P.q, showFolder: true,
      empty: emptyState('search-x', 'No files match these filters', 'Remove a filter or try different words.'),
      onChange: ({ total }) => { rcount.textContent = `${plural(total, 'file')} found`; },
      fetch: async (offset, limit) => {
        let q;
        if (P.integrity) q = sb.from('documents').select(docCols(), { count: 'exact' }).is('deleted_at', null).eq('integrity_status', 'mismatch');
        else q = sb.rpc('search_documents', { p_query: P.q || null, p_categories: P.kinds.length ? P.kinds : null, p_extensions: P.exts ? P.exts.split(/[\s,]+/).map(x => x.replace(/^\./, '').toLowerCase()).filter(Boolean) : null,
          p_doc_categories: P.docCats.length ? P.docCats : null, p_tag_ids: P.tags.length ? P.tags : null, p_tag_mode: P.tagMode, p_folder_id: P.folder || null, p_include_subfolders: P.sub,
          p_collection_id: P.collection || null, p_min_size: P.minMb ? Math.round(+P.minMb * 1048576) : null, p_max_size: P.maxMb ? Math.round(+P.maxMb * 1048576) : null,
          p_uploaded_from: day(P.from), p_uploaded_to: day(P.to, true), p_accessed_from: day(P.openedFrom), p_accessed_to: day(P.openedTo, true), p_favourites_only: P.fav }, { count: 'exact' }).select(docCols());
        const [col, dir] = P.sort.split('.');
        const { data, error, count } = await q.order(col, { ascending: dir === 'asc', nullsFirst: false }).order('id').range(offset, offset + limit - 1); if (error) throw error; return { data, count };
      } });
  }
  async function runText() {
    main.querySelector('#filters').hidden = true;
    const { count: notIndexed } = await sb.from('documents').select('id', { count: 'exact', head: true }).is('deleted_at', null).is('text_status', null).in('file_extension', ['pdf', 'docx', 'pptx', 'odt', 'odp', 'txt', 'md', 'csv', 'json', 'html', 'xml', 'rtf']);
    const indexNote = notIndexed ? `<div class="filter-note"><i data-lucide="scan-text"></i>${plural(notIndexed, 'file')} ${notIndexed === 1 ? 'has' : 'have'} not been indexed for text search yet. <button class="btn sm" data-index-all>Index now</button></div>` : '';
    if (!P.q.trim()) { rcount.textContent = ''; results.innerHTML = indexNote + emptyState('text-search', 'Search the text inside your files', 'Type words that appear in a PDF, Word, PowerPoint or text file. Matching pages are shown with the words highlighted.'); return icons(results); }
    results.innerHTML = skeleton(4);
    const { data, error } = await sb.rpc('search_document_text', { p_query: P.q, p_limit: 50, p_offset: 0 });
    if (error) { results.innerHTML = errorBox(error, ''); return icons(results); }
    const rows = data || []; rcount.textContent = rows.length ? `${plural(rows[0].total, 'matching page')}${rows[0].total > rows.length ? `, showing the top ${rows.length}` : ''}` : '';
    const snippet = s => esc(s).replace(/⟦/g, '<mark>').replace(/⟧/g, '</mark>');
    results.innerHTML = indexNote + (rows.length ? `<ul class="text-hits">${rows.map(r => `<li><button class="text-hit" data-doc="${r.document_id}" data-page="${r.page_number}"><span class="file-ico ${catClass({ name: r.name })}"><i data-lucide="${iconFor({ name: r.name })}"></i></span>
      <span class="hit-body"><strong>${esc(r.name)}</strong><span class="hit-page">${extOf(r.name) === 'pdf' || extOf(r.name) === 'pptx' ? `${extOf(r.name) === 'pptx' ? 'Slide' : 'Page'} ${r.page_number}` : `Part ${r.page_number}`}</span><span class="hit-snippet">${snippet(r.snippet)}</span></span></button></li>`).join('')}</ul>`
      : emptyState('search-x', 'No matches inside your documents', 'Check the spelling or try fewer words. Scanned PDFs need OCR before their text can be searched.'));
    icons(results);
  }
  const run = () => P.mode === 'text' ? runText() : runFiles();
  const readFilters = e => { const el = e.target.closest('[data-p]'); if (!el) return false; const k = el.dataset.p;
    if (['kinds', 'docCats', 'tags'].includes(k)) P[k] = [...main.querySelectorAll(`[data-p="${k}"]:checked`)].map(i => i.value);
    else if (el.type === 'checkbox') P[k] = el.checked; else P[k] = el.value; return true; };
  main.addEventListener('change', e => { if (readFilters(e)) list ? list.reload() : run(); }, { signal });
  main.querySelector('#sq').addEventListener('input', debounce(e => { P.q = e.target.value.trim(); run(); }, 350), { signal });
  main.addEventListener('click', async e => {
    const seg = e.target.closest('[data-seg]'); if (seg) { P.mode = seg.dataset.value; main.querySelectorAll('[data-seg]').forEach(b => b.setAttribute('aria-selected', String(b === seg))); main.querySelector('#sq').placeholder = P.mode === 'text' ? 'Words inside your documents' : 'Name or description'; list = null; return run(); }
    if (e.target.closest('[data-reset]')) { Object.assign(P, { kinds: [], exts: '', docCats: [], tags: [], folder: '', collection: '', minMb: '', maxMb: '', from: '', to: '', openedFrom: '', openedTo: '', fav: false, integrity: false }); location.hash = href('search', P.q); return; }
    if (e.target.closest('[data-clear-integrity]')) { P.integrity = false; location.hash = href('search', P.q); return; }
    const hit = e.target.closest('[data-doc]'); if (hit) { const { data } = await sb.from('documents').select('*').eq('id', hit.dataset.doc).maybeSingle(); if (!data) return; const { openViewer } = await import('../pdf.js'); return openViewer(data, { page: +hit.dataset.page }); }
    if (e.target.closest('[data-index-all]')) { e.target.closest('[data-index-all]').disabled = true; await indexAll(); runText(); }
  }, { signal });
  run();
}

export async function indexAll() {
  const { data, error } = await sb.from('documents').select('id,name,original_filename,storage_path,file_extension').is('deleted_at', null).is('text_status', null).limit(200);
  if (error) return fail(error);
  const docs = (data || []).filter(d => canExtract(extOf(d.original_filename || d.name)));
  if (!docs.length) return toast('Everything that can be indexed is already indexed.');
  toast(`Indexing ${plural(docs.length, 'file')}. You can keep working.`);
  await runBulk(docs, 'Text indexing', async d => {
    const ext = extOf(d.original_filename || d.name);
    try {
      const res = await extractText(await fetchDocBlob(d), ext, { dedicatedWorker: true, JSZip: ['docx', 'pptx', 'odt', 'odp'].includes(ext) ? await getJSZip() : undefined });
      const { error: e } = await sb.rpc('save_document_text', { p_document_id: d.id, p_pages: res.pages, p_page_count: res.pageCount, p_method: res.method }); if (e) throw e;
    } catch (err) { await sb.from('documents').update({ text_status: 'failed' }).eq('id', d.id); throw err; }
  }, { concurrency: 2 });
}
