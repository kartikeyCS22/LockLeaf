/* ===== Notifications: header bell + full page (one notification system) ===== */
import { sb, esc } from '../config.js';
import { S, refreshBadges } from '../store.js';
import { pageHead, icons, emptyState, errorBox, skeleton, timeTag, fail, toast } from '../ui.js';
import { go } from '../router.js';

const ICON = { transfer_received: 'inbox', transfer_accepted: 'circle-check', transfer_rejected: 'circle-x', transfer_cancelled: 'ban', transfer_failed: 'triangle-alert', transfer_expired: 'hourglass', vault_recovered: 'key-round' };
const item = n => `<li class="note ${n.read_at ? '' : 'unread'}" data-nid="${n.id}"><button class="note-main" data-n="open"><span class="note-ico k-${esc(n.kind)}"><i data-lucide="${ICON[n.kind] || 'bell'}"></i></span><span class="note-text"><strong>${esc(n.title)}</strong>${n.body ? `<span>${esc(n.body)}</span>` : ''}${timeTag(n.created_at)}</span></button>
  <button class="icon-btn note-del" data-n="delete" aria-label="Dismiss notification"><i data-lucide="x"></i></button></li>`;
export async function openNotification(n) {
  if (!n.read_at) { await sb.from('notifications').update({ read_at: new Date().toISOString() }).eq('id', n.id); refreshBadges().catch(() => {}); }
  if (n.link?.view) go(n.link.view, n.link.transfer_id || n.link.id || '');
}

/* ---------- bell popover ---------- */
let panel = null;
export function closeBell() { panel?.remove(); panel = null; document.querySelector('#bell')?.setAttribute('aria-expanded', 'false'); }
export async function toggleBell(anchor) {
  if (panel) return closeBell();
  panel = document.createElement('div'); panel.className = 'bell-panel'; panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-label', 'Notifications');
  panel.innerHTML = `<header><h2>Notifications</h2><button class="link" data-n="all-read">Mark all as read</button></header><ul class="note-list">${skeleton(3)}</ul><footer><button class="link" data-n="view-all">View all notifications</button></footer>`;
  document.body.append(panel); anchor.setAttribute('aria-expanded', 'true');
  const r = anchor.getBoundingClientRect(); panel.style.top = r.bottom + 8 + 'px'; panel.style.right = Math.max(8, window.innerWidth - r.right) + 'px';
  let rows = [];
  const load = async () => { const { data, error } = await sb.from('notifications').select('*').order('created_at', { ascending: false }).limit(8);
    const ul = panel?.querySelector('ul'); if (!ul) return; if (error) { ul.innerHTML = errorBox(error, ''); return icons(panel); }
    rows = data || []; ul.innerHTML = rows.length ? rows.map(item).join('') : `<li class="note-empty">${emptyState('bell', 'You are all caught up')}</li>`; icons(panel); };
  panel.addEventListener('click', async e => {
    const b = e.target.closest('[data-n]'); if (!b) return; const n = rows.find(x => x.id === b.closest('[data-nid]')?.dataset.nid);
    if (b.dataset.n === 'open') { closeBell(); return openNotification(n); }
    if (b.dataset.n === 'delete') { await sb.from('notifications').delete().eq('id', n.id); refreshBadges(); return load(); }
    if (b.dataset.n === 'all-read') { await sb.rpc('mark_notifications_read'); refreshBadges(); return load(); }
    if (b.dataset.n === 'view-all') { closeBell(); go('notifications'); }
  });
  load();
}
document.addEventListener('click', e => { if (panel && !panel.contains(e.target) && !e.target.closest('#bell')) closeBell(); }, true);
document.addEventListener('keydown', e => { if (e.key === 'Escape' && panel) { closeBell(); document.querySelector('#bell')?.focus(); } });

/* ---------- page ---------- */
export async function render(main, { signal }) {
  main.innerHTML = pageHead({ title: 'Notifications', sub: 'Updates about files sent to you and transfers you sent.', actions: '<button class="btn" data-n="all-read"><i data-lucide="check-check"></i>Mark all as read</button><button class="btn ghost danger" data-n="clear-read"><i data-lucide="trash-2"></i>Delete read</button>' }) +
    `<section class="panel"><ul class="note-list page" id="nlist">${skeleton(5)}</ul><div class="list-more" id="nmore"></div></section>`;
  icons(main);
  let rows = [], offset = 0;
  async function load(append = false) {
    if (!append) { offset = 0; rows = []; }
    const { data, error } = await sb.from('notifications').select('*').order('created_at', { ascending: false }).range(offset, offset + 29);
    const ul = main.querySelector('#nlist'); if (error) { ul.innerHTML = errorBox(error, ''); return icons(ul); }
    rows = rows.concat(data || []); offset = rows.length;
    ul.innerHTML = rows.length ? rows.map(item).join('') : emptyState('bell', 'No notifications', 'When someone sends you files, or a transfer you sent changes, you will see it here.');
    main.querySelector('#nmore').innerHTML = data?.length === 30 ? '<button class="btn ghost" data-n="more">Show older</button>' : ''; icons(main);
  }
  main.addEventListener('click', async e => {
    const b = e.target.closest('[data-n]'); if (!b) return; const n = rows.find(x => x.id === b.closest('[data-nid]')?.dataset.nid);
    try {
      if (b.dataset.n === 'open') return openNotification(n);
      if (b.dataset.n === 'delete') { const { error } = await sb.from('notifications').delete().eq('id', n.id); if (error) throw error; refreshBadges(); return load(); }
      if (b.dataset.n === 'all-read') { const { error } = await sb.rpc('mark_notifications_read'); if (error) throw error; refreshBadges(); return load(); }
      if (b.dataset.n === 'clear-read') { const { error } = await sb.from('notifications').delete().not('read_at', 'is', null); if (error) throw error; toast('Read notifications deleted.'); return load(); }
      if (b.dataset.n === 'more') return load(true);
    } catch (err) { fail(err); }
  }, { signal });
  document.addEventListener('ll:notifications', () => load(), { signal });
  load();
}
