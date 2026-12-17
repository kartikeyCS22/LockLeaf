/* ===== Overview ===== */
import { sb, esc, fmtSize, QUOTA } from '../config.js';
import { S, usage, loadFolders, refreshBadges } from '../store.js';
import { icons, iconFor, catClass, extLabel, relTime, emptyState, kindLabel, plural, fail, promptDialog } from '../ui.js';
import { href, go } from '../router.js';
import { activityItem, fetchActivity, clearAllActivity } from './activity.js';
import { openUploadPanel } from '../uploads.js';
import { docAction } from '../actions.js';

const KIND_COLOR = { document: '#3F72AF', spreadsheet: '#2F8F5B', presentation: '#D9783F', image: '#8A6BB0', archive: '#A7834A', audio: '#C25E8B', video: '#C9574B', code: '#2E8B84', other: '#7B858B' };
const greeting = () => { const h = new Date().getHours(); return h < 5 ? 'Working late' : h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening'; };

export async function render(main, { signal }) {
  await loadFolders();
  const v3 = S.v3;
  const [an, recent, acts, favs, dups, mismatch, pendingSug] = await Promise.all([
    v3 ? sb.rpc('storage_analytics') : Promise.resolve({ data: null }),
    sb.from('documents').select('*, favorites(id)').is('deleted_at', null).not('last_accessed_at', 'is', null).order('last_accessed_at', { ascending: false }).limit(6),
    fetchActivity(0, 5),
    sb.from('favorites').select('id', { count: 'exact', head: true }),
    v3 ? sb.rpc('duplicate_groups') : Promise.resolve({ data: null }),
    v3 ? sb.from('documents').select('id', { count: 'exact', head: true }).is('deleted_at', null).eq('integrity_status', 'mismatch') : Promise.resolve({ count: 0 }),
    v3 ? sb.from('documents').select('id,classification').is('deleted_at', null).eq('classification->>status', 'pending').limit(100) : Promise.resolve({ data: [] }),
    refreshBadges().catch(() => {})]);
  for (const r of [an, recent, acts]) if (r.error) throw r.error;
  const a = an.data;
  const used = a ? a.usage.total : await usage(); const quota = a?.usage.quota || QUOTA, pct = Math.min(100, used / quota * 100);
  const files = a ? a.file_count : (await sb.from('documents').select('id', { count: 'exact', head: true }).is('deleted_at', null)).count || 0;
  const segs = a ? [...a.by_category.map(c => ({ label: kindLabel(c.category), bytes: c.bytes, color: KIND_COLOR[c.category] || KIND_COLOR.other })),
    ...(a.usage.trash ? [{ label: 'Recycle bin', bytes: a.usage.trash, color: '#B9BFB8' }] : []), ...(a.usage.versions ? [{ label: 'Versions', bytes: a.usage.versions, color: '#8FA39D' }] : []), ...(a.usage.vault ? [{ label: 'Vault', bytes: a.usage.vault, color: '#4E7A70' }] : [])] : [];

  // Needs attention: built only from real records
  const attention = [];
  if (S.badges.incoming) attention.push({ icon: 'inbox', tone: 'transit', title: `${plural(S.badges.incoming, 'incoming transfer')} waiting`, text: 'Review the files and accept or reject them.', href: href('incoming') });
  if (pendingSug.data?.length) attention.push({ icon: 'sparkles', tone: 'leaf', title: `${plural(pendingSug.data.length, 'classification suggestion')} to review`, text: 'Approve categories, tags and folders for new uploads.', href: href('classify') });
  const sensitive = (pendingSug.data || []).filter(d => d.classification?.sensitive?.length).length;
  if (sensitive) attention.push({ icon: 'lock-keyhole', tone: 'amber', title: `${plural(sensitive, 'file')} may contain ID or card numbers`, text: 'Consider keeping these in the Private Vault.', href: href('classify') });
  if (mismatch.count) attention.push({ icon: 'shield-alert', tone: 'coral', title: `${plural(mismatch.count, 'file')} failed an integrity check`, text: 'The stored copy does not match its checksum.', href: href('search', '@integrity') });
  if (pct >= 80) attention.push({ icon: 'hard-drive', tone: 'amber', title: `Storage is ${Math.round(pct)}% full`, text: `${fmtSize(Math.max(0, quota - used))} left.`, href: href('insights') });
  const dupBytes = (dups.data?.groups || []).reduce((s, g) => s + g.recoverable, 0);
  if (dupBytes) attention.push({ icon: 'copy', tone: 'neutral', title: `${fmtSize(dupBytes)} in duplicate files`, text: `${plural(dups.data.groups.length, 'group')} of identical files found by SHA-256.`, href: href('insights', 'duplicates') });
  if (a?.missing_checksums) attention.push({ icon: 'fingerprint', tone: 'neutral', title: `${plural(a.missing_checksums, 'older file')} without a checksum`, text: 'Record checksums to enable integrity checks and duplicate detection.', href: href('insights', 'duplicates') });

  main.innerHTML = `
    <header class="overview-head"><div><h1>${greeting()}${S.name ? `, ${esc(S.name.split(' ')[0])}` : ''}</h1><p>${plural(files, 'file')} in ${plural(S.folders.length, 'folder')}, ${plural(favs.count || 0, 'favourite')}.</p></div>
      <div class="page-actions"><button class="btn" data-o="folder"><i data-lucide="folder-plus"></i>New folder</button><button class="btn primary" data-o="upload"><i data-lucide="upload"></i>Upload files</button></div></header>
    <section class="storage-strip" aria-label="Storage">
      <div class="storage-line"><strong>${fmtSize(used)}</strong><span>of ${fmtSize(quota)} used</span><span class="grow"></span><span class="muted">${fmtSize(Math.max(0, quota - used))} free</span>${v3 ? `<a href="${href('insights')}" class="link">Storage insights</a>` : ''}</div>
      <div class="meter" role="meter" aria-valuemin="0" aria-valuemax="${quota}" aria-valuenow="${used}" aria-label="${Math.round(pct)}% of storage used">${segs.length ? segs.map(s => `<span style="--w:${s.bytes / quota * 100}%;--c:${s.color}" title="${esc(s.label)}: ${fmtSize(s.bytes)}"></span>`).join('') : `<span style="--w:${pct}%;--c:var(--leaf)"></span>`}</div>
      ${segs.length ? `<ul class="meter-legend">${segs.slice(0, 7).map(s => `<li><i style="--c:${s.color}"></i>${esc(s.label)} <span>${fmtSize(s.bytes)}</span></li>`).join('')}</ul>` : ''}
    </section>
    <div class="overview-grid">
      <section class="panel recent-docs"><div class="panel-head"><h2>Recently opened</h2><a href="${href('recent')}" class="link">View all</a></div>
        ${recent.data?.length ? `<ul class="doc-tiles">${recent.data.map(d => `<li><button class="doc-tile" data-open="${d.id}"><span class="file-ico ${catClass(d)}"><i data-lucide="${iconFor(d)}"></i></span><span class="doc-tile-text"><strong title="${esc(d.name)}">${esc(d.name)}</strong><small>${esc(extLabel(d))}, opened ${esc(relTime(d.last_accessed_at))}</small></span></button></li>`).join('')}</ul>`
          : emptyState('file-clock', 'Nothing opened yet', 'Files you open will appear here for quick access.')}</section>
      <section class="panel attention"><div class="panel-head"><h2>Needs attention</h2></div>
        ${attention.length ? `<ul class="attention-list">${attention.map(x => `<li><a href="${x.href}" class="t-${x.tone}"><span class="att-ico"><i data-lucide="${x.icon}"></i></span><span><strong>${esc(x.title)}</strong><small>${esc(x.text)}</small></span><i data-lucide="chevron-right" class="att-go"></i></a></li>`).join('')}</ul>`
          : `<div class="all-clear"><i data-lucide="circle-check"></i><p>All clear. Nothing needs your attention.</p></div>`}</section>
      <section class="panel recent-activity"><div class="panel-head"><h2>Recent activity</h2><div class="panel-links">${v3 && acts.data?.length ? '<button class="link danger-link" data-o="clear">Clear</button>' : ''}<a href="${href('activity')}" class="link">View all</a></div></div>
        ${acts.data?.length ? `<ul class="act-list compact">${acts.data.map(x => activityItem(x)).join('')}</ul>` : emptyState('clock-3', 'No activity yet', 'Uploads, downloads and changes will show up here.')}</section>
      <section class="panel quick"><div class="panel-head"><h2>Quick actions</h2></div><div class="quick-grid">
        <button data-o="upload"><i data-lucide="upload"></i>Upload files</button>
        ${v3 ? `<a href="${href('send')}"><i data-lucide="send"></i>Send files</a><a href="${href('pdf-tools')}"><i data-lucide="file-cog"></i>PDF tools</a><a href="${href('search')}"><i data-lucide="text-search"></i>Search inside files</a><a href="${href('vault')}"><i data-lucide="lock-keyhole"></i>Private Vault</a><a href="${href('collections')}"><i data-lucide="layers"></i>Collections</a>` : ''}
      </div></section>
    </div>`;
  icons(main);
  requestAnimationFrame(() => main.querySelector('.meter')?.classList.add('filled'));
  main.addEventListener('click', async e => {
    const o = e.target.closest('[data-open]'); if (o) return docAction('open', recent.data.find(d => d.id === o.dataset.open));
    const act = e.target.closest('[data-o]')?.dataset.o;
    if (act === 'upload') openUploadPanel(null);
    if (act === 'folder') { const n = await promptDialog('New folder', 'Folder name', '', { ok: 'Create folder', max: 120 }); if (!n) return;
      const { data, error } = await sb.from('folders').insert({ user_id: S.user.id, name: n }).select('id').single(); if (error) return fail(error); go('files', data.id); }
    if (act === 'clear' && await clearAllActivity()) { const list = main.querySelector('.recent-activity'); list.querySelector('ul')?.remove(); list.querySelector('.danger-link')?.remove(); list.insertAdjacentHTML('beforeend', emptyState('clock-3', 'No activity yet', 'Uploads, downloads and changes will show up here.')); icons(list); }
  }, { signal });
  document.addEventListener('ll:activity', async () => {
    const { data } = await fetchActivity(0, 5); const box = main.querySelector('.recent-activity'); if (!box || !data?.length) return;
    const ul = box.querySelector('ul') || (box.querySelector('.empty')?.remove(), box.appendChild(Object.assign(document.createElement('ul'), { className: 'act-list compact' })));
    ul.innerHTML = data.map(x => activityItem(x)).join(''); icons(ul);
  }, { signal });
}
