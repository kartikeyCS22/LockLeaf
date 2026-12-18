/* ===== Security Centre: alerts, active sessions, login history, protected security log ===== */
import { sb, esc, toast } from '../config.js';
import { S } from '../store.js';
import { pageHead, icons, emptyState, errorBox, skeleton, confirmDialog, fail, fmtDateTime, relTime, timeTag, statusBadge, plural } from '../ui.js';
import { href } from '../router.js';

export function device(ua) {
  if (!ua) return { label: 'Unknown device', icon: 'monitor' };
  const b = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : /LockLeafTest|node/i.test(ua) ? 'Test client' : 'Browser';
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad|iOS/.test(ua) ? 'iOS' : /Windows/.test(ua) ? 'Windows' : /Mac OS X|Macintosh/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : '';
  return { label: os ? `${b} on ${os}` : b, icon: /Android|iPhone|iPad|Mobile/.test(ua) ? 'smartphone' : 'monitor' };
}
const EVENT = { login: 'Signed in', logout: 'Signed out', password_changed: 'Password changed', password_reset_requested: 'Password reset requested', session_revoked: 'Session signed out remotely',
  sessions_revoked_others: 'Signed out all other sessions', vault_created: 'Private Vault set up', vault_unlocked: 'Private Vault unlocked', vault_unlock_failed: 'Wrong vault passphrase entered', vault_locked: 'Private Vault locked',
  vault_passphrase_changed: 'Vault passphrase changed', vault_recovery_key_created: 'Vault recovery key set up', vault_recovery_key_replaced: 'Vault recovery key replaced', vault_recovery_requested: 'Vault recovery link requested', vault_recovered: 'Vault passphrase reset with recovery key', share_created: 'Share link created', share_revoked: 'Share link revoked', transfer_sent: 'Files sent', transfer_accepted: 'Transfer accepted', transfer_rejected: 'Transfer rejected',
  transfer_cancelled: 'Transfer cancelled', rate_limited: 'Too many requests in a short time (blocked)', activity_cleared: 'Activity history cleared', account_deletion_requested: 'Account deletion requested', account_deletion_cancelled: 'Account deletion request cancelled' };
const ALERT = {
  new_device: a => [`Sign-in from a new browser or device`, `${device(a.user_agent).label}${a.ip ? `, IP ${a.ip}` : ''}, ${relTime(a.at)}. If this wasn't you, change your password and sign out other sessions.`],
  vault_failures: a => [`${plural(a.count, 'wrong vault passphrase')} in the last 24 hours`, 'Someone may be trying to open your Private Vault.'],
  rate_limited: a => [`Account lookups were blocked ${plural(a.count, 'time')} this week`, 'Recipient checks are limited to stop people guessing which emails have accounts.'],
  share_password_failures: a => [`${plural(a.count, 'wrong password')} on your share links this week`, 'Review your active share links and revoke any you no longer need.'],
  many_locations: a => [`Sign-ins from ${a.count} different IP addresses today`, 'This can be normal on mobile networks. If it looks wrong, sign out other sessions.'],
};

export async function render(main, { signal }) {
  main.innerHTML = pageHead({ title: 'Security Centre', sub: 'Sign-ins, sessions and security events for your account. Only events LockLeaf actually recorded are shown.' }) + `<div id="sec">${skeleton(5)}</div>`;
  icons(main);
  const box = main.querySelector('#sec');
  async function load() {
    try {
      const [ov, ses] = await Promise.all([sb.rpc('security_overview'), sb.rpc('list_my_sessions')]);
      if (ov.error) throw ov.error; if (ses.error) throw ses.error;
      const o = ov.data, s = ses.data;
      const checks = [
        [!!o.last_password_change, 'Password', o.last_password_change ? `Changed ${relTime(o.last_password_change)}` : 'No change recorded in LockLeaf', href('settings')],
        [o.vault_configured, 'Private Vault', o.vault_configured ? 'Set up with end-to-end encryption' : 'Not set up yet', href('vault')],
        [true, 'Share links', `${plural(o.active_share_links, 'active link')}`, href('shared')],
        [s.available, 'Sessions', s.available ? `${plural(s.sessions.length, 'active session')}` : 'Session list not available on this project', '#sessions']];
      box.innerHTML = `
        ${o.alerts.length ? `<section class="alerts">${o.alerts.map(a => { const [t, d] = ALERT[a.kind]?.(a) || [a.kind, '']; return `<div class="alert a-${esc(a.severity)}"><i data-lucide="${a.severity === 'warning' ? 'triangle-alert' : 'info'}"></i><div><strong>${esc(t)}</strong><p>${esc(d)}</p></div></div>`; }).join('')}</section>` : `<div class="all-clear wide"><i data-lucide="shield-check"></i><p>No unusual activity detected.</p></div>`}
        <ul class="check-list">${checks.map(([ok, t, d, l]) => `<li><a href="${l}"><span class="chk ${ok ? 'ok' : 'todo'}"><i data-lucide="${ok ? 'circle-check' : 'circle-dashed'}"></i></span><span><strong>${esc(t)}</strong><small>${esc(d)}</small></span><i data-lucide="chevron-right"></i></a></li>`).join('')}</ul>
        <section class="panel" id="sessions"><div class="panel-head"><h2>Active sessions</h2>${s.available && s.sessions.length > 1 ? '<button class="btn sm danger" data-s="others">Sign out all other sessions</button>' : ''}</div>
          ${!s.available ? '<p class="muted">This Supabase project does not let LockLeaf read session details. You can still sign out every other session.</p><button class="btn sm" data-s="others">Sign out all other sessions</button>'
            : `<ul class="row-list">${s.sessions.map(x => { const dv = device(x.user_agent); return `<li data-sid="${esc(x.id)}"><span class="file-ico"><i data-lucide="${dv.icon}"></i></span><span class="row-main"><strong>${esc(dv.label)} ${x.current ? statusBadge('current', 'This device') : ''}</strong><small>${x.ip ? `IP ${esc(x.ip)}, ` : ''}signed in ${esc(fmtDateTime(x.created_at))}, last active ${esc(relTime(x.last_active_at))}</small></span>${x.current ? '' : '<span class="row-acts"><button class="btn sm ghost danger" data-s="revoke">Sign out</button></span>'}</li>`; }).join('')}</ul>
              <p class="hint">Signing out a session stops it from refreshing and blocks it from sensitive actions straight away. Any page already open there loses access within an hour.</p>`}</section>
        <div class="insight-grid">
          <section class="panel"><h2 class="panel-title">Sign-in history</h2>${o.logins.length ? `<ul class="row-list dense">${o.logins.map(l => `<li><span class="row-main"><strong>${esc(device(l.user_agent).label)}</strong><small>${l.ip ? `IP ${esc(l.ip)}` : 'IP not recorded'}</small></span><span class="row-val">${timeTag(l.created_at)}</span></li>`).join('')}</ul>` : emptyState('log-in', 'No sign-ins recorded yet', 'Sign-ins are recorded from LockLeaf 3.0 onwards.')}</section>
          <section class="panel"><h2 class="panel-title">Security log</h2><p class="hint">This log is kept for your protection and can't be cleared.</p>${o.events.length ? `<ul class="row-list dense">${o.events.map(ev => `<li><span class="row-main"><strong>${esc(EVENT[ev.event_type] || ev.event_type)}</strong><small>${ev.details?.name ? esc(ev.details.name) + ', ' : ''}${ev.details?.to ? 'to ' + esc(ev.details.to) + ', ' : ''}${ev.ip ? 'IP ' + esc(ev.ip) : ''}</small></span><span class="row-val">${timeTag(ev.created_at)}</span></li>`).join('')}</ul>` : emptyState('scroll-text', 'No security events yet')}</section>
        </div>`;
      icons(box);
    } catch (e) { box.innerHTML = errorBox(e, ''); icons(box); }
  }
  box.addEventListener('click', async e => {
    const b = e.target.closest('[data-s]'); if (!b) return;
    if (b.dataset.s === 'revoke') {
      if (!(await confirmDialog('Sign out this session?', 'That device will need to sign in again.', 'Sign out session', { danger: true }))) return;
      const { data, error } = await sb.rpc('revoke_my_session', { p_session_id: b.closest('[data-sid]').dataset.sid }); if (error) return fail(error);
      toast(data.status === 'revoked' ? 'Session signed out.' : data.status === 'unavailable' ? 'This project does not allow signing out single sessions. Use “Sign out all other sessions”.' : 'That session had already ended.', data.status === 'revoked' ? 'ok' : 'err'); load();
    }
    if (b.dataset.s === 'others') {
      if (!(await confirmDialog('Sign out all other sessions?', 'Every other browser and device signed in to your account will need to sign in again. This device stays signed in.', 'Sign out others', { danger: true }))) return;
      const { error } = await sb.auth.signOut({ scope: 'others' }); if (error) return fail(error);
      await sb.rpc('record_security_event', { p_type: 'sessions_revoked_others' }); toast('All other sessions were signed out.'); load();
    }
  }, { signal });
  load();
}
