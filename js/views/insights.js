/* ===== Storage insights: real usage analytics and SHA-256 duplicate detection ===== */
import { sb, esc, fmtSize, fmtDate, toast, TRASH_DAYS } from '../config.js';
import { sha256Hex } from '../files.js';
import { S, fetchDocBlob, folderName, loadFolders } from '../store.js';
import { pageHead, icons, emptyState, errorBox, skeleton, segmented, kindLabel, iconFor, catClass, relTime, confirmDialog, fail, plural } from '../ui.js';
import { href } from '../router.js';
import { docAction } from '../actions.js';

const KIND_COLOR = { document: '#3F72AF', spreadsheet: '#2F8F5B', presentation: '#D9783F', image: '#8A6BB0', archive: '#A7834A', audio: '#C25E8B', video: '#C9574B', code: '#2E8B84', other: '#7B858B' };
let hashing = null;

export async function render(main, { args, signal }) {
  const tab = args[0] === 'duplicates' ? 'duplicates' : 'overview';
  await loadFolders();
  main.innerHTML = pageHead({ title: 'Storage insights', sub: 'Where your space goes, based on the files actually stored in your account.' }) +
    `<div class="tabs-row">${segmented('tab', [['overview', 'Usage'], ['duplicates', 'Duplicates']], tab)}</div><div id="ins">${skeleton(5)}</div>`;
  icons(main);
  const box = main.querySelector('#ins');
  main.addEventListener('click', e => { const s = e.target.closest('[data-seg]'); if (s) location.hash = href('insights', s.dataset.value === 'duplicates' ? 'duplicates' : ''); }, { signal });
  try { tab === 'overview' ? await overview(box, signal) : await duplicates(box, signal); }
  catch (e) { box.innerHTML = errorBox(e, ''); icons(box); }
}

async function overview(box, signal) {
  const { data: a, error } = await sb.rpc('storage_analytics'); if (error) throw error;
  const u = a.usage, quota = u.quota, pct = u.total / quota * 100;
  const parts = [['Files', u.live, '#16866A'], ['Recycle bin', u.trash, '#B9BFB8'], ['Versions', u.versions, '#8FA39D'], ['Private Vault', u.vault, '#4E7A70'], ['Being received', u.reserved, '#3E6A8A']].filter(p => p[1] > 0);
  const maxCat = Math.max(1, ...a.by_category.map(c => c.bytes)), maxExt = Math.max(1, ...a.by_extension.map(c => c.count)), maxMonth = Math.max(1, ...a.monthly_uploads.map(m => m.bytes));
  const monthLabel = m => new Date(m + '-01T00:00:00').toLocaleDateString(undefined, { month: 'short' });
  box.innerHTML = `
    <section class="panel usage-panel"><div class="usage-figures"><div><span class="muted">Used</span><strong>${fmtSize(u.total)}</strong></div><div><span class="muted">Available</span><strong>${fmtSize(Math.max(0, quota - u.total))}</strong></div><div><span class="muted">Capacity</span><strong>${fmtSize(quota)}</strong></div><div><span class="muted">Files</span><strong>${a.file_count}</strong></div><div><span class="muted">Folders</span><strong>${a.folder_count}</strong></div></div>
      <div class="meter big filled" role="meter" aria-valuemin="0" aria-valuemax="${quota}" aria-valuenow="${u.total}" aria-label="${Math.round(pct)}% used">${parts.map(([l, b, c]) => `<span style="--w:${b / quota * 100}%;--c:${c}" title="${esc(l)}: ${fmtSize(b)}"></span>`).join('')}</div>
      <ul class="meter-legend">${parts.map(([l, b, c]) => `<li><i style="--c:${c}"></i>${esc(l)} <span>${fmtSize(b)}</span></li>`).join('')}</ul>
      ${u.trash ? `<p class="hint">${fmtSize(u.trash)} is in the recycle bin (${a.trash_count} files). It still counts toward your storage until it is deleted, automatically after ${TRASH_DAYS} days. <a class="link" href="${href('trash')}">Open recycle bin</a></p>` : ''}</section>
    <div class="insight-grid">
      <section class="panel"><h2 class="panel-title">By file type</h2>${a.by_category.length ? `<ul class="bar-list">${a.by_category.map(c => `<li><span class="bl-label">${esc(kindLabel(c.category))}<small>${plural(c.count, 'file')}</small></span><span class="bl-track"><span style="--w:${c.bytes / maxCat * 100}%;--c:${KIND_COLOR[c.category] || KIND_COLOR.other}"></span></span><span class="bl-val">${fmtSize(c.bytes)}</span></li>`).join('')}</ul>` : emptyState('pie-chart', 'No files yet')}</section>
      <section class="panel"><h2 class="panel-title">Files by format</h2>${a.by_extension.length ? `<ul class="bar-list">${a.by_extension.slice(0, 10).map(c => `<li><span class="bl-label">.${esc(c.ext)}</span><span class="bl-track"><span style="--w:${c.count / maxExt * 100}%;--c:#5B7F78"></span></span><span class="bl-val">${c.count}</span></li>`).join('')}</ul>` : emptyState('file', 'No files yet')}</section>
      <section class="panel"><h2 class="panel-title">Largest files</h2>${a.largest.length ? `<ul class="row-list dense">${a.largest.map(d => `<li><button class="row-main" data-open="${d.id}"><span class="file-ico ${catClass(d)}"><i data-lucide="${iconFor(d)}"></i></span><span><strong>${esc(d.name)}</strong></span></button><span class="row-val">${fmtSize(d.file_size)}</span></li>`).join('')}</ul>` : emptyState('file', 'No files yet')}</section>
      <section class="panel"><h2 class="panel-title">Recent uploads</h2>${a.recent.length ? `<ul class="row-list dense">${a.recent.map(d => `<li><button class="row-main" data-open="${d.id}"><span class="file-ico ${catClass(d)}"><i data-lucide="${iconFor(d)}"></i></span><span><strong>${esc(d.name)}</strong><small>${esc(relTime(d.created_at))}</small></span></button><span class="row-val">${fmtSize(d.file_size)}</span></li>`).join('')}</ul>` : emptyState('upload', 'No uploads yet')}</section>
      <section class="panel span-2"><h2 class="panel-title">Uploads per month</h2><p class="hint">Bytes uploaded each month for files still in your account (including the recycle bin). Files deleted permanently are not counted, so this is not a full history.</p>
        <div class="month-chart" role="img" aria-label="Uploads per month over the last 12 months">${a.monthly_uploads.map(m => `<div class="mc-col" title="${esc(monthLabel(m.month))}: ${fmtSize(m.bytes)}, ${plural(m.count, 'file')}"><span class="mc-bar" style="--h:${m.bytes / maxMonth * 100}%"></span><span class="mc-label">${esc(monthLabel(m.month))}</span></div>`).join('')}</div></section>
    </div>`;
  icons(box);
  box.addEventListener('click', async e => { const o = e.target.closest('[data-open]'); if (!o) return; const { data } = await sb.from('documents').select('*').eq('id', o.dataset.open).maybeSingle(); if (data) docAction('open', data); }, { signal });
}

async function duplicates(box, signal) {
  const load = async () => {
    const { data, error } = await sb.rpc('duplicate_groups'); if (error) throw error;
    const groups = data.groups || [], total = groups.reduce((s, g) => s + g.recoverable, 0);
    box.innerHTML = `
      ${data.missing_checksums ? `<div class="filter-note"><i data-lucide="fingerprint"></i><span>${plural(data.missing_checksums, 'file')} uploaded before LockLeaf 3.0 ${data.missing_checksums === 1 ? 'has' : 'have'} no checksum, so ${data.missing_checksums === 1 ? 'it' : 'they'} can't be compared yet.</span><button class="btn sm" data-dup="hash">${hashing ? 'Calculating…' : 'Calculate checksums'}</button></div>` : ''}
      <section class="panel dup-summary"><div><strong>${plural(groups.length, 'group')} of identical files</strong><p class="muted">Files are identical only when their SHA-256 checksums match, whatever their names. Nothing is deleted unless you choose it.</p></div><div class="dup-total"><span class="muted">Space you could recover</span><strong>${fmtSize(total)}</strong></div></section>
      ${groups.length ? groups.map((g, gi) => `<section class="panel dup-group" data-g="${gi}"><header><strong>${plural(g.count, 'identical file')}</strong><span class="muted">${fmtSize(g.size)} each, ${fmtSize(g.recoverable)} recoverable</span><code title="SHA-256">${esc(g.hash.slice(0, 16))}…</code><span class="grow"></span><button class="btn sm ghost" data-dup="keep-oldest">Select all but the oldest</button></header>
        <ul class="row-list">${g.files.map((f, i) => `<li><label class="row-check"><input type="checkbox" data-dup-file="${f.id}" aria-label="Select ${esc(f.name)}"></label><button class="row-main" data-open="${f.id}"><span class="file-ico ${catClass(f)}"><i data-lucide="${iconFor(f)}"></i></span><span><strong>${esc(f.name)}</strong><small>${esc(folderName(f.folder_id))}, uploaded ${fmtDate(f.created_at)}${f.last_accessed_at ? `, opened ${esc(relTime(f.last_accessed_at))}` : ''}${i === 0 ? ', oldest copy' : ''}</small></span></button><span class="row-val">.${esc(f.file_extension || '')}</span></li>`).join('')}</ul></section>`).join('')
        + `<div class="sticky-actions"><span id="dupSel" class="muted">No files selected</span><button class="btn danger" data-dup="delete" disabled>Move selected to recycle bin</button></div>`
        : emptyState('copy-check', 'No duplicates found', data.missing_checksums ? 'Calculate checksums for older files to check them too.' : 'Every file in your library is unique.')}`;
    icons(box); box._groups = groups;
  };
  await load();
  const sel = () => [...box.querySelectorAll('[data-dup-file]:checked')].map(i => i.dataset.dupFile);
  const syncSel = () => { const ids = sel(), files = (box._groups || []).flatMap(g => g.files).filter(f => ids.includes(f.id)); const s = box.querySelector('#dupSel'); if (s) s.textContent = ids.length ? `${plural(ids.length, 'file')} selected, ${fmtSize(files.reduce((a, f) => a + f.file_size, 0))}` : 'No files selected'; const b = box.querySelector('[data-dup=delete]'); if (b) b.disabled = !ids.length; };
  box.addEventListener('change', syncSel, { signal });
  box.addEventListener('click', async e => {
    const o = e.target.closest('[data-open]'); if (o) { const { data } = await sb.from('documents').select('*').eq('id', o.dataset.open).maybeSingle(); if (data) docAction('open', data); return; }
    const a = e.target.closest('[data-dup]')?.dataset.dup; if (!a) return;
    if (a === 'keep-oldest') { const g = e.target.closest('[data-g]'); g.querySelectorAll('[data-dup-file]').forEach((c, i) => { c.checked = i > 0; }); syncSel(); }
    if (a === 'delete') {
      const ids = sel(); const groups = box._groups || [];
      if (groups.some(g => g.files.every(f => ids.includes(f.id)))) { if (!(await confirmDialog('Delete every copy?', 'You selected all copies of at least one file. If you continue, no copy of it will remain outside the recycle bin.', 'Continue', { danger: true }))) return; }
      if (!(await confirmDialog(`Move ${plural(ids.length, 'file')} to the recycle bin?`, `You can restore them for ${TRASH_DAYS} days. Their space is freed when they are deleted from the recycle bin.`, 'Move to recycle bin', { danger: true }))) return;
      const { error } = await sb.from('documents').update({ deleted_at: new Date().toISOString() }).in('id', ids).is('deleted_at', null); if (error) return fail(error);
      toast(`Moved ${plural(ids.length, 'file')} to the recycle bin.`); load();
    }
    if (a === 'hash') { if (hashing) return; hashing = computeChecksums(() => load().catch(() => {})).finally(() => { hashing = null; load().catch(() => {}); }); load(); }
  }, { signal });
}

async function computeChecksums(onStep) {
  const { data, error } = await sb.from('documents').select('id,name,storage_path,content_hash').is('deleted_at', null).is('content_hash', null).limit(500); if (error) return fail(error);
  let done = 0, failed = 0;
  for (const d of data || []) {
    try { const h = await sha256Hex(await fetchDocBlob(d)); const { error: e } = await sb.from('documents').update({ content_hash: h, integrity_status: 'verified', integrity_checked_at: new Date().toISOString() }).eq('id', d.id); if (e) throw e; done++; }
    catch { failed++; }
    if ((done + failed) % 10 === 0) onStep();
  }
  toast(`Checksums recorded for ${plural(done, 'file')}${failed ? `; ${failed} could not be read` : ''}.`, failed ? 'err' : 'ok');
}
