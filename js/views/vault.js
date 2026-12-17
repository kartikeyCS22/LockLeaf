/* ===== Private Vault: end-to-end encrypted files (keys never leave this browser) ===== */
import { sb, esc, fmtSize, fmtDate, toast, SUPABASE_URL, SUPABASE_ANON_KEY, BUCKET, VAULT_MAX } from '../config.js';
import { extOf, uploadWithProgress } from '../files.js';
import { S, signedUrl, removeObjects } from '../store.js';
import { icons, emptyState, errorBox, skeleton, modal, confirmDialog, fail, iconFor, catClass, saveBlob, plural, relTime } from '../ui.js';
import { createVault, unlockVault, encryptFile, decryptMeta, decryptFile, changePassphrase, passphraseProblem, WrongPassphraseError } from '../lib/vaultcrypto.js';

let master = null, idleTimer = null; const IDLE_MS = 5 * 60 * 1000;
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
  let record = null, items = [];
  async function draw() {
    main.innerHTML = `<header class="page-head vault-head"><div class="page-title"><h1><i data-lucide="lock-keyhole"></i>Private Vault</h1><p>Files here are encrypted in this browser before they are uploaded. LockLeaf stores only encrypted data and cannot open it, or recover your passphrase.</p></div><div class="page-actions" id="vaultActs"></div></header><div id="vbody">${skeleton(3)}</div>`;
    icons(main);
    const { data, error } = await sb.from('vault_keys').select('*').eq('user_id', S.user.id).maybeSingle();
    if (error) { main.querySelector('#vbody').innerHTML = errorBox(error, ''); return icons(main); }
    record = data;
    if (!record) return setupView(); if (!master) return unlockView(); return listView();
  }
  const body = () => main.querySelector('#vbody');
  function setupView() {
    body().innerHTML = `<section class="vault-card"><h2>Set up your vault</h2><p>Choose a passphrase you don't use anywhere else. It is never sent to LockLeaf, so if you forget it, the files in the vault cannot be recovered by anyone.</p>
      <form id="vsetup" novalidate><label class="field">Vault passphrase<input type="password" id="vp1" autocomplete="new-password" minlength="10" required></label><label class="field">Repeat passphrase<input type="password" id="vp2" autocomplete="new-password" required></label>
      <label class="check"><input type="checkbox" id="vok" required> I understand that a lost passphrase means lost vault files.</label><p class="form-error" id="verr" hidden></p><button class="btn primary lg">Create vault</button></form></section>`;
    main.querySelector('#vsetup').onsubmit = async e => {
      e.preventDefault(); const p1 = main.querySelector('#vp1').value, p2 = main.querySelector('#vp2').value, err = main.querySelector('#verr'); err.hidden = true;
      const problem = passphraseProblem(p1) || (p1 !== p2 ? 'The passphrases do not match.' : null) || (!main.querySelector('#vok').checked ? 'Confirm that you understand the passphrase cannot be recovered.' : null);
      if (problem) { err.hidden = false; err.textContent = problem; return; }
      const btn = e.target.querySelector('button'); btn.classList.add('busy'); btn.disabled = true;
      try { const v = await createVault(p1); const { error } = await sb.from('vault_keys').insert({ user_id: S.user.id, ...v.record }); if (error) throw error; master = v.master; bump();
        sb.rpc('record_security_event', { p_type: 'vault_created' }).then(() => {}); toast('Vault created and unlocked.'); draw(); }
      catch (ex) { err.hidden = false; err.textContent = ex.message; btn.classList.remove('busy'); btn.disabled = false; }
    };
  }
  function unlockView() {
    body().innerHTML = `<section class="vault-card"><span class="vault-lock"><i data-lucide="lock"></i></span><h2>Vault locked</h2><p>Enter your vault passphrase. It locks again after five minutes without activity or when you leave this page.</p>
      <form id="vunlock" novalidate><label class="field">Vault passphrase<input type="password" id="vp" autocomplete="current-password" required autofocus></label><p class="form-error" id="verr" hidden></p><button class="btn primary lg">Unlock</button></form></section>`;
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
    body().innerHTML = `<input type="file" id="vpick" multiple hidden>${items.length ? `<ul class="vault-list">${items.map(it => `<li data-vid="${it.id}"><span class="file-ico ${catClass({ name: it.meta.name })}"><i data-lucide="${iconFor({ name: it.meta.name })}"></i></span>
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
      if (!master && a !== 'lock') return draw();
      if (a === 'add') return main.querySelector('#vpick').click();
      if (a === 'lock') { lockVault('manual'); toast('Vault locked.'); return draw(); }
      if (a === 'dl') { saveBlob(await decrypted(it), it.meta.name); return; }
      if (a === 'open') {
        const ext = extOf(it.meta.name), SAFE = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', pdf: 'application/pdf' };
        // The preview type comes from the extension, never from stored metadata, so a renamed HTML file can't run as a page.
        const blob = new Blob([await decrypted(it)], { type: SAFE[ext] || 'text/plain' }), url = URL.createObjectURL(blob);
        const viewer = /^(png|jpe?g|gif|webp)$/.test(ext) ? `<img src="${url}" alt="" class="vault-preview">` : ext === 'pdf' ? `<iframe src="${url}" title="${esc(it.meta.name)}" class="vault-preview frame"></iframe>`
          : /^(txt|md|csv|json|log)$/.test(ext) ? `<pre class="v-code">${esc((await blob.text()).slice(0, 200000))}</pre>` : '<p class="lead">Preview is not available for this type. Download it to open it.</p>';
        await modal({ title: it.meta.name, wide: true, cancel: 'Close', hideOk: true, body: `${viewer}<p class="hint">Decrypted in this browser only. The preview is removed when you close it.</p>` });
        URL.revokeObjectURL(url); return;
      }
      if (a === 'del') {
        if (!(await confirmDialog('Delete from vault?', `“${it.meta.name}” will be deleted permanently. Vault files do not go to the recycle bin.`, 'Delete permanently', { danger: true }))) return;
        const { error } = await sb.from('vault_items').delete().eq('id', it.id); if (error) throw error; await removeObjects([it.storage_path]); toast('Deleted from vault.'); return listView();
      }
      if (a === 'pass') {
        await modal({ title: 'Change vault passphrase', ok: 'Change passphrase', body: `<label class="field">Current passphrase<input type="password" name="o" required autocomplete="current-password"></label><label class="field">New passphrase<input type="password" name="n" required minlength="10" autocomplete="new-password"></label><label class="field">Repeat new passphrase<input type="password" name="r" required autocomplete="new-password"></label>`,
          onOk: async d => { const o = d.querySelector('[name=o]').value, n = d.querySelector('[name=n]').value; const p = passphraseProblem(n) || (n !== d.querySelector('[name=r]').value ? 'The new passphrases do not match.' : null); if (p) throw new Error(p);
            const next = await changePassphrase(o, n, record); const { error } = await sb.from('vault_keys').update(next).eq('user_id', S.user.id); if (error) throw error; record = { ...record, ...next };
            sb.rpc('record_security_event', { p_type: 'vault_passphrase_changed' }).then(() => {}); toast('Vault passphrase changed.'); } });
      }
    } catch (err) { fail(err); }
  }, { signal });
  draw();
}
