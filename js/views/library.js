/* ===== My Files, Recent, Favourites, Recycle Bin and quick search ===== */
import { sb, esc, fmtDate, TRASH_DAYS, toast } from '../config.js';
import { S, ck, docCols, loadFolders, folderPath, folderOptions, descendants, purgeDocuments } from '../store.js';
import { pageHead, emptyState, icons, modal, confirmDialog, promptDialog, menu, fail, FILE_KINDS, kindLabel, plural } from '../ui.js';
import { createFileList } from '../filelist.js';
import { openUploadPanel } from '../uploads.js';
import { href, go } from '../router.js';

export const F = { sort: 'created_at.desc', cat: '', dateRange: '', sizeRange: '', q: '' };   // persists between views
const TITLES = { files: 'My Files', recent: 'Recent', favourites: 'Favourites', trash: 'Recycle Bin', results: 'Search results' };
const SUBS = { recent: 'Files you opened or downloaded most recently.', favourites: 'Files you starred for quick access.', trash: `Deleted files stay here for ${TRASH_DAYS} days before they are removed for good.` };

function toolbar(mode) {
  if (mode === 'recent') return '';
  const opt = (v, l, cur) => `<option value="${v}" ${cur === v ? 'selected' : ''}>${l}</option>`;
  return `<div class="toolbar" role="group" aria-label="Sort and filter">
    <select data-f="sort" aria-label="Sort">${[['created_at.desc', 'Newest first'], ['created_at.asc', 'Oldest first'], ['name.asc', 'Name A–Z'], ['name.desc', 'Name Z–A'], ['file_size.desc', 'Largest first'], ['file_size.asc', 'Smallest first'], ['last_accessed_at.desc', 'Recently opened']].map(([v, l]) => opt(v, l, F.sort)).join('')}</select>
    <select data-f="cat" aria-label="File type"><option value="">All types</option>${FILE_KINDS.map(k => opt(k, kindLabel(k), F.cat)).join('')}</select>
    <select data-f="dateRange" aria-label="Uploaded"><option value="">Any date</option>${[['1', 'Last 24 hours'], ['7', 'Last 7 days'], ['30', 'Last 30 days'], ['365', 'Last year']].map(([v, l]) => opt(v, l, F.dateRange)).join('')}</select>
    <select data-f="sizeRange" aria-label="Size"><option value="">Any size</option>${[['small', 'Under 1 MB'], ['medium', '1–10 MB'], ['large', 'Over 10 MB']].map(([v, l]) => opt(v, l, F.sizeRange)).join('')}</select>
    <span class="grow"></span>${S.v3 && mode !== 'trash' ? `<a class="btn sm ghost" href="${href('search')}"><i data-lucide="sliders-horizontal"></i>Advanced search</a>` : ''}
    ${mode !== 'trash' ? `<div class="segmented" role="group" aria-label="Layout"><button type="button" data-layout="list" aria-pressed="${localStorage.getItem('ll-mode') !== 'grid'}" aria-label="List view"><i data-lucide="list"></i></button><button type="button" data-layout="grid" aria-pressed="${localStorage.getItem('ll-mode') === 'grid'}" aria-label="Grid view"><i data-lucide="layout-grid"></i></button></div>` : ''}</div>`;
}

function query(mode, folder) {
  return async (offset, limit) => {
    let q = sb.from('documents').select(mode === 'favourites' ? docCols().replace('favorites(id)', 'favorites!inner(id)') : docCols(), { count: 'exact' });
    q = mode === 'trash' ? q.not('deleted_at', 'is', null) : q.is('deleted_at', null);
    const term = F.q.replace(/[%,()*"\\]/g, ' ').trim();
    if (mode === 'results' && term) {
      const ids = S.folders.filter(f => f.name.toLowerCase().includes(term.toLowerCase())).map(f => f.id);
      q = q.or(`name.ilike.%${term}%,file_extension.ilike.${term.replace(/^\./, '')},category.ilike.${term}%${S.v3 ? `,description.ilike.%${term}%` : ''}${ids.length ? `,folder_id.in.(${ids})` : ''}`);
    } else if (mode === 'files') q = folder ? q.eq('folder_id', folder) : q.is('folder_id', null);
    if (mode !== 'recent') {
      if (F.cat) q = q.eq('category', F.cat);
      if (F.dateRange) q = q.gte('created_at', new Date(Date.now() - Number(F.dateRange) * 864e5).toISOString());
      if (F.sizeRange === 'small') q = q.lt('file_size', 1048576); else if (F.sizeRange === 'medium') q = q.gte('file_size', 1048576).lt('file_size', 10485760); else if (F.sizeRange === 'large') q = q.gte('file_size', 10485760);
    }
    if (mode === 'recent') q = q.not('last_accessed_at', 'is', null).order('last_accessed_at', { ascending: false });
    else { const [col, dir] = (mode === 'trash' && F.sort.startsWith('created_at') ? F.sort.replace('created_at', 'deleted_at') : F.sort).split('.'); q = q.order(col, { ascending: dir === 'asc', nullsFirst: false }); }
    const { data, error, count } = await q.order('id').range(offset, offset + limit - 1); if (error) throw error; return { data, count };
  };
}

export async function render(main, { view, args, signal }) {
  const mode = view, folder = mode === 'files' ? (args[0] || null) : null;
  if (mode === 'results') F.q = args[0] || F.q;
  await loadFolders();
  if (folder && !S.folders.some(f => f.id === folder)) { go('files'); return; }
  const actions = mode === 'files' ? `<button class="btn" data-go="newfolder"><i data-lucide="folder-plus"></i>New folder</button><button class="btn primary" data-go="upload"><i data-lucide="upload"></i>Upload files</button>`
    : mode === 'trash' ? `<button class="btn danger" data-go="empty"><i data-lucide="trash"></i>Empty recycle bin</button>` : '';
  const crumbs = mode === 'files' ? `<nav class="crumbs" aria-label="Folder path"><a href="${href('files')}">My Library</a>${folderPath(folder).map(c => `<i data-lucide="chevron-right"></i><a href="${href('files', c.id)}">${esc(c.name)}</a>`).join('')}</nav>` : '';
  const subFolders = mode === 'files' ? S.folders.filter(f => f.parent_id === folder).sort((a, b) => a.name.localeCompare(b.name)) : [];
  main.innerHTML = pageHead({ title: mode === 'results' ? `Results for “${F.q}”` : TITLES[mode], sub: SUBS[mode] || '', actions }) + crumbs +
    (subFolders.length ? `<div class="folder-row">${subFolders.map(f => `<div class="folder-tile" data-fid="${f.id}"><a href="${href('files', f.id)}"><i data-lucide="folder"></i><span>${esc(f.name)}</span></a><button class="icon-btn" data-folder-menu data-menu aria-label="Folder actions for ${esc(f.name)}"><i data-lucide="ellipsis"></i></button></div>`).join('')}</div>` : '') +
    (mode === 'trash' ? '<div id="trashFolders"></div>' : '') + toolbar(mode) + '<div id="fileList"></div>';
  icons(main);
  const empty = mode === 'trash' ? emptyState('trash-2', 'The recycle bin is empty', 'Deleted files appear here so you can restore them.')
    : mode === 'favourites' ? emptyState('star', 'No favourites yet', 'Star a file to keep it one click away.')
    : mode === 'recent' ? emptyState('clock', 'Nothing opened yet', 'Files you open or download will show up here.')
    : mode === 'results' ? emptyState('search-x', 'No files match', 'Try another word, or use Advanced search to search inside documents.', S.v3 ? `<a class="btn" href="${href('search', F.q)}">Advanced search</a>` : '')
    : subFolders.length ? emptyState('folder-open', 'No files in this folder', 'Upload files or move some here.') : emptyState('upload-cloud', 'Your library is empty', 'Upload your first files to get started.', '<button class="btn primary" data-go="upload">Upload files</button>');
  const list = createFileList(main.querySelector('#fileList'), { fetch: query(mode, folder), trash: mode === 'trash', query: mode === 'results' ? F.q : '', empty, signal, showFolder: mode !== 'files' });
  if (mode === 'trash') drawTrashFolders(main, list, signal);

  main.addEventListener('change', e => { const f = e.target.closest('[data-f]'); if (f) { F[f.dataset.f] = f.value; list.reload(); } }, { signal });
  main.addEventListener('click', async e => {
    const lay = e.target.closest('[data-layout]'); if (lay) { localStorage.setItem('ll-mode', lay.dataset.layout); main.querySelectorAll('[data-layout]').forEach(b => b.setAttribute('aria-pressed', String(b === lay))); return list.redraw(); }
    const fm = e.target.closest('[data-folder-menu]'); if (fm) { const f = S.folders.find(x => x.id === fm.closest('[data-fid]').dataset.fid); return menu(fm, [{ act: 'rename', label: 'Rename', icon: 'pencil' }, { act: 'move', label: 'Move', icon: 'folder-input' }, '-', { act: 'del', label: 'Move to recycle bin', icon: 'trash-2', danger: true }], a => folderAction(a, f, folder)); }
    const g = e.target.closest('[data-go]')?.dataset.go; if (!g) return;
    if (g === 'upload') openUploadPanel(folder);
    if (g === 'newfolder') { const n = await promptDialog('New folder', 'Folder name', '', { ok: 'Create folder', max: 120 }); if (!n) return; const { error } = await sb.from('folders').insert({ user_id: S.user.id, name: n, parent_id: folder }); error ? fail(error) : (toast('Folder created.'), go('files', folder)); }
    if (g === 'empty') emptyBin(list, main, signal);
  }, { signal });
}

async function folderAction(act, f, current) {
  try {
    if (act === 'rename') { const n = await promptDialog('Rename folder', 'Folder name', f.name, { ok: 'Rename', max: 120 }); if (!n) return; ck(await sb.from('folders').update({ name: n, updated_at: new Date().toISOString() }).eq('id', f.id)); toast('Folder renamed.'); }
    if (act === 'move') { const to = await modal({ title: 'Move folder', ok: 'Move', body: `<label class="field">Move into<select name="f">${folderOptions(f.id, f.parent_id)}</select></label>`, onOk: d => d.querySelector('[name=f]').value || '' }); if (to === null) return;
      const { error } = await sb.from('folders').update({ parent_id: to || null }).eq('id', f.id); if (error) throw new Error('That folder cannot be moved there.'); toast('Folder moved.'); }
    if (act === 'del') {
      if (!(await confirmDialog('Move folder to the recycle bin?', `“${f.name}” and everything inside it will be kept for ${TRASH_DAYS} days.`, 'Move to recycle bin', { danger: true }))) return;
      const ids = descendants(f.id), now = new Date().toISOString();
      ck(await sb.from('folders').update({ deleted_at: now }).in('id', ids)); ck(await sb.from('documents').update({ deleted_at: now }).in('folder_id', ids).is('deleted_at', null));
      toast('Folder moved to the recycle bin.'); if (ids.includes(current)) return go('files', f.parent_id);
    }
    go('files', current);
  } catch (e) { fail(e); }
}

/* ---------- recycle bin folders ---------- */
let trashFolders = [];
async function drawTrashFolders(main, list, signal) {
  const box = main.querySelector('#trashFolders');
  const { data, error } = await sb.from('folders').select('*').not('deleted_at', 'is', null); if (error) return fail(error);
  trashFolders = data || [];
  const tops = trashFolders.filter(f => !trashFolders.some(p => p.id === f.parent_id && p.deleted_at === f.deleted_at));
  box.innerHTML = tops.length ? `<section class="panel flush"><h2 class="panel-title">Folders</h2><ul class="row-list">${tops.map(f => `<li data-tid="${f.id}"><span class="file-ico"><i data-lucide="folder"></i></span><span class="row-main"><strong>${esc(f.name)}</strong><small>Deleted ${fmtDate(f.deleted_at)}</small></span><span class="row-acts"><button class="btn sm" data-tf="restore">Restore</button><button class="btn sm danger" data-tf="purge">Delete forever</button></span></li>`).join('')}</ul></section><h2 class="section-title">Files</h2>` : '';
  icons(box);
  box.onclick = async e => {
    const b = e.target.closest('[data-tf]'); if (!b) return; const f = trashFolders.find(x => x.id === b.closest('[data-tid]').dataset.tid);
    const same = trashFolders.filter(x => x.deleted_at === f.deleted_at), ids = [f.id]; for (let i = 0; i < ids.length; i++) same.filter(x => x.parent_id === ids[i]).forEach(x => ids.push(x.id));
    try {
      if (b.dataset.tf === 'restore') {
        ck(await sb.from('folders').update({ deleted_at: null }).in('id', ids)); ck(await sb.from('documents').update({ deleted_at: null }).in('folder_id', ids).eq('deleted_at', f.deleted_at));
        await loadFolders(); if (f.parent_id && !S.folders.some(x => x.id === f.parent_id)) ck(await sb.from('folders').update({ parent_id: null }).eq('id', f.id));
        toast('Folder restored.');
      } else {
        if (!(await confirmDialog('Delete folder forever?', `“${f.name}” and all files in it will be deleted permanently. This cannot be undone.`, 'Delete forever', { danger: true }))) return;
        await purgeFolders([f.id]); toast('Folder deleted permanently.');
      }
      drawTrashFolders(main, list, signal); list.reload();
    } catch (err) { fail(err); }
  };
}
export async function purgeFolders(rootIds, all = trashFolders) {
  const ids = []; rootIds.forEach(r => { const o = [r]; for (let i = 0; i < o.length; i++) all.filter(x => x.parent_id === o[i]).forEach(x => o.push(x.id)); ids.push(...o); });
  const { data: docs, error } = await sb.from('documents').select('id,storage_path').in('folder_id', ids).not('deleted_at', 'is', null); if (error) throw error;
  await purgeDocuments(docs || []);
  for (const id of [...ids].reverse()) ck(await sb.from('folders').delete().eq('id', id));
}
async function emptyBin(list, main, signal) {
  if (!(await confirmDialog('Empty the recycle bin?', 'Every file and folder in the recycle bin will be deleted permanently. This cannot be undone.', 'Empty recycle bin', { danger: true }))) return;
  try {
    const { data, error } = await sb.from('documents').select('id,storage_path').not('deleted_at', 'is', null); if (error) throw error;
    const n = await purgeDocuments(data || []);
    const { data: folders } = await sb.from('folders').select('*').not('deleted_at', 'is', null);
    if (folders?.length) await purgeFolders(folders.filter(f => !folders.some(p => p.id === f.parent_id)).map(f => f.id), folders);
    toast(`Recycle bin emptied (${plural(n, 'file')}).`); drawTrashFolders(main, list, signal); list.reload();
  } catch (e) { fail(e); }
}
