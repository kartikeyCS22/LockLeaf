/* ===== Private Vault: recovery key and e-mail recovery =====
   Forgotten passphrase → e-mailed link (time-limited, single use, confirmed by Supabase Auth) + recovery key
   → new passphrase. The recovery key unwraps the same vault master key, so every vault file stays readable.
   LockLeaf never receives the passphrase or the recovery key. */
import { sb, esc, toast, fmtDate } from '../config.js';
import { S } from '../store.js';
import { pageHead, icons, modal, fail, pwField, fieldMsg, copyText, saveBlob, errorMessage } from '../ui.js';
import { go, href } from '../router.js';
import { createRecoveryKey, recoverVault, formatRecoveryKey, parseRecoveryKey, passphraseProblem, changePassphrase, decryptMeta, WrongRecoveryKeyError, PBKDF2_ITERATIONS } from '../lib/vaultcrypto.js';

export const PENDING_KEY = 'll-vault-recovery';
const missing010 = e => ['42P01', 'PGRST205', 'PGRST202', '42883'].includes(e?.code) || /vault_recovery|schema cache|does not exist/i.test(e?.message || '');

export async function loadVaultState() {
  const [k, r] = await Promise.all([sb.from('vault_keys').select('*').eq('user_id', S.user.id).maybeSingle(),
    sb.from('vault_recovery_keys').select('key_hint,created_at,updated_at').eq('user_id', S.user.id).maybeSingle()]);
  if (k.error) throw k.error;
  return { record: k.data, recovery: r.error ? null : r.data, recoveryAvailable: !r.error || !missing010(r.error) };
}

/* ---------- show a recovery key once ---------- */
export function showRecoveryKey(key, { title = 'Save your recovery key', intro = '' } = {}) {
  const pretty = formatRecoveryKey(key);
  return modal({ title, ok: 'I saved it', cancel: 'Back', body: `
    <p class="lead">${intro || 'If you ever forget your vault passphrase, this key and a link sent to your e-mail let you set a new one without losing any files.'}</p>
    <div class="rk-box" aria-label="Recovery key"><code id="rkText">${esc(pretty)}</code></div>
    <div class="btn-row rk-actions"><button type="button" class="btn" data-rk="copy"><i data-lucide="copy"></i>Copy</button><button type="button" class="btn" data-rk="download"><i data-lucide="download"></i>Download as text file</button></div>
    <ul class="rk-rules"><li>Keep it somewhere safe and offline, such as a password manager or printed paper.</li><li>LockLeaf does not keep a copy and cannot show it again.</li><li>Anyone with this key <em>and</em> access to your e-mail could reset your vault passphrase.</li></ul>
    <label class="check rk-confirm"><input type="checkbox" name="saved"> I have saved my recovery key somewhere safe.</label>`,
    onOpen: d => d.addEventListener('click', e => {
      const a = e.target.closest('[data-rk]')?.dataset.rk; if (!a) return;
      if (a === 'copy') copyText(pretty, 'Recovery key copied.');
      if (a === 'download') saveBlob(new Blob([`LockLeaf Private Vault recovery key\nAccount: ${S.user.email}\nCreated: ${new Date().toLocaleString()}\n\n${pretty}\n\nKeep this file private. Together with access to your e-mail it can reset your vault passphrase.\n`], { type: 'text/plain' }), 'LockLeaf vault recovery key.txt');
    }),
    onOk: d => { if (!d.querySelector('[name=saved]').checked) throw new Error('Tick the box to confirm that you saved the key.'); return true; } });
}
// The modal above cannot be dismissed without confirming: keep asking until it is confirmed.
async function insistOnSaving(key, opts) { while (!(await showRecoveryKey(key, opts))) { /* re-open */ } }

/* ---------- set up or replace the recovery key ---------- */
export async function setupRecoveryKey(record, { replacing = false } = {}) {
  let result = null;
  const ok = await modal({ title: replacing ? 'Replace recovery key' : 'Set up a recovery key', ok: 'Create recovery key', body: `
    <p class="lead">Enter your vault passphrase. LockLeaf will create a new recovery key in this browser${replacing ? ' and the old key will stop working' : ''}.</p>
    ${pwField('rkPass', 'Vault passphrase', { autocomplete: 'current-password', attrs: 'required' })}`,
    onOk: async d => {
      const p = d.querySelector('#rkPass'); if (!p.value) { fieldMsg(p, 'Enter your vault passphrase.'); p.focus(); return false; }
      try { result = await createRecoveryKey(p.value, record); } catch (e) { fieldMsg(p, e.message || 'That passphrase does not unlock this vault.'); p.select(); return false; }
      const { error } = await sb.rpc('set_vault_recovery_key', { p_salt: result.recovery.salt, p_wrapped_key: result.recovery.wrapped_key, p_wrap_iv: result.recovery.wrap_iv, p_key_hint: result.recovery.key_hint });
      if (error) throw missing010(error) ? new Error('Recovery keys need the LockLeaf database upgrade (migration 010 in the README).') : error;
      return true;
    } });
  if (!ok || !result) return false;
  await insistOnSaving(result.recoveryKey, { title: 'Save your new recovery key', intro: replacing ? 'Your previous recovery key no longer works. Save this one instead.' : '' });
  toast('Recovery key saved. Your vault can now be recovered from your e-mail.');
  return true;
}

/* ---------- change passphrase (needs the current one) ---------- */
export async function changePassphraseDialog(record) {
  let next = null;
  const ok = await modal({ title: 'Change vault passphrase', ok: 'Change passphrase', body: `
    ${pwField('vpOld', 'Current passphrase', { autocomplete: 'current-password', attrs: 'required' })}
    ${pwField('vpNew', 'New passphrase', { autocomplete: 'new-password', attrs: 'required minlength="10"', hint: 'At least 10 characters. Use one you don\'t use anywhere else.' })}
    ${pwField('vpNew2', 'Repeat new passphrase', { autocomplete: 'new-password', attrs: 'required' })}`,
    onOk: async d => {
      const [o, n, r] = ['#vpOld', '#vpNew', '#vpNew2'].map(s => d.querySelector(s)); [o, n, r].forEach(i => fieldMsg(i, ''));
      const problem = passphraseProblem(n.value);
      if (!o.value) { fieldMsg(o, 'Enter your current passphrase.'); o.focus(); return false; }
      if (problem) { fieldMsg(n, problem); n.focus(); return false; }
      if (n.value !== r.value) { fieldMsg(r, 'The new passphrases do not match.'); r.focus(); return false; }
      try { next = await changePassphrase(o.value, n.value, record); } catch (e) { fieldMsg(o, e.message); o.select(); return false; }
      const { error } = await sb.from('vault_keys').update(next).eq('user_id', S.user.id); if (error) throw error;
      return true;
    } });
  if (!ok || !next) return null;
  sb.rpc('record_security_event', { p_type: 'vault_passphrase_changed' }).then(() => {});
  toast('Vault passphrase changed. Your recovery key still works.');
  return { ...record, ...next };
}

/* ---------- forgot passphrase: send the e-mail link ---------- */
export async function requestRecoveryEmail() {
  let state;
  try { state = await loadVaultState(); } catch (e) { return fail(e); }
  if (!state.record) { toast('You have not set up a Private Vault yet.', 'err'); return go('vault'); }
  if (!state.recovery) {
    return modal({ title: 'Recovery isn’t set up for this vault', cancel: 'Close', hideOk: true, body: `
      <p class="lead">Your vault is end-to-end encrypted: only your passphrase or a recovery key can open it. This vault has no recovery key, so LockLeaf cannot reset its passphrase without making the files unreadable.</p>
      <p class="hint">If you remember the passphrase, set up a recovery key now from Settings → Private Vault, so you can recover the vault in future.${state.recoveryAvailable ? '' : ' (Recovery keys need migration 010 from the README.)'}</p>` });
  }
  const sent = await modal({ title: 'Reset your vault passphrase', ok: 'Email me a recovery link', body: `
    <p class="lead">We will send a secure link to <strong>${esc(S.user.email)}</strong>. It works once and expires after 30 minutes.</p>
    <ol class="steps"><li>Open the link from the e-mail on this or another device.</li><li>Enter your recovery key${state.recovery.key_hint ? ` (the one ending in <strong>${esc(state.recovery.key_hint)}</strong>)` : ''}.</li><li>Choose a new vault passphrase. Your files stay exactly as they are.</li></ol>`,
    onOk: async () => {
      const { data, error } = await sb.rpc('start_vault_recovery'); if (error) throw error;
      if (data.status === 'rate_limited') throw new Error('Too many recovery requests. Wait an hour and try again.');
      if (data.status !== 'created') throw new Error('Recovery could not be started for this vault.');
      const link = new URL('dashboard.html', location.href); link.search = '?vault_recovery=' + encodeURIComponent(`${data.request_id}.${data.token}`); link.hash = '';
      const { error: mailError } = await sb.auth.signInWithOtp({ email: S.user.email, options: { shouldCreateUser: false, emailRedirectTo: link.href } });
      if (mailError) throw new Error(/rate|too many|429|seconds/i.test(mailError.message) || mailError.status === 429 ? 'Too many e-mails were sent recently. Wait a few minutes and try again.' : `The e-mail could not be sent: ${mailError.message}`);
      return data;
    } });
  if (!sent) return;
  toast(`Recovery link sent to ${S.user.email}. It expires in 30 minutes.`);
  return modal({ title: 'Check your e-mail', cancel: 'Done', hideOk: true, body: `<p class="lead">We sent a recovery link to <strong>${esc(S.user.email)}</strong>. Open it within 30 minutes. If you don’t see it, check your spam folder.</p><p class="hint">Requesting another link makes this one stop working.</p>` });
}

/* ---------- the page the e-mailed link opens: #/vault-recovery ---------- */
const STATES = {
  invalid: ['link-2-off', 'This recovery link is not valid', 'It may be incomplete, or it belongs to a different account. Request a new link.'],
  used: ['circle-check', 'This link was already used', 'Each recovery link works once. If you still need to reset your passphrase, request a new link.'],
  superseded: ['refresh-cw', 'A newer link was requested', 'Only the most recent recovery link works. Open the newest e-mail, or request another link.'],
  expired: ['clock-alert', 'This recovery link has expired', 'Recovery links work for 30 minutes. Request a new one.'],
  email_required: ['mail', 'Open this from the e-mail link', 'For your security, recovery continues only after you open the link from the e-mail we sent.'],
  no_recovery_key: ['key-round', 'No recovery key for this vault', 'This vault has no recovery key, so its passphrase cannot be reset.'],
  no_vault: ['lock-keyhole', 'No Private Vault', 'This account has not set up a Private Vault.'],
  none: ['mail', 'Reset your vault passphrase', 'Open the recovery link from the e-mail we sent you. You can also request a new link here.'],
};
export async function render(main, { signal }) {
  main.classList.add('vault-room');
  signal.addEventListener('abort', () => main.classList.remove('vault-room'));
  const pending = sessionStorage.getItem(PENDING_KEY) || '';
  const [reqId, token] = pending.split('.');
  main.innerHTML = pageHead({ title: 'Recover Private Vault', back: href('vault') }) + '<div id="vrBody" class="vault-card wide"><div class="skeleton-list"><div class="skel"></div><div class="skel"></div></div></div>';
  icons(main);
  const body = main.querySelector('#vrBody');
  const stateView = (status) => {
    const [ic, t, d] = STATES[status] || STATES.invalid;
    body.innerHTML = `<span class="vault-lock"><i data-lucide="${ic}"></i></span><h2>${esc(t)}</h2><p>${esc(d)}</p><div class="btn-row">${['no_vault', 'no_recovery_key'].includes(status) ? '' : '<button class="btn primary" data-vr="resend"><i data-lucide="send"></i>Send a new link</button>'}<a class="btn ghost" href="${href('vault')}">Back to the vault</a></div>`;
    icons(body);
  };
  body.addEventListener('click', e => { if (e.target.closest('[data-vr=resend]')) requestRecoveryEmail(); }, { signal });
  if (!/^[0-9a-f-]{36}$/i.test(reqId || '') || !token) return stateView('none');
  const { data: st, error } = await sb.rpc('check_vault_recovery', { p_request_id: reqId, p_token: token });
  if (error) { body.innerHTML = `<h2>Recovery is not available</h2><p>${esc(errorMessage(error))}</p>`; return; }
  if (st.status !== 'ready') { if (['used', 'expired', 'invalid', 'superseded'].includes(st.status)) sessionStorage.removeItem(PENDING_KEY); return stateView(st.status); }
  body.innerHTML = `<span class="vault-lock"><i data-lucide="key-round"></i></span><h2>Choose a new vault passphrase</h2>
    <p>Your e-mail is confirmed. Enter your recovery key${st.key_hint ? `, the one ending in <strong>${esc(st.key_hint)}</strong>,` : ''} and a new passphrase. This link expires ${esc(new Date(st.expires_at).toLocaleTimeString(undefined, { timeStyle: 'short' }))}.</p>
    <form id="vrForm" novalidate>
      <div class="field"><label for="vrKey">Recovery key</label><input id="vrKey" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX" aria-describedby="vrKey-msg" required><p class="field-msg" id="vrKey-msg" aria-live="polite"></p></div>
      ${pwField('vrNew', 'New vault passphrase', { autocomplete: 'new-password', attrs: 'required minlength="10"', hint: 'At least 10 characters. Use one you don\'t use anywhere else.' })}
      ${pwField('vrNew2', 'Repeat new passphrase', { autocomplete: 'new-password', attrs: 'required' })}
      <p class="form-error" id="vrErr" role="alert" hidden></p>
      <button class="btn primary lg">Reset passphrase</button></form>
    <p class="vault-foot">The recovery key unlocks your vault key in this browser and wraps it again with your new passphrase. Your files are not re-encrypted, moved or deleted. You will get a new recovery key afterwards.</p>`;
  icons(body);
  const f = body.querySelector('#vrForm'), keyIn = f.querySelector('#vrKey'), n1 = f.querySelector('#vrNew'), n2 = f.querySelector('#vrNew2'), err = f.querySelector('#vrErr');
  keyIn.addEventListener('input', () => fieldMsg(keyIn, ''), { signal }); keyIn.focus();
  f.addEventListener('submit', async e => {
    e.preventDefault(); err.hidden = true; [keyIn, n1, n2].forEach(i => fieldMsg(i, ''));
    const rk = parseRecoveryKey(keyIn.value);
    if (!rk) { fieldMsg(keyIn, 'Enter the 32-character recovery key. Spaces and dashes are fine.'); return keyIn.focus(); }
    const problem = passphraseProblem(n1.value); if (problem) { fieldMsg(n1, problem); return n1.focus(); }
    if (n1.value !== n2.value) { fieldMsg(n2, 'The new passphrases do not match.'); return n2.focus(); }
    const btn = f.querySelector('button.primary'); btn.disabled = true; btn.classList.add('busy');
    try {
      const [{ data: rec, error: e1 }, { data: vk, error: e2 }, { data: sample }] = await Promise.all([
        sb.from('vault_recovery_keys').select('*').eq('user_id', S.user.id).single(), sb.from('vault_keys').select('iterations').eq('user_id', S.user.id).single(),
        sb.from('vault_items').select('enc_meta,meta_iv').limit(1)]);
      if (e1 || e2) throw e1 || e2;
      const out = await recoverVault(rk, rec, n1.value, { iterations: vk.iterations || PBKDF2_ITERATIONS, check: async m => { if (sample?.[0]) await decryptMeta(m, sample[0]); } });
      const { data: done, error: e3 } = await sb.rpc('complete_vault_recovery', { p_request_id: reqId, p_token: token, p_iterations: out.vault.iterations, p_salt: out.vault.salt,
        p_wrapped_key: out.vault.wrapped_key, p_wrap_iv: out.vault.wrap_iv, p_recovery: out.recovery });
      if (e3) throw e3;
      if (done.status !== 'recovered') { sessionStorage.removeItem(PENDING_KEY); return stateView(done.status); }
      sessionStorage.removeItem(PENDING_KEY); [keyIn, n1, n2].forEach(i => { i.value = ''; });
      await insistOnSaving(out.recoveryKey, { title: 'Vault recovered: save your new recovery key', intro: 'Your passphrase was reset and every vault file is still readable. Your old recovery key no longer works, so save this new one.' });
      const { unlockWith } = await import('./vault.js'); unlockWith(out.master);
      toast('Vault recovered and unlocked.'); go('vault');
    } catch (ex) {
      err.hidden = false;
      err.textContent = ex instanceof WrongRecoveryKeyError ? 'That recovery key does not match this vault. Check it and try again.' : ex?.name === 'OperationError' ? 'The recovery key opened a different vault key than your files use. Nothing was changed.' : errorMessage(ex, 'The vault could not be recovered. Nothing was changed.');
      if (ex instanceof WrongRecoveryKeyError) { fieldMsg(keyIn, 'This key does not match.'); keyIn.select(); }
    } finally { btn.disabled = false; btn.classList.remove('busy'); }
  }, { signal });
}

export const recoverySummary = s => !s.record ? 'Not set up' : s.recovery ? `Recovery key set up ${fmtDate(s.recovery.updated_at)}${s.recovery.key_hint ? `, ends in ${s.recovery.key_hint}` : ''}` : 'No recovery key yet';
