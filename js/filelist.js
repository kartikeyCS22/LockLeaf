/* ===== Reusable file list: table/grid, selection, bulk actions, load more ===== */
import { esc, fmtSize, fmtDate } from './config.js';
import { S, folderName, tagById } from './store.js';
import { icons, iconFor, catClass, extLabel, tagChip, highlight, relTime, errorBox, emptyState, plural } from './ui.js';
import { docAction, bulkAction, openMenu } from './actions.js';

const BULK = [
  { act: 'download', label: 'Download', icon: 'download' }, { act: 'move', label: 'Move', icon: 'folder-input' }, { act: 'copy', label: 'Copy', icon: 'copy', v3: true },
  { act: 'tag', label: 'Add tags', icon: 'tag', v3: true }, { act: 'untag', label: 'Remove tags', icon: 'tag', v3: true }, { act: 'collect', label: 'Add to collection', icon: 'layers', v3: true },
  { act: 'send', label: 'Send', icon: 'send', v3: true }, { act: 'delete', label: 'Delete', icon: 'trash-2', danger: true }];
const BULK_TRASH = [{ act: 'restore', label: 'Restore', icon: 'undo-2' }, { act: 'purge', label: 'Delete forever', icon: 'trash', danger: true }];

export function createFileList(el, { fetch, trash = false, collectionId = null, query = '', empty, pageSize = 50, signal, onChange, showFolder = true } = {}) {
  let items = [], total = 0, loading = false, error = null; const selected = new Set();
  const mode = () => localStorage.getItem('ll-mode') === 'grid' && !trash ? 'grid' : 'list';
  el.innerHTML = '<div class="bulk-bar" hidden></div><div class="file-list-body"></div><div class="list-more"></div>';
  const body = el.querySelector('.file-list-body'), bar = el.querySelector('.bulk-bar'), more = el.querySelector('.list-more');
  const ctx = { reload: () => api.reload(), collectionId };

  function tagsOf(d) { return (d.document_tags || []).map(t => tagById(t.tag_id)).filter(Boolean).slice(0, 3).map(t => tagChip(t)).join(''); }
  const integrityIcon = d => d.integrity_status === 'mismatch' ? '<span class="integ bad" title="Does not match its checksum"><i data-lucide="shield-alert"></i></span>' : d.integrity_status === 'verified' ? '<span class="integ ok" title="SHA-256 verified"><i data-lucide="shield-check"></i></span>' : '';
  const nameCell = d => `<a href="#" class="file-name ${catClass(d)}" data-row-act="${trash ? 'details' : 'open'}"><span class="file-ico ${catClass(d)}"><i data-lucide="${iconFor(d)}"></i></span><span class="file-name-text"><span class="fn">${highlight(d.name, query)}</span>${integrityIcon(d)}<span class="fn-sub">${esc(extLabel(d))}, ${fmtSize(d.file_size)}</span></span></a>${S.v3 ? `<span class="row-tags">${tagsOf(d)}</span>` : ''}`;
  const rowActions = d => trash ? `<button class="btn sm" data-row-act="restore">Restore</button><button class="btn sm danger" data-row-act="purge">Delete forever</button>`
    : `<button class="icon-btn fav ${d.favorites?.length ? 'on' : ''}" data-row-act="fav" aria-label="${d.favorites?.length ? 'Remove from favourites' : 'Add to favourites'}" aria-pressed="${!!d.favorites?.length}"><i data-lucide="star"></i></button><button class="icon-btn" data-row-act="download" aria-label="Download"><i data-lucide="download"></i></button><button class="icon-btn" data-row-act="more" data-menu aria-label="More actions for ${esc(d.name)}"><i data-lucide="ellipsis-vertical"></i></button>`;
  function table() {
    return `<div class="table-wrap"><table class="file-table"><thead><tr><th class="c-check"><input type="checkbox" data-select-all aria-label="Select all"></th><th>Name</th>${showFolder ? '<th class="c-folder">Folder</th>' : ''}<th class="c-size">Size</th><th class="c-date">${trash ? 'Deleted' : 'Uploaded'}</th><th class="c-date c-opened">Last opened</th><th class="c-acts"><span class="sr-only">Actions</span></th></tr></thead><tbody>
      ${items.map(d => `<tr data-id="${d.id}" class="${selected.has(d.id) ? 'selected' : ''}"><td class="c-check"><input type="checkbox" data-select="${d.id}" ${selected.has(d.id) ? 'checked' : ''} aria-label="Select ${esc(d.name)}"></td>
        <td class="c-name">${nameCell(d)}</td>${showFolder ? `<td class="c-folder">${esc(folderName(d.folder_id))}</td>` : ''}<td class="c-size">${fmtSize(d.file_size)}</td><td class="c-date">${fmtDate(trash ? d.deleted_at : d.created_at)}</td><td class="c-date c-opened">${d.last_accessed_at ? esc(relTime(d.last_accessed_at)) : '—'}</td><td class="c-acts">${rowActions(d)}</td></tr>`).join('')}</tbody></table></div>`;
  }
  function grid() {
    return `<div class="file-grid">${items.map(d => `<article class="file-card ${selected.has(d.id) ? 'selected' : ''}" data-id="${d.id}"><label class="card-check"><input type="checkbox" data-select="${d.id}" ${selected.has(d.id) ? 'checked' : ''} aria-label="Select ${esc(d.name)}"></label>
      <a href="#" class="card-thumb ${catClass(d)}" data-row-act="open"><i data-lucide="${iconFor(d)}"></i><span>${esc(extLabel(d))}</span></a>
      <div class="card-meta"><a href="#" data-row-act="open" class="card-name" title="${esc(d.name)}">${highlight(d.name, query)}</a><small>${fmtSize(d.file_size)}, ${fmtDate(d.created_at)}</small><div class="card-acts">${rowActions(d)}</div></div></article>`).join('')}</div>`;
  }
  function draw() {
    if (error) { body.innerHTML = errorBox(error, ''); icons(body); return; }
    body.innerHTML = items.length ? (mode() === 'grid' ? grid() : table()) : (empty || emptyState('files', 'Nothing here yet'));
    more.innerHTML = items.length < total ? `<button class="btn ghost" data-more>Show ${Math.min(pageSize, total - items.length)} more of ${total - items.length}</button>` : items.length > 12 ? `<p class="list-count">${plural(total, 'file')}</p>` : '';
    drawBar(); icons(el);
  }
  function drawBar() {
    const n = selected.size; bar.hidden = !n;
    const all = body.querySelector('[data-select-all]'); if (all) { all.checked = n > 0 && items.every(d => selected.has(d.id)); all.indeterminate = n > 0 && !all.checked; }
    if (!n) return;
    const acts = (trash ? BULK_TRASH : BULK.filter(b => !b.v3 || S.v3)).concat(collectionId && !trash ? [{ act: 'uncollect', label: 'Remove from collection', icon: 'minus-circle' }] : []);
    const bytes = items.filter(d => selected.has(d.id)).reduce((a, d) => a + d.file_size, 0);
    bar.innerHTML = `<span class="bulk-count"><strong>${n}</strong> selected <small>${fmtSize(bytes)}</small></span><div class="bulk-acts">${acts.map(a => `<button class="btn sm ${a.danger ? 'danger' : 'ghost'}" data-bulk="${a.act}"><i data-lucide="${a.icon}"></i><span>${a.label}</span></button>`).join('')}</div><button class="btn sm ghost" data-bulk-clear>Clear</button>`;
    icons(bar);
  }
  async function load(append = false) {
    if (loading) return; loading = true; error = null;
    if (!append) { items = []; body.innerHTML = '<div class="skeleton-list">' + '<div class="skel"></div>'.repeat(6) + '</div>'; }
    try { const { data, count } = await fetch(items.length, pageSize); const seen = new Set(items.map(d => d.id)); items = items.concat((data || []).filter(d => !seen.has(d.id))); total = count ?? items.length; }
    catch (e) { error = e; console.warn(e); }
    loading = false;
    for (const id of [...selected]) if (!items.some(d => d.id === id)) selected.delete(id);
    draw(); onChange?.({ total, items });
  }
  el.addEventListener('click', e => {
    if (e.target.closest('[data-more]')) return load(true);
    if (e.target.closest('[data-bulk-clear]')) { selected.clear(); return draw(); }
    const b = e.target.closest('[data-bulk]'); if (b) { const docs = items.filter(d => selected.has(d.id)); return bulkAction(b.dataset.bulk, docs, { reload: () => { selected.clear(); return api.reload(); }, collectionId }); }
    const ra = e.target.closest('[data-row-act]'); if (!ra) return; e.preventDefault();
    const doc = items.find(d => d.id === ra.closest('[data-id]')?.dataset.id); if (!doc) return;
    if (ra.dataset.rowAct === 'more') return openMenu(ra, doc, ctx, { inCollection: !!collectionId });
    docAction(ra.dataset.rowAct, doc, ctx);
  }, { signal });
  el.addEventListener('change', e => {
    const all = e.target.closest('[data-select-all]'); if (all) { items.forEach(d => all.checked ? selected.add(d.id) : selected.delete(d.id)); return draw(); }
    const s = e.target.closest('[data-select]'); if (!s) return; s.checked ? selected.add(s.dataset.select) : selected.delete(s.dataset.select);
    s.closest('tr, .file-card')?.classList.toggle('selected', s.checked); drawBar();
  }, { signal });
  const api = { reload: () => load(false), get items() { return items; }, get total() { return total; }, redraw: draw };
  load();
  return api;
}
