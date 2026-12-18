/* ===== Private Vault: end-to-end encrypted files (keys never leave this browser) ===== */
import { sb, esc, fmtSize, fmtDate, toast, SUPABASE_URL, SUPABASE_ANON_KEY, BUCKET, VAULT_MAX } from '../config.js';
import { extOf, uploadWithProgress } from '../files.js';
import { S, signedUrl, removeObjects } from '../store.js';
import { icons, emptyState, errorBox, skeleton, modal, confirmDialog, fail, iconFor, catClass, saveBlob, plural, relTime } from '../ui.js';
import { createVault, unlockVault, encryptFile, decryptMeta, decryptFile, passphraseProblem, WrongPassphraseError } from '../lib/vaultcrypto.js';
import { showRecoveryKey, setupRecoveryKey, changePassphraseDialog, requestRecoveryEmail } from './vaultrecovery.js';
import { renderPdf } from '../lib/pdfview.js';

let master = null, idleTimer = null; const IDLE_MS = 5 * 60 * 1000;
// Used by the recovery page: the recovered (non-extractable) master key unlocks the vault straight away.
export function unlockWith(key) { master = key; bump(); }
export function lockVault(reason) {
  if (!master) return; master = null; clearTimeout(idleTimer);
  sb.rpc('record_security_event', { p_type: 'vault_locked', p_details: reason ? { reason } : {} }).then(() => {});
}
const bump = () => { clearTimeout(idleTimer); idleTimer = setTimeout(() => { lockVault('idle'); document.dispatchEvent(new Event('ll:vault-locked')); }, IDLE_MS); };

export async function render(main, { signal }) {
  main.classList.add('vault-room');
  signal.addEventListener('abort', () => { main.classList.remove('vault-room'); lockVault('left'); });
  document.addEventListener('ll:vault-locked', () => draw(), { signal });
  ['pointerdown', 'keydown'].forEach(ev => main.addEventListener(ev, () => master && bump(), { signal }));
  let record = null, items = [], recovery = undefined;
  async function draw() {
    main.innerHTML = `<header class="page-head vault-head"><div class="page-title"><h1><i data-lucide="lock-keyhole"></i>Private Vault</h1><p>Files here are encrypted in this browser before they are uploaded. LockLeaf stores only encrypted data and cannot open it. A forgotten passphrase can be reset with your recovery key and a link sent to your e-mail.</p></div><div class="page-actions" id="vaultActs"></div></header><div id="vbody">${skeleton(3)}</div>`;
    icons(main);
    const { data, error } = await sb.from('vault_keys').select('*').eq('user_id', S.user.id).maybeSingle();
    if (error) { main.querySelector('#vbody').innerHTML = errorBox(error, ''); return icons(main); }
    record = data;
    if (record && recovery === undefined) { const r = await sb.from('vault_recovery_keys').select('key_hint,updated_at').eq('user_id', S.user.id).maybeSingle(); recovery = r.error ? false : r.data; }
    if (!record) return setupView(); if (!master) return unlockView(); return listView();
  }
  const body = () => main.querySelector('#vbody');
  function setupView() {
    body().innerHTML = `<section class="vault-card"><span class="vault-lock"><i data-lucide="shield-plus"></i></span><h2>Set up your vault</h2><p>Choose a passphrase you don't use anywhere else. It never leaves this browser. You will also get a recovery key: with it and a link sent to your e-mail you can reset a forgotten passphrase without losing files.</p>
      <form id="vsetup" novalidate><div class="field"><label for="vp1">Vault passphrase</label><div class="pw-field"><input type="password" id="vp1" autocomplete="new-password" minlength="10" required aria-describedby="vp1-msg"><button type="button" class="pw-toggle" data-toggle-pw="vp1" aria-label="Show password" aria-pressed="false"><i data-lucide="eye"></i></button></div><p class="field-msg" id="vp1-msg">At least 10 characters.</p></div>
      <div class="field"><label for="vp2">Repeat passphrase</label><div class="pw-field"><input type="password" id="vp2" autocomplete="new-password" required><button type="button" class="pw-toggle" data-toggle-pw="vp2" aria-label="Show password" aria-pressed="false"><i data-lucide="eye"></i></button></div></div>
      <label class="check"><input type="checkbox" id="vok" required> I understand that without my passphrase or my recovery key, nobody can open the vault, including LockLeaf.</label><p class="form-error" id="verr" hidden></p><button class="btn primary lg">Create vault</button></form></section>`;
    icons(main);
    main.querySelector('#vsetup').onsubmit = async e => {
      e.preventDefault(); const p1 = main.querySelector('#vp1').value, p2 = main.querySelector('#vp2').value, err = main.querySelector('#verr'); err.hidden = true;
      const problem = passphraseProblem(p1) || (p1 !== p2 ? 'The passphrases do not match.' : null) || (!main.querySelector('#vok').checked ? 'Tick the box to confirm you understand how the vault is protected.' : null);
      if (problem) { err.hidden = false; err.textContent = problem; return; }
      const btn = e.target.querySelector('button'); btn.classList.add('busy'); btn.disabled = true;
      try {
        const v = await createVault(p1, undefined, { withRecovery: true }); const { error } = await sb.from('vault_keys').insert({ user_id: S.user.id, ...v.record }); if (error) throw error;
        sb.rpc('record_security_event', { p_type: 'vault_created' }).then(() => {});
        const { error: rkError } = await sb.rpc('set_vault_recovery_key', { p_salt: v.recovery.salt, p_wrapped_key: v.recovery.wrapped_key, p_wrap_iv: v.recovery.wrap_iv, p_key_hint: v.recovery.key_hint });
        if (rkError) { recovery = false; toast('Vault created. Recovery keys need the database upgrade (migration 010), so set one up later from Settings.', 'err'); }
        else { recovery = { key_hint: v.recovery.key_hint, updated_at: new Date().toISOString() }; while (!(await showRecoveryKey(v.recoveryKey))) { /* must be saved */ } }
        master = v.master; bump(); toast('Vault created and unlocked.'); draw(); }
      catch (ex) { err.hidden = false; err.textContent = ex.message; btn.classList.remove('busy'); btn.disabled = false; }
    };
  }
  function unlockView() {
    body().innerHTML = `<section class="vault-card"><span class="vault-lock"><i data-lucide="lock"></i></span><h2>Vault locked</h2><p>Enter your vault passphrase. It locks again after five minutes without activity or when you leave this page.</p>
      <form id="vunlock" novalidate><div class="field"><label for="vp">Vault passphrase</label><div class="pw-field"><input type="password" id="vp" autocomplete="current-password" required autofocus><button type="button" class="pw-toggle" data-toggle-pw="vp" aria-label="Show password" aria-pressed="false"><i data-lucide="eye"></i></button></div></div><p class="form-error" id="verr" hidden></p>
        <div class="vault-unlock-foot"><button class="btn primary lg">Unlock</button><button type="button" class="link" data-v="forgot">Forgot Private Vault password?</button></div></form></section>`;
    icons(main); main.querySelector('#vp').focus();
    main.querySelector('#vunlock').onsubmit = async e => {
      e.preventDefault(); const err = main.querySelector('#verr'); err.hidden = true; const btn = e.target.querySelector('button'); btn.classList.add('busy'); btn.disabled = true;
      try { master = await unlockVault(main.querySelector('#vp').value, record); bump(); sb.rpc('record_security_event', { p_type: 'vault_unlocked' }).then(() => {}); draw(); }
      catch (ex) { err.hidden = false; err.textContent = ex instanceof WrongPassphraseError ? ex.message : 'The vault could not be unlocked.'; if (ex instanceof WrongPassphraseError) sb.rpc('record_security_event', { p_type: 'vault_unlock_failed' }).then(() => {}); btn.classList.remove('busy'); btn.disabled = false; main.querySelector('#vp').select(); }
    };
  }
  async function listView() {
    main.querySelector('#vaultActs').innerHTML = `<button class="btn ghost" data-v="pass"><i data-lucide="key-round"></i>Change passphrase</button><button class="btn ghost" data-v="lock"><i data-lucide="lock"></i>Lock</button><button class="btn primary" data-v="add"><i data-lucide="file-lock"></i>Add files</button>`;
    icons(main.querySelector('#vaultActs'));
    const { data, error } = await sb.from('vault_items').select('*').order('created_at', { ascending: false }); if (error) { body().innerHTML = errorBox(error, ''); return icons(main); }
    items = await Promise.all((data || []).map(async it => { try { return { ...it, meta: await decryptMeta(master, it) }; } catch { return { ...it, meta: { name: 'Unreadable item', size: it.size_enc, type: '' }, broken: true }; } }));
    const banner = recovery === null ? `<div class="vault-banner" role="note"><i data-lucide="life-buoy"></i><p><strong>Add a recovery key.</strong> If you forget your passphrase, a recovery key and a link sent to your e-mail let you reset it without losing files.</p><button class="btn sm primary" data-v="recovery">Set up recovery key</button></div>` : '';
    body().innerHTML = `${banner}<input type="file" id="vpick" multiple hidden>${items.length ? `<ul class="vault-list">${items.map(it => `<li data-vid="${it.id}"><span class="file-ico ${catClass({ name: it.meta.name })}"><i data-lucide="${iconFor({ name: it.meta.name })}"></i></span>
      <span class="row-main"><strong>${esc(it.meta.name)}</strong><small>${fmtSize(it.meta.size)}, added ${fmtDate(it.created_at)}</small></span>
      <span class="row-acts">${it.broken ? '' : `<button class="btn sm ghost" data-v="open">Open</button><button class="icon-btn" data-v="dl" aria-label="Download ${esc(it.meta.name)}"><i data-lucide="download"></i></button>`}<button class="icon-btn" data-v="del" aria-label="Delete ${esc(it.meta.name)}"><i data-lucide="trash-2"></i></button></span></li>`).join('')}</ul>`
      : emptyState('file-lock-2', 'Your vault is empty', 'Add sensitive files such as ID scans or bank documents. They are encrypted before they leave this device.', '<button class="btn primary" data-v="add">Add files</button>')}
      <p class="vault-foot">AES-256-GCM, one random key per file, wrapped with a key derived from your passphrase (PBKDF2-SHA256, ${record.iterations.toLocaleString()} rounds). Vault files can't be shared, sent or searched.</p>`;
    icons(main);
    main.querySelector('#vpick').onchange = e => { addFiles([...e.target.files]); e.target.value = ''; };
  }
  async function addFiles(files) {
    const { data: { session } } = await sb.auth.getSession(); if (!session) return toast('Your session has expired. Sign in again.', 'err');
    let ok = 0;
    for (const f of files) {
      if (f.size > VAULT_MAX) { toast(`${f.name}: vault files must be under 25 MB.`, 'err'); continue; }
      if (!f.size) { toast(`${f.name} is empty.`, 'err'); continue; }
      const id = crypto.randomUUID(), path = `${S.user.id}/vault/${id}.enc`;
      try {
        toast(`Encrypting ${f.name}…`);
        const { cipher, item } = await encryptFile(master, await f.arrayBuffer(), { name: f.name, type: f.type || 'application/octet-stream', size: f.size, lastModified: f.lastModified });
        await uploadWithProgress({ base: SUPABASE_URL, key: SUPABASE_ANON_KEY, token: session.access_token, bucket: BUCKET, path, file: new Blob([cipher], { type: 'application/octet-stream' }), onProgress: () => {} });
        const { error } = await sb.from('vault_items').insert({ id, user_id: S.user.id, storage_path: path, size_enc: cipher.byteLength, ...item });
        if (error) { await sb.storage.from(BUCKET).remove([path]); throw error; }
        ok++;
      } catch (e) { fail(e, `${f.name} could not be added.`); }
    }
    if (ok) toast(`Encrypted and stored ${plural(ok, 'file')}.`); listView();
  }
  async function decrypted(it) { const res = await fetch(await signedUrl(it.storage_path)); if (!res.ok) throw new Error('The encrypted file could not be downloaded.'); return new Blob([await decryptFile(master, await res.arrayBuffer(), it)], { type: it.meta.type || 'application/octet-stream' }); }
  main.addEventListener('click', async e => {
    const b = e.target.closest('[data-v]'); if (!b) return; const a = b.dataset.v; const it = items.find(x => x.id === b.closest('[data-vid]')?.dataset.vid);
    try {
      if (a === 'forgot') return requestRecoveryEmail();
      if (!master && a !== 'lock') return draw();
      if (a === 'add') return main.querySelector('#vpick').click();
      if (a === 'lock') { lockVault('manual'); toast('Vault locked.'); return draw(); }
      if (a === 'dl') { saveBlob(await decrypted(it), it.meta.name); return; }
      if (a === 'open') {
        const ext = extOf(it.meta.name), SAFE = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', pdf: 'application/pdf' };
        // The preview type comes from the extension, never from stored metadata, so a renamed HTML file can't run as a page.
        const blob = new Blob([await decrypted(it)], { type: SAFE[ext] || 'text/plain' }), url = URL.createObjectURL(blob);
        const viewer = /^(png|jpe?g|gif|webp)$/.test(ext) ? `<img src="${url}" alt="" class="vault-preview">` : ext === 'pdf' ? '<div class="vault-pdf" aria-busy="true"></div>'
          : /^(txt|md|csv|json|log)$/.test(ext) ? `<pre class="v-code">${esc((await blob.text()).slice(0, 200000))}</pre>` : '<p class="lead">Preview is not available for this type. Download it to open it.</p>';
        let pdfView = null;
        await modal({ title: it.meta.name, wide: true, cancel: 'Close', hideOk: true, body: `${viewer}<p class="hint">Decrypted in this browser only. The preview is removed when you close it.</p>`,
          onOpen: async d => { const box = d.querySelector('.vault-pdf'); if (!box) return; try { pdfView = await renderPdf(box, { data: new Uint8Array(await blob.arrayBuffer()) }, { label: it.meta.name }); } catch (e) { box.innerHTML = `<p class="form-error">${esc(e.message || 'This PDF could not be shown. Download it to open it.')}</p>`; } box.removeAttribute('aria-busy'); } });
        pdfView?.destroy(); URL.revokeObjectURL(url); return;
      }
      if (a === 'del') {
        if (!(await confirmDialog('Delete from vault?', `“${it.meta.name}” will be deleted permanently. Vault files do not go to the recycle bin.`, 'Delete permanently', { danger: true }))) return;
        const { error } = await sb.from('vault_items').delete().eq('id', it.id); if (error) throw error; await removeObjects([it.storage_path]); toast('Deleted from vault.'); return listView();
      }
      if (a === 'pass') { const next = await changePassphraseDialog(record); if (next) record = next; }
      if (a === 'recovery') { if (await setupRecoveryKey(record, { replacing: !!recovery })) { recovery = { key_hint: '', updated_at: new Date().toISOString() }; listView(); } }
    } catch (err) { fail(err); }
  }, { signal });
  draw();
}
