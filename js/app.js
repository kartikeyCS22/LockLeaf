/* ===== LockLeaf 3.0 app shell: navigation, routing, header, realtime, housekeeping ===== */
import { sb, setTheme, TRASH_DAYS } from './config.js';
import { requireSession, logout, sessionStillValid } from './auth.js';
import { S, detectV3, loadProfile, loadFolders, loadTags, loadCollections, refreshBadges, purgeDocuments, processCleanupQueue } from './store.js';
import { route, go, onRoute, href, refresh } from './router.js';
import { $, $$, icons, errorBox, skeleton, closeDrawer, closeMenu, drawerOpen, menu, toast, esc } from './ui.js';
import { openUploadPanel, onUploadsSettled, clearFolderCache } from './uploads.js';
import { toggleBell, closeBell } from './views/notifications.js';

const NAV = [
  { group: 'Workspace', items: [['overview', 'layout-dashboard', 'Overview'], ['files', 'folder', 'My Files'], ['recent', 'clock', 'Recent'], ['favourites', 'star', 'Favourites'],
    ['collections', 'layers', 'Collections', 1], ['send', 'send', 'Send Files', 1], ['incoming', 'inbox', 'Incoming Files', 1, 'incoming'], ['outgoing', 'send-horizontal', 'Outgoing Transfers', 1], ['trash', 'trash-2', 'Recycle Bin']] },
  { group: 'Organisation', items: [['classify', 'sparkles', 'Smart Classification', 1, 'review'], ['tags', 'tag', 'Tags', 1], ['insights', 'chart-pie', 'Storage Insights', 1], ['activity', 'activity', 'Activity']] },
  { group: 'Document workspace', items: [['pdf-tools', 'file-cog', 'PDF Tools', 1], ['compare', 'git-compare', 'Document Comparison', 1], ['versions', 'history', 'Version History', 1]] },
  { group: 'Security', items: [['security', 'shield-check', 'Security Centre', 1], ['vault', 'lock-keyhole', 'Private Vault', 1], ['shared', 'link', 'Shared Files', 1]] },
  { group: 'Account', items: [['notifications', 'bell', 'Notifications', 1, 'unread'], ['settings', 'settings', 'Settings']] }];
const lib = () => import('./views/library.js');
const VIEWS = {
  overview: [() => import('./views/dashboard.js')], files: [lib], recent: [lib], favourites: [lib], trash: [lib], results: [lib],
  collections: [() => import('./views/collections.js'), 1], send: [() => import('./views/transfers.js'), 1, 'renderSend'], incoming: [() => import('./views/transfers.js'), 1, 'renderInbox'], outgoing: [() => import('./views/transfers.js'), 1, 'renderInbox'],
  classify: [() => import('./views/classify.js'), 1], tags: [() => import('./views/tags.js'), 1], insights: [() => import('./views/insights.js'), 1], activity: [() => import('./views/activity.js')], search: [() => import('./views/search.js'), 1],
  'pdf-tools': [() => import('./views/pdftools.js'), 1], compare: [() => import('./views/compare.js'), 1], versions: [() => import('./views/versions.js'), 1],
  security: [() => import('./views/security.js'), 1], vault: [() => import('./views/vault.js'), 1], 'vault-recovery': [() => import('./views/vaultrecovery.js'), 1], shared: [() => import('./views/shares.js'), 1],
  notifications: [() => import('./views/notifications.js'), 1], settings: [() => import('./views/settings.js')] };
const NAV_OF = { results: 'files', search: 'files', 'vault-recovery': 'vault' };
const main = $('#main'); let ctrl = null, renderSeq = 0;

function drawNav() {
  $('#nav').innerHTML = NAV.map(g => { const items = g.items.filter(i => !i[3] || S.v3); return items.length ? `<div class="nav-group"><p class="nav-label">${g.group}</p>${items.map(([v, ic, l, , badge]) => `<a href="${href(v)}" data-view="${v}"><i data-lucide="${ic}"></i><span>${l}</span>${badge ? `<span class="nav-badge" data-badge="${badge}" hidden></span>` : ''}</a>`).join('')}</div>` : ''; }).join('');
  icons($('#nav')); drawBadges();
}
function drawBadges() {
  $$('[data-badge]').forEach(b => { const n = S.badges[b.dataset.badge] || 0; b.hidden = !n; b.textContent = n > 99 ? '99+' : n; });
  const bb = $('#bellBadge'); const n = S.badges.unread || 0; bb.hidden = !n; bb.textContent = n > 9 ? '9+' : n;
  $('#bell').setAttribute('aria-label', n ? `Notifications, ${n} unread` : 'Notifications');
}
function headerUser() {
  const label = S.name || S.user.email; $('#avatar').textContent = (label[0] || '?').toUpperCase();
  $('#sideUser').innerHTML = `<strong>${esc(S.name || 'Your account')}</strong><span>${esc(S.user.email)}</span>`;
}
const closeNav = () => { $('#sidebar').classList.remove('open'); $('#navOverlay').hidden = true; document.body.classList.remove('nav-open'); $('#menu').setAttribute('aria-expanded', 'false'); };

async function render() {
  const { view, args } = route(); const seq = ++renderSeq;
  const entry = VIEWS[view];
  if (!entry || (entry[1] && !S.v3)) { if (view !== 'overview') return go('overview'); }
  ctrl?.abort(); ctrl = new AbortController(); closeDrawer(); closeMenu(); closeBell(); closeNav();
  const active = NAV_OF[view] || view;
  $$('#nav a').forEach(a => { const on = a.dataset.view === active; a.classList.toggle('active', on); on ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current'); });
  main.className = 'view-' + view; main.innerHTML = skeleton(6, 'page-skel');
  if (view !== 'results') $('#search').value = '';
  try {
    const mod = await (entry || VIEWS.overview)[0]();
    if (seq !== renderSeq) return;
    await mod[(entry || VIEWS.overview)[2] || 'render'](main, { view, args, signal: ctrl.signal });
    // Entrance animation for the new page only: the class is removed again so content a view adds later doesn't move under the pointer.
    if (seq === renderSeq) { main.classList.remove('view-enter'); void main.offsetWidth; main.classList.add('view-enter'); setTimeout(() => { if (seq === renderSeq) main.classList.remove('view-enter'); }, 480); }
    const title = main.querySelector('h1')?.textContent?.trim(); document.title = title ? `${title} – LockLeaf` : 'LockLeaf';
  } catch (e) {
    if (seq !== renderSeq) return; console.warn('[LockLeaf] view failed', e);
    main.innerHTML = errorBox(e, 'retry'); icons(main);
  }
  if (seq === renderSeq && document.activeElement === document.body) main.focus({ preventScroll: true });
}

function wireHeader() {
  const mq = matchMedia('(max-width: 900px)'), ph = () => { $('#search').placeholder = mq.matches ? 'Search' : 'Search files and folders'; }; mq.addEventListener?.('change', ph); ph();
  $('#menu').onclick = () => { const open = !$('#sidebar').classList.contains('open'); $('#sidebar').classList.toggle('open', open); $('#navOverlay').hidden = !open; document.body.classList.toggle('nav-open', open); $('#menu').setAttribute('aria-expanded', String(open)); if (open) $('#nav a.active, #nav a')?.focus(); };
  $('#navOverlay').onclick = closeNav;
  $('#nav').addEventListener('click', e => { if (e.target.closest('a')) closeNav(); });
  $('#topSearch').addEventListener('submit', e => { e.preventDefault(); const q = $('#search').value.trim(); if (q) go('results', q); });
  let deb; $('#search').addEventListener('input', e => { clearTimeout(deb); const q = e.target.value.trim(); deb = setTimeout(() => { if (q.length >= 2) go('results', q); else if (!q && route().view === 'results') go('files'); }, 400); });
  $('#bell').onclick = e => { e.stopPropagation(); S.v3 ? toggleBell($('#bell')) : go('activity'); };
  $('#themeBtn').onclick = () => { setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'); syncThemeIcon(); };
  $('#avatar').onclick = e => menu(e.currentTarget, [{ act: 'settings', label: 'Settings', icon: 'settings' }, ...(S.v3 ? [{ act: 'security', label: 'Security Centre', icon: 'shield-check' }] : []), '-', { act: 'logout', label: 'Log out', icon: 'log-out' }],
    a => a === 'logout' ? doLogout() : go(a));
  $('#uploadIndicator').onclick = () => openUploadPanel(route().view === 'files' ? route().args[0] || null : null);
  $('#sideLogout').onclick = doLogout;
  const net = $('#connectionStatus'), upd = () => { net.textContent = navigator.onLine ? '' : 'Offline'; net.hidden = navigator.onLine; };
  window.addEventListener('online', () => { upd(); toast('Back online.'); }); window.addEventListener('offline', () => { upd(); toast('You are offline. Changes will fail until the connection returns.', 'err'); }); upd();
  document.addEventListener('keydown', e => {
    const mod = e.ctrlKey || e.metaKey, typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName) || document.activeElement?.isContentEditable;
    if (e.key === 'Escape') { if (drawerOpen()) closeDrawer(); closeMenu(); closeNav(); }
    if (mod && e.key.toLowerCase() === 'k') { e.preventDefault(); $('#search').focus(); $('#search').select(); }
    if (mod && e.key.toLowerCase() === 'u' && !typing && !document.querySelector('dialog[open]')) { e.preventDefault(); openUploadPanel(route().view === 'files' ? route().args[0] || null : null); }
  });
  main.addEventListener('click', e => { if (e.target.closest('[data-go="retry"]')) refresh(); });
  syncThemeIcon();
}
function syncThemeIcon() { const dark = document.documentElement.dataset.theme === 'dark'; $('#themeBtn').innerHTML = `<i data-lucide="${dark ? 'sun' : 'moon'}"></i>`; $('#themeBtn').setAttribute('aria-label', dark ? 'Use light theme' : 'Use dark theme'); icons($('#themeBtn')); }
async function doLogout() { try { if (S.v3) await sb.rpc('record_security_event', { p_type: 'logout' }); } catch { /* best effort */ } logout(); }

function live() {
  document.addEventListener('ll:badges', drawBadges);
  document.addEventListener('ll:profile', headerUser);
  document.addEventListener('ll:theme', syncThemeIcon);
  const softRefresh = () => { if (['overview', 'files', 'recent', 'favourites'].includes(route().view) && !document.querySelector('dialog[open]') && !drawerOpen()) refresh(); };
  onUploadsSettled.add(() => { clearFolderCache(); softRefresh(); });
  document.addEventListener('ll:files', softRefresh);
  if (S.v3) {
    try {
      sb.channel('lockleaf-' + S.user.id)
        .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'notifications', filter: `user_id=eq.${S.user.id}` }, p => {
          refreshBadges().catch(() => {}); toast(p.new?.title || 'New notification');
          document.dispatchEvent(new Event('ll:notifications')); if (String(p.new?.kind).startsWith('transfer')) document.dispatchEvent(new Event('ll:transfers'));
        })
        .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'audit_logs', filter: `user_id=eq.${S.user.id}` }, () => document.dispatchEvent(new Event('ll:activity')))
        .subscribe();
    } catch (e) { console.info('Realtime unavailable; polling every 30 seconds.', e); }
  }
  let lastUnread = S.badges.unread;
  setInterval(async () => {
    if (document.hidden) return;
    if (!(await sessionStillValid().catch(() => true))) return;
    if (S.v3) { const b = await refreshBadges().catch(() => null); if (b && b.unread > lastUnread) { document.dispatchEvent(new Event('ll:notifications')); document.dispatchEvent(new Event('ll:transfers')); } if (b) lastUnread = b.unread; }
    document.dispatchEvent(new Event('ll:activity'));
  }, 30000);
}

async function housekeeping() {
  const cutoff = new Date(Date.now() - TRASH_DAYS * 864e5).toISOString();
  try {
    const { data: old } = await sb.from('documents').select('id,storage_path').lt('deleted_at', cutoff);
    if (old?.length) await purgeDocuments(old);
    const { data: oldF } = await sb.from('folders').select('*').lt('deleted_at', cutoff);
    if (oldF?.length) { const { purgeFolders } = await lib(); await purgeFolders(oldF.filter(f => !oldF.some(p => p.id === f.parent_id)).map(f => f.id), oldF); }
    if (S.v3) { await processCleanupQueue(); await sb.rpc('refresh_my_transfers'); }
  } catch (e) { console.warn('Housekeeping skipped:', e.message); }
}

// A Private Vault recovery e-mail opens dashboard.html?vault_recovery=<request>.<token>#access_token=…
// Supabase Auth reads the #fragment to sign the user in, so the address is only tidied up after that.
function captureVaultRecovery() {
  const v = new URLSearchParams(location.search).get('vault_recovery'); if (!v) return null;
  if (/error_code=|error_description=/.test(location.hash)) return 'failed';
  sessionStorage.setItem('ll-vault-recovery', v); return 'ok';
}

(async () => {
  const recovering = captureVaultRecovery();
  if (recovering === 'failed') { location.replace('login.html?link=expired'); return; }
  const session = await requireSession(); if (!session) return;
  if (recovering) history.replaceState(null, '', location.pathname + '#/vault-recovery');
  S.user = session.user; S.name = session.user.user_metadata?.full_name || '';
  await detectV3();
  await Promise.allSettled([loadProfile(), loadFolders(), loadTags(), loadCollections()]);
  if (!S.v3) { const b = $('#upgradeBanner'); b.hidden = false; b.innerHTML = '<i data-lucide="database"></i><p><strong>Database upgrade needed.</strong> Run migrations 006 to 010 from the README in the Supabase SQL Editor to turn on transfers, collections, tags, versions, the vault and the other 3.0 features. Your existing files keep working meanwhile.</p>'; icons(b); }
  drawNav(); headerUser(); wireHeader(); live();
  if (S.v3) refreshBadges().catch(() => {});
  onRoute(render); render();
  setTimeout(housekeeping, 1500);
})();
