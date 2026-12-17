/* ===== Settings ===== */
import { sb, esc, fmtSize, fmtDate, QUOTA, setTheme } from '../config.js';
import { S, usage, savePrefs } from '../store.js';
import { pageHead, icons, fail, toast, confirmDialog, modal, fmtDateTime } from '../ui.js';
import { href, refresh } from '../router.js';

const TOGGLES = [
  ['verifyUploads', 'Check files after upload', 'Downloads each new upload once and compares its SHA-256 checksum, so you know the stored copy is intact.'],
  ['verifyDownloads', 'Verify downloads', 'Checks each download against the checksum recorded at upload and warns you if it does not match.'],
  ['indexText', 'Make document text searchable', 'Reads the text of PDFs, Word, PowerPoint and text files in your browser and stores it privately for Search.'],
  ['autoClassify', 'Suggest categories for new uploads', 'Runs LockLeaf\'s built-in classifier in your browser. Contents are never sent to an outside AI service, and nothing changes until you approve it.']];

export async function render(main, { signal }) {
  const used = await usage(), theme = localStorage.getItem('ll-theme') || 'system';
  const { data: { session } } = await sb.auth.getSession();
  const del = S.v3 ? (await sb.from('account_deletion_requests').select('*').maybeSingle()).data : null;
  main.innerHTML = pageHead({ title: 'Settings' }) + `<div class="settings-grid">
    <section class="panel"><h2 class="panel-title">Profile</h2><form id="pf"><label class="field">Full name<input id="pname" value="${esc(S.name)}" required maxlength="80" autocomplete="name"></label><label class="field">Email<input value="${esc(S.user.email)}" disabled></label>
      <p class="hint">Member since ${fmtDate(S.user.created_at)}. Other LockLeaf users can send you files at this email address.</p><button class="btn primary">Save profile</button></form></section>
    <section class="panel"><h2 class="panel-title">Password</h2><form id="pw"><label class="field">New password<input id="npw" type="password" minlength="8" autocomplete="new-password" required></label><label class="field">Repeat new password<input id="npw2" type="password" autocomplete="new-password" required></label><button class="btn primary">Change password</button></form>
      <p class="hint">Signed in on this device since ${esc(fmtDateTime(session?.user?.last_sign_in_at))}. <a class="link" href="${href('security')}">Review sessions in the Security Centre</a>.</p><button class="btn ghost" data-s="reset">Email me a reset link instead</button></section>
    ${S.v3 ? `<section class="panel span-2"><h2 class="panel-title">Files and privacy</h2><ul class="toggle-list">${TOGGLES.map(([k, t, d]) => `<li><label class="switch-row"><span><strong>${t}</strong><small>${d}</small></span><input type="checkbox" data-pref="${k}" ${S.prefs[k] !== false ? 'checked' : ''}></label></li>`).join('')}</ul></section>` : ''}
    <section class="panel"><h2 class="panel-title">Appearance</h2><div class="segmented" role="radiogroup" aria-label="Theme">${[['light', 'Light'], ['dark', 'Dark'], ['system', 'Match device']].map(([v, l]) => `<button type="button" role="radio" data-theme-pick="${v}" aria-checked="${theme === v}">${l}</button>`).join('')}</div></section>
    <section class="panel"><h2 class="panel-title">Storage</h2><div class="meter filled"><span style="--w:${Math.min(100, used / QUOTA * 100)}%;--c:var(--leaf)"></span></div><p class="hint">${fmtSize(used)} used of ${fmtSize(QUOTA)}, ${fmtSize(Math.max(0, QUOTA - used))} free.${S.v3 ? ` <a class="link" href="${href('insights')}">See what uses space</a>` : ''}</p></section>
    <section class="panel span-2 danger-zone"><h2 class="panel-title">Delete account</h2>
      ${del?.status === 'pending' ? `<p>You asked for your account to be deleted on ${fmtDate(del.requested_at)}. The administrator will process it. Until then you can keep using LockLeaf.</p><button class="btn" data-s="cancel-del">Cancel deletion request</button>`
        : `<p class="muted">Account deletion is handled by the administrator of this LockLeaf site. Your request is recorded and you can cancel it until it is processed.</p><button class="btn danger" data-s="delreq" ${S.v3 ? '' : 'disabled title="Needs the 3.0 database upgrade"'}>Request account deletion</button>`}</section>
  </div>`;
  icons(main);
  main.querySelector('#pf').addEventListener('submit', async e => { e.preventDefault(); const n = main.querySelector('#pname').value.trim(); if (!n) return;
    const { error } = await sb.from('profiles').update({ full_name: n, updated_at: new Date().toISOString() }).eq('id', S.user.id); if (error) return fail(error);
    await sb.auth.updateUser({ data: { full_name: n } }); S.name = n; document.dispatchEvent(new Event('ll:profile')); toast('Profile saved.'); }, { signal });
  main.querySelector('#pw').addEventListener('submit', async e => { e.preventDefault(); const p = main.querySelector('#npw').value;
    if (p !== main.querySelector('#npw2').value) return toast('The passwords do not match.', 'err');
    if (![/.{8,}/, /[a-z]/, /[A-Z]/, /\d/].every(r => r.test(p))) return toast('Use at least 8 characters with upper-case, lower-case and a number.', 'err');
    const { error } = await sb.auth.updateUser({ password: p }); if (error) return fail(error, 'The password could not be changed.');
    if (S.v3) sb.rpc('record_security_event', { p_type: 'password_changed' }).then(() => {}); toast('Password changed.'); e.target.reset(); }, { signal });
  main.addEventListener('change', async e => { const t = e.target.closest('[data-pref]'); if (!t) return; try { await savePrefs({ [t.dataset.pref]: t.checked }); toast('Setting saved.'); } catch (err) { t.checked = !t.checked; fail(err); } }, { signal });
  main.addEventListener('click', async e => {
    const th = e.target.closest('[data-theme-pick]'); if (th) { setTheme(th.dataset.themePick); main.querySelectorAll('[data-theme-pick]').forEach(b => b.setAttribute('aria-checked', String(b === th))); return; }
    const s = e.target.closest('[data-s]')?.dataset.s;
    if (s === 'reset') { const { error } = await sb.auth.resetPasswordForEmail(S.user.email, { redirectTo: new URL('login.html?reset=1', location.href).href }); if (error) return fail(error); if (S.v3) sb.rpc('record_security_event', { p_type: 'password_reset_requested' }).then(() => {}); toast('Reset link sent to your email.'); }
    if (s === 'delreq') { const reason = await modal({ title: 'Request account deletion?', ok: 'Send request', danger: true, body: '<p class="lead">The administrator will delete your account and all of your files. You can cancel the request until then.</p><label class="field">Reason (optional)<textarea name="r" rows="3" maxlength="500"></textarea></label>', onOk: d => d.querySelector('[name=r]').value.trim() || ' ' });
      if (!reason) return; const { error } = await sb.rpc('request_account_deletion', { p_reason: reason.trim() || null }); if (error) return fail(error); toast('Deletion request recorded.'); refresh(); }
    if (s === 'cancel-del') { if (!(await modal({ title: 'Keep your account?', body: '<p class="lead">Your deletion request will be withdrawn and your account kept.</p>', ok: 'Keep my account', cancel: 'Back' }))) return; const { error } = await sb.rpc('request_account_deletion', { p_cancel: true }); if (error) return fail(error); toast('Deletion request cancelled.'); refresh(); }
  }, { signal });
}
