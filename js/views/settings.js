/* ===== Settings ===== */
import { sb, esc, fmtSize, fmtDate, QUOTA, setTheme, SUPABASE_URL, SUPABASE_ANON_KEY } from '../config.js';
import { S, usage, savePrefs } from '../store.js';
import { pageHead, icons, fail, toast, modal, fmtDateTime, pwField, fieldMsg, passwordRules } from '../ui.js';
import { href, refresh } from '../router.js';

const TOGGLES = [
  ['verifyUploads', 'Check files after upload', 'Downloads each new upload once and compares its SHA-256 checksum, so you know the stored copy is intact.'],
  ['verifyDownloads', 'Verify downloads', 'Checks each download against the checksum recorded at upload and warns you if it does not match.'],
  ['indexText', 'Make document text searchable', 'Reads the text of PDFs, Word, PowerPoint and text files in your browser and stores it privately for Search.'],
  ['autoClassify', 'Suggest categories for new uploads', 'Runs LockLeaf\'s built-in classifier in your browser. Contents are never sent to an outside AI service, and nothing changes until you approve it.']];
const SECTIONS = [['profile', 'Profile', 'user-round'], ['password', 'Password', 'key-round'], ['vault', 'Private Vault', 'lock-keyhole', 1], ['sharing', 'Sharing services', 'radio-tower', 1],
  ['files', 'Files and privacy', 'file-check-2', 1], ['appearance', 'Appearance', 'palette'], ['storage', 'Storage', 'hard-drive'], ['account', 'Delete account', 'user-x']];

/* ---------- account password: verify the current password first ----------
   The current password is checked by Supabase Auth itself (a password sign-in made outside this page's
   session, which is ended straight after). The new password is then saved for this session, so this
   device stays signed in. Passwords are only ever sent to Supabase Auth over HTTPS; nothing is stored. */
async function authCall(path, { method = 'POST', body, token } = {}) {
  const headers = { apikey: SUPABASE_ANON_KEY, 'Content-Type': 'application/json' }; if (token) headers.Authorization = 'Bearer ' + token;
  const res = await fetch(`${SUPABASE_URL}/auth/v1${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data, code: data.error_code || data.code || data.error, message: data.msg || data.message || data.error_description || '' };
}
const authProblem = r => r.status === 429 || /rate|too many/i.test(r.message) ? 'Too many attempts. Wait a few minutes and try again.'
  : /same.?password|should be different/i.test(r.code + ' ' + r.message) ? 'Your new password must be different from your current one.'
  : /weak|pwned|password.*(short|characters|contain)/i.test(r.code + ' ' + r.message) ? `This password is too weak${r.message ? ': ' + r.message.replace(/\.$/, '') : ''}.`
  : r.message || 'The password could not be changed. Try again.';

export async function changeAccountPassword({ current, next, signOutOthers = false }) {
  const v = await authCall('/token?grant_type=password', { body: { email: S.user.email, password: current } });
  if (!v.ok) {
    if (v.status === 400 || /invalid.*(credentials|grant|login)/i.test(v.code + ' ' + v.message)) return { field: 'current', error: 'Your current password is incorrect.' };
    return { error: authProblem(v) };
  }
  if (v.data.user?.id !== S.user.id) return { error: 'That password belongs to a different account.' };
  let adopted = false;
  const { error } = await sb.auth.updateUser({ password: next });
  if (error) {
    const reauth = /reauth|recent(ly)? (sign|log)|nonce/i.test(`${error.code || ''} ${error.message || ''}`);
    if (!reauth) { await authCall('/logout?scope=local', { token: v.data.access_token }).catch(() => {}); return { field: /same|different|weak|short|characters/i.test(error.message) ? 'next' : null, error: authProblem({ status: error.status, code: error.code || '', message: error.message || '' }) }; }
    // "Secure password change" is on and this session is old: save it with the fresh session just verified.
    const u = await authCall('/user', { method: 'PUT', token: v.data.access_token, body: { password: next } });
    if (!u.ok) { await authCall('/logout?scope=local', { token: v.data.access_token }).catch(() => {}); return { field: 'next', error: authProblem(u) }; }
    const { error: se } = await sb.auth.setSession({ access_token: v.data.access_token, refresh_token: v.data.refresh_token }); adopted = !se;
  }
  if (!adopted) await authCall('/logout?scope=local', { token: v.data.access_token }).catch(() => {});
  if (S.v3) await sb.rpc('record_security_event', { p_type: 'password_changed' }).then(() => {}, () => {});
  let others = false;
  if (signOutOthers) { const { error: oe } = await sb.auth.signOut({ scope: 'others' }); others = !oe; if (others && S.v3) sb.rpc('record_security_event', { p_type: 'sessions_revoked_others' }).then(() => {}, () => {}); }
  return { ok: true, others, adopted };
}

export async function render(main, { args, signal }) {
  const used = await usage(), theme = localStorage.getItem('ll-theme') || 'system';
  const { data: { session } } = await sb.auth.getSession();
  const del = S.v3 ? (await sb.from('account_deletion_requests').select('*').maybeSingle()).data : null;
  const sections = SECTIONS.filter(s => !s[3] || S.v3);
  main.innerHTML = pageHead({ title: 'Settings', sub: 'Your account, security and how LockLeaf works for you.' }) + `<div class="settings-layout">
    <nav class="settings-nav" aria-label="Settings sections">${sections.map(([id, l, ic]) => `<a href="#set-${id}" data-sec="${id}"><i data-lucide="${ic}"></i><span>${l}</span></a>`).join('')}</nav>
    <div class="settings-grid">
    <section class="panel" id="set-profile"><h2 class="panel-title"><i data-lucide="user-round"></i>Profile</h2><form id="pf" novalidate><div class="field"><label for="pname">Full name</label><input id="pname" value="${esc(S.name)}" required maxlength="80" autocomplete="name"></div><div class="field"><label for="pemail">Email</label><input id="pemail" value="${esc(S.user.email)}" disabled></div>
      <p class="hint">Member since ${fmtDate(S.user.created_at)}. Other LockLeaf users can send you files at this email address.</p><div class="panel-foot"><button class="btn primary">Save profile</button></div></form></section>
    <section class="panel" id="set-password"><h2 class="panel-title"><i data-lucide="key-round"></i>Change password</h2>
      <form id="pw" novalidate>
        ${pwField('cpw', 'Current password', { autocomplete: 'current-password', attrs: 'required' })}
        ${pwField('npw', 'New password', { autocomplete: 'new-password', attrs: 'required minlength="8"' })}
        <ul class="pw-rules" id="pwRules" aria-label="Password requirements">${passwordRules('').map(([, t]) => `<li><i data-lucide="circle"></i>${t}</li>`).join('')}</ul>
        ${pwField('npw2', 'Confirm new password', { autocomplete: 'new-password', attrs: 'required' })}
        <label class="check"><input type="checkbox" id="pwOthers"> Also sign out of my other devices</label>
        <p class="form-error" id="pwErr" role="alert" hidden></p>
        <div class="panel-foot"><button class="btn primary" id="pwBtn">Update password</button></div></form>
      <div class="or-row"><span>Forgot your current password?</span><button class="btn ghost" data-s="reset"><i data-lucide="mail"></i>Email me a reset link instead</button></div>
      <p class="hint">Signed in on this device since ${esc(fmtDateTime(session?.user?.last_sign_in_at))}. <a class="link" href="${href('security')}">Review sessions in the Security Centre</a>.</p></section>
    ${S.v3 ? `<section class="panel" id="set-vault"><h2 class="panel-title"><i data-lucide="lock-keyhole"></i>Private Vault</h2><div id="vaultPanel"><div class="skeleton-list"><div class="skel"></div></div></div></section>
    <section class="panel" id="set-sharing"><h2 class="panel-title"><i data-lucide="radio-tower"></i>Sharing services</h2>
      <p class="muted">Account-to-account transfers and share links use two Supabase Edge Functions. Run a check to confirm they are deployed and can reach your database.</p>
      <ul class="svc-list" id="svcList"><li><span class="svc-dot"></span><span><strong>transfer-accept</strong><small>Accepts files sent between accounts</small></span><span class="svc-state">Not checked</span></li><li><span class="svc-dot"></span><span><strong>share-access</strong><small>Opens share links for visitors</small></span><span class="svc-state">Not checked</span></li></ul>
      <div class="panel-foot"><button class="btn" data-s="svc"><i data-lucide="activity"></i>Run check</button></div></section>
    <section class="panel span-2" id="set-files"><h2 class="panel-title"><i data-lucide="file-check-2"></i>Files and privacy</h2><ul class="toggle-list">${TOGGLES.map(([k, t, d]) => `<li><label class="switch-row"><span><strong>${t}</strong><small>${d}</small></span><input type="checkbox" data-pref="${k}" ${S.prefs[k] !== false ? 'checked' : ''}></label></li>`).join('')}</ul></section>` : ''}
    <section class="panel" id="set-appearance"><h2 class="panel-title"><i data-lucide="palette"></i>Appearance</h2><p class="muted">Choose a theme, or follow your device.</p><div class="segmented theme-pick" role="radiogroup" aria-label="Theme">${[['light', 'Light', 'sun'], ['dark', 'Dark', 'moon'], ['system', 'Match device', 'monitor']].map(([v, l, ic]) => `<button type="button" role="radio" data-theme-pick="${v}" aria-checked="${theme === v}"><i data-lucide="${ic}"></i>${l}</button>`).join('')}</div></section>
    <section class="panel" id="set-storage"><h2 class="panel-title"><i data-lucide="hard-drive"></i>Storage</h2><div class="storage-big"><strong>${fmtSize(used)}</strong><span>of ${fmtSize(QUOTA)} used</span></div><div class="meter"><span style="--w:${Math.min(100, used / QUOTA * 100)}%;--c:var(--leaf)"></span></div><p class="hint">${fmtSize(Math.max(0, QUOTA - used))} free.${S.v3 ? ` <a class="link" href="${href('insights')}">See what uses space</a>` : ''}</p></section>
    <section class="panel span-2 danger-zone" id="set-account"><h2 class="panel-title"><i data-lucide="user-x"></i>Delete account</h2>
      ${del?.status === 'pending' ? `<p>You asked for your account to be deleted on ${fmtDate(del.requested_at)}. The administrator will process it. Until then you can keep using LockLeaf.</p><button class="btn" data-s="cancel-del">Cancel deletion request</button>`
        : `<p class="muted">Account deletion is handled by the administrator of this LockLeaf site. Your request is recorded and you can cancel it until it is processed.</p><button class="btn danger" data-s="delreq" ${S.v3 ? '' : 'disabled title="Needs the 3.0 database upgrade"'}>Request account deletion</button>`}</section>
  </div></div>`;
  icons(main);
  requestAnimationFrame(() => main.querySelector('.meter')?.classList.add('filled'));
  const $m = s => main.querySelector(s);

  /* profile */
  $m('#pf').addEventListener('submit', async e => { e.preventDefault(); const input = $m('#pname'), n = input.value.trim(); fieldMsg(input, ''); if (n.length < 2) { input.setAttribute('aria-invalid', 'true'); return toast('Enter your full name.', 'err'); }
    const btn = e.target.querySelector('.btn.primary'); btn.classList.add('busy');
    const { error } = await sb.from('profiles').update({ full_name: n, updated_at: new Date().toISOString() }).eq('id', S.user.id); btn.classList.remove('busy'); if (error) return fail(error);
    await sb.auth.updateUser({ data: { full_name: n } }); S.name = n; document.dispatchEvent(new Event('ll:profile')); toast('Profile saved.'); }, { signal });

  /* password */
  const cpw = $m('#cpw'), npw = $m('#npw'), npw2 = $m('#npw2'), pwErr = $m('#pwErr');
  const drawRules = () => { const rules = passwordRules(npw.value); $m('#pwRules').innerHTML = rules.map(([ok, t]) => `<li class="${ok ? 'ok' : ''}"><i data-lucide="${ok ? 'circle-check' : 'circle'}"></i>${t}</li>`).join(''); icons($m('#pwRules')); return rules.every(r => r[0]); };
  npw.addEventListener('input', () => { drawRules(); fieldMsg(npw, ''); if (npw2.value) fieldMsg(npw2, npw.value === npw2.value ? 'Passwords match.' : '', 'ok'); }, { signal });
  npw2.addEventListener('input', () => fieldMsg(npw2, npw2.value && npw.value === npw2.value ? 'Passwords match.' : '', 'ok'), { signal });
  cpw.addEventListener('input', () => fieldMsg(cpw, ''), { signal });
  $m('#pw').addEventListener('submit', async e => {
    e.preventDefault(); pwErr.hidden = true; [cpw, npw, npw2].forEach(i => fieldMsg(i, ''));
    let bad = null;
    if (!cpw.value) { fieldMsg(cpw, 'Enter your current password.'); bad ||= cpw; }
    if (!drawRules()) { fieldMsg(npw, 'Use at least 8 characters with upper-case, lower-case and a number.'); bad ||= npw; }
    else if (npw.value === cpw.value) { fieldMsg(npw, 'Choose a password different from your current one.'); bad ||= npw; }
    if (!npw2.value) { fieldMsg(npw2, 'Confirm your new password.'); bad ||= npw2; }
    else if (npw.value !== npw2.value) { fieldMsg(npw2, 'The new passwords do not match.'); bad ||= npw2; }
    if (bad) return bad.focus();
    const btn = $m('#pwBtn'); btn.disabled = true; btn.classList.add('busy');
    try {
      const r = await changeAccountPassword({ current: cpw.value, next: npw.value, signOutOthers: $m('#pwOthers').checked });
      if (!r.ok) { const f = r.field === 'current' ? cpw : r.field === 'next' ? npw : null; if (f) { fieldMsg(f, r.error); f.focus(); f.select?.(); } else { pwErr.hidden = false; pwErr.textContent = r.error; } return; }
      e.target.reset(); drawRules(); [cpw, npw, npw2].forEach(i => { fieldMsg(i, ''); i.type = 'password'; });
      main.querySelectorAll('#pw .pw-toggle').forEach(b => { b.setAttribute('aria-pressed', 'false'); b.setAttribute('aria-label', 'Show password'); b.innerHTML = '<i data-lucide="eye"></i>'; }); icons($m('#pw'));
      toast(r.others ? 'Password changed. Your other devices were signed out.' : 'Password changed. Use it the next time you sign in.');
    } catch (ex) { fail(ex, 'The password could not be changed. Try again.'); }
    finally { btn.disabled = false; btn.classList.remove('busy'); }
  }, { signal });

  /* private vault */
  async function drawVault() {
    const box = $m('#vaultPanel'); if (!box) return;
    const { loadVaultState } = await import('./vaultrecovery.js');
    let st; try { st = await loadVaultState(); } catch (e) { box.innerHTML = `<p class="form-error">${esc(e.message)}</p>`; return; }
    if (!st.record) { box.innerHTML = `<p class="muted">You haven't set up the Private Vault yet. Files in it are encrypted in your browser before upload, and only you can open them.</p><div class="panel-foot"><a class="btn primary" href="${href('vault')}"><i data-lucide="lock-keyhole"></i>Set up the vault</a></div>`; return icons(box); }
    const rk = st.recovery;
    box.innerHTML = `<dl class="status-list">
        <div><dt>Passphrase</dt><dd><span class="status s-active">Set</span><small>Last changed ${esc(fmtDate(st.record.updated_at || st.record.created_at))}</small></dd></div>
        <div><dt>Recovery key</dt><dd>${rk ? `<span class="status s-active">Set up</span><small>${esc(fmtDate(rk.updated_at))}${rk.key_hint ? `, ends in ${esc(rk.key_hint)}` : ''}</small>` : `<span class="status s-pending">Not set up</span><small>${st.recoveryAvailable ? 'Needed to reset a forgotten passphrase' : 'Needs migration 010 (README)'}</small>`}</dd></div></dl>
      <div class="btn-row"><button class="btn" data-s="v-pass"><i data-lucide="key-round"></i>Change passphrase</button>${st.recoveryAvailable ? `<button class="btn" data-s="v-rk"><i data-lucide="life-buoy"></i>${rk ? 'Replace recovery key' : 'Set up recovery key'}</button>` : ''}</div>
      <div class="or-row"><span>Can't remember your vault passphrase?</span><button class="btn ghost" data-s="v-forgot"><i data-lucide="mail"></i>Forgot Private Vault password?</button></div>
      <p class="hint">The vault is end-to-end encrypted. Recovery needs your recovery key and a link sent to ${esc(S.user.email)}; your files are never re-encrypted or deleted.</p>`;
    icons(box); box._state = st;
  }
  if (S.v3) drawVault();

  /* sharing services */
  async function runCheck(btn) {
    btn.disabled = true; btn.classList.add('busy');
    const list = $m('#svcList'); list.querySelectorAll('.svc-state').forEach(s => { s.textContent = 'Checking…'; s.className = 'svc-state'; });
    try {
      const { checkSharingServices } = await import('../edge.js');
      const res = await checkSharingServices();
      list.innerHTML = res.map(r => `<li class="${r.ok ? 'ok' : 'bad'}"><span class="svc-dot"></span><span><strong>${esc(r.fn)}</strong><small>${esc(r.ok ? (r.fn === 'transfer-accept' ? 'Accepts files sent between accounts. ' : 'Opens share links for visitors. ') + r.detail : r.detail)}</small></span><span class="svc-state">${esc(r.text)}</span></li>`).join('');
      toast(res.every(r => r.ok) ? 'Both sharing services are working.' : 'A sharing service needs attention. See Settings → Sharing services.', res.every(r => r.ok) ? 'ok' : 'err');
    } finally { btn.disabled = false; btn.classList.remove('busy'); }
  }

  main.addEventListener('change', async e => { const t = e.target.closest('[data-pref]'); if (!t) return; try { await savePrefs({ [t.dataset.pref]: t.checked }); toast('Setting saved.'); } catch (err) { t.checked = !t.checked; fail(err); } }, { signal });
  main.addEventListener('click', async e => {
    const nav = e.target.closest('[data-sec]'); if (nav) { e.preventDefault(); const el = $m('#set-' + nav.dataset.sec); el?.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' }); el?.classList.add('flash'); setTimeout(() => el?.classList.remove('flash'), 1200); return; }
    const th = e.target.closest('[data-theme-pick]'); if (th) { setTheme(th.dataset.themePick); main.querySelectorAll('[data-theme-pick]').forEach(b => b.setAttribute('aria-checked', String(b === th))); document.dispatchEvent(new Event('ll:theme')); return; }
    const sb_ = e.target.closest('[data-s]'); const s = sb_?.dataset.s; if (!s) return;
    if (s === 'reset') { const { error } = await sb.auth.resetPasswordForEmail(S.user.email, { redirectTo: new URL('login.html?reset=1', location.href).href }); if (error) return fail(error); if (S.v3) sb.rpc('record_security_event', { p_type: 'password_reset_requested' }).then(() => {}); toast('Reset link sent to your email.'); }
    if (s === 'svc') return runCheck(sb_);
    if (s === 'v-pass' || s === 'v-rk' || s === 'v-forgot') {
      const vr = await import('./vaultrecovery.js'); const st = $m('#vaultPanel')._state;
      try {
        if (s === 'v-pass' && await vr.changePassphraseDialog(st.record)) drawVault();
        if (s === 'v-rk' && await vr.setupRecoveryKey(st.record, { replacing: !!st.recovery })) drawVault();
        if (s === 'v-forgot') await vr.requestRecoveryEmail();
      } catch (err) { fail(err); }
      return;
    }
    if (s === 'delreq') { const reason = await modal({ title: 'Request account deletion?', ok: 'Send request', danger: true, body: '<p class="lead">The administrator will delete your account and all of your files. You can cancel the request until then.</p><label class="field">Reason (optional)<textarea name="r" rows="3" maxlength="500"></textarea></label>', onOk: d => d.querySelector('[name=r]').value.trim() || ' ' });
      if (!reason) return; const { error } = await sb.rpc('request_account_deletion', { p_reason: reason.trim() || null }); if (error) return fail(error); toast('Deletion request recorded.'); refresh(); }
    if (s === 'cancel-del') { if (!(await modal({ title: 'Keep your account?', body: '<p class="lead">Your deletion request will be withdrawn and your account kept.</p>', ok: 'Keep my account', cancel: 'Back' }))) return; const { error } = await sb.rpc('request_account_deletion', { p_cancel: true }); if (error) return fail(error); toast('Deletion request cancelled.'); refresh(); }
  }, { signal });
  // Deep link: #/settings/vault, #/settings/password, …
  if (args[0]) requestAnimationFrame(() => $m('#set-' + args[0])?.scrollIntoView({ block: 'start' }));
}
