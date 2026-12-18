/* ===== Account-to-account transfers: Send, Incoming, Outgoing ===== */
import { sb, esc, fmtSize, TRANSFER_MAX, TRANSFER_MAX_FILES, TRANSFER_TOO_LARGE, QUOTA } from '../config.js';
import { extOf } from '../files.js';
import { S, refreshBadges, usage } from '../store.js';
import { pageHead, icons, emptyState, errorBox, skeleton, modal, confirmDialog, fail, toast, errorMessage, iconFor, catClass, fmtDateTime, relTime, timeTag, statusBadge, plural, segmented } from '../ui.js';
import { pickDocuments } from '../picker.js';
import { go, href } from '../router.js';
import { callFunction, problemMessage } from '../edge.js';

export const MSG = {
  found: 'LockLeaf account found. You can send files to this user.',
  not_found: 'No LockLeaf account is registered with this Gmail address.',
  error: 'Unable to verify this account. Please try again.',
  invalid_email: 'Enter a valid Gmail address, for example name@gmail.com.',
  not_gmail: 'Enter a valid Gmail address, for example name@gmail.com.',
  self: 'You cannot send files to your own account.',
  rate_limited: 'Too many lookups in a short time. Wait a few minutes and try again.',
};
export const GMAIL_RE = /^[a-z0-9]+(\.[a-z0-9]+)*(\+[a-z0-9._-]+)?@(gmail|googlemail)\.com$/i;
const STATUS = { pending: 'Pending', accepting: 'Processing', accepted: 'Accepted', rejected: 'Rejected', cancelled: 'Cancelled', failed: 'Failed', expired: 'Expired' };
const TCOLS = 'id,sender_id,recipient_id,sender_name,sender_email,recipient_name,recipient_email,message,status,total_bytes,file_count,attempts,last_error,created_at,expires_at,responded_at,cancelled_at,failed_at,expired_at,updated_at,file_transfer_items(id,filename,file_extension,file_size,mime_type,recipient_file_id)';
const initial = s => esc((s || '?').trim()[0]?.toUpperCase() || '?');

/* ---------------------------------------------------------------- Send */
export async function renderSend(main, { args, signal }) {
  let verified = null, files = [], requestId = crypto.randomUUID(), checking = false;
  if (args[0]) {
    const ids = args[0].split(',').filter(x => /^[0-9a-f-]{36}$/i.test(x)).slice(0, TRANSFER_MAX_FILES);
    if (ids.length) { const { data } = await sb.from('documents').select('id,name,original_filename,file_extension,file_size,category').in('id', ids).is('deleted_at', null); files = data || []; }
  }
  main.innerHTML = pageHead({ title: 'Send files', sub: 'Send files from your library straight to another LockLeaf account. Nothing is emailed: the recipient reviews and accepts the files inside LockLeaf.' }) + `
    <div class="send-layout">
      <form class="panel send-form" id="sendForm" novalidate>
        <section class="send-step"><h2><span class="step-n">1</span>Recipient</h2>
          <label class="field" for="rcpt">Recipient's Gmail address</label>
          <div class="inline-form"><input id="rcpt" type="email" inputmode="email" autocomplete="off" placeholder="name@gmail.com" maxlength="254" aria-describedby="rcptMsg"><button type="button" class="btn" id="verifyBtn">Verify</button></div>
          <div id="rcptMsg" class="field-msg" aria-live="polite"></div><div id="rcptCard"></div>
        </section>
        <section class="send-step"><h2><span class="step-n">2</span>Files</h2>
          <div id="fileBox"></div>
          <button type="button" class="btn" id="addFiles"><i data-lucide="plus"></i>Add files from your library</button>
          <p class="hint">Up to ${TRANSFER_MAX_FILES} files, ${fmtSize(TRANSFER_MAX)} each. Files you already stored are sent directly; nothing is uploaded again.</p>
        </section>
        <section class="send-step"><h2><span class="step-n">3</span>Message <span class="muted">(optional)</span></h2>
          <textarea id="msg" rows="3" maxlength="500" placeholder="Add a note for the recipient"></textarea><div class="counter"><span id="msgCount">0</span>/500</div>
        </section>
        <p class="form-error" id="sendErr" role="alert" hidden></p>
        <div class="send-foot"><span id="sendSummary" class="muted"></span><button type="submit" class="btn primary lg" id="sendBtn" disabled><i data-lucide="send"></i>Send transfer</button></div>
      </form>
      <aside class="send-aside"><h3>How it works</h3><ol class="steps">
        <li>We check that the Gmail address belongs to a LockLeaf account.</li><li>The recipient gets a notification and can review the file names and sizes.</li>
        <li>If they accept, independent copies are saved in their account and checked with SHA-256. Your originals stay exactly as they are.</li>
        <li>If they reject it, or don't respond within 7 days, nothing is shared.</li></ol>
        <p class="hint">You can cancel a transfer any time before it is accepted, from Outgoing transfers.</p></aside>
    </div>`;
  icons(main);
  const $m = s => main.querySelector(s), rcpt = $m('#rcpt');
  function drawFiles() {
    const total = files.reduce((a, f) => a + f.file_size, 0), oversize = files.filter(f => f.file_size > TRANSFER_MAX);
    $m('#fileBox').innerHTML = files.length ? `<ul class="send-files">${files.map(f => `<li class="${f.file_size > TRANSFER_MAX ? 'invalid' : ''}"><span class="file-ico ${catClass(f)}"><i data-lucide="${iconFor(f)}"></i></span>
      <span class="sf-name"><strong>${esc(f.name)}</strong><small>${esc((extOf(f.name) || f.file_extension || 'file').toUpperCase())}</small>${f.file_size > TRANSFER_MAX ? `<span class="field-msg err">${esc(TRANSFER_TOO_LARGE)}</span>` : ''}</span>
      <span class="sf-size">${fmtSize(f.file_size)}</span><button type="button" class="icon-btn" data-remove="${f.id}" aria-label="Remove ${esc(f.name)}"><i data-lucide="x"></i></button></li>`).join('')}</ul>
      <div class="send-total"><span>${plural(files.length, 'file')}</span><strong>${fmtSize(total)}</strong></div>` : '<div class="send-empty">No files added yet.</div>';
    $m('#addFiles').disabled = files.length >= TRANSFER_MAX_FILES;
    $m('#sendSummary').textContent = verified && files.length ? `${plural(files.length, 'file')} to ${verified.display_name}` : '';
    $m('#sendBtn').disabled = !verified || !files.length || oversize.length > 0;
    icons($m('#fileBox'));
  }
  function setMsg(kind, text) { const el = $m('#rcptMsg'); el.className = 'field-msg ' + kind; el.innerHTML = text ? `<i data-lucide="${kind === 'ok' ? 'circle-check' : 'circle-alert'}"></i>${esc(text)}` : ''; icons(el); }
  async function verify() {
    const email = rcpt.value.trim().toLowerCase(); verified = null; $m('#rcptCard').innerHTML = ''; drawFiles();
    if (!email) return setMsg('', '');
    if (!GMAIL_RE.test(email)) return setMsg('err', MSG.invalid_email);
    if (checking) return; checking = true; $m('#verifyBtn').classList.add('busy'); setMsg('', 'Checking…');
    try {
      const { data, error } = await sb.rpc('verify_transfer_recipient', { p_email: email });
      if (rcpt.value.trim().toLowerCase() !== email) return;          // input changed meanwhile
      if (error) throw error;
      if (data.status === 'found') {
        verified = { ...data, typed: email }; setMsg('ok', MSG.found);
        $m('#rcptCard').innerHTML = `<div class="person-card"><span class="avatar">${initial(data.display_name)}</span><span><strong>${esc(data.display_name)}</strong><small>${esc(data.email)}</small></span></div>`;
      } else setMsg('err', MSG[data.status] || MSG.error);
    } catch (e) { console.warn(e); const m = errorMessage(e, MSG.error); setMsg('err', /upgrade|offline|session/i.test(m) ? m : MSG.error); }
    finally { checking = false; $m('#verifyBtn').classList.remove('busy'); drawFiles(); }
  }
  rcpt.addEventListener('input', () => { if (verified) { verified = null; $m('#rcptCard').innerHTML = ''; setMsg('', ''); drawFiles(); } }, { signal });
  rcpt.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); verify(); } }, { signal });
  rcpt.addEventListener('blur', () => { if (rcpt.value.trim() && !verified && !checking) verify(); }, { signal });
  $m('#verifyBtn').addEventListener('click', verify, { signal });
  $m('#msg').addEventListener('input', e => { $m('#msgCount').textContent = e.target.value.length; }, { signal });
  $m('#addFiles').addEventListener('click', async () => {
    const picked = await pickDocuments({ title: 'Add files to send', okLabel: 'Add files', exclude: new Set(files.map(f => f.id)), max: TRANSFER_MAX_FILES - files.length, filter: { maxSize: TRANSFER_MAX, maxSizeReason: 'Over 25 MB' } });
    if (picked) { files = files.concat(picked.filter(p => !files.some(f => f.id === p.id))).slice(0, TRANSFER_MAX_FILES); drawFiles(); }
  }, { signal });
  $m('#fileBox').addEventListener('click', e => { const r = e.target.closest('[data-remove]'); if (r) { files = files.filter(f => f.id !== r.dataset.remove); drawFiles(); } }, { signal });
  $m('#sendForm').addEventListener('submit', async e => {
    e.preventDefault(); const err = $m('#sendErr'); err.hidden = true;
    if (files.some(f => f.file_size > TRANSFER_MAX)) { err.hidden = false; err.textContent = TRANSFER_TOO_LARGE; return; }
    if (!verified || verified.typed !== rcpt.value.trim().toLowerCase()) { err.hidden = false; err.textContent = 'Verify the recipient first.'; return; }
    const btn = $m('#sendBtn'); btn.disabled = true; btn.classList.add('busy');
    try {
      const { data, error } = await sb.rpc('create_file_transfer', { p_recipient_email: verified.typed, p_document_ids: files.map(f => f.id), p_message: $m('#msg').value.trim() || null, p_request_id: requestId });
      if (error) throw error;
      requestId = crypto.randomUUID();
      toast(`Transfer sent to ${verified.display_name}. They can accept it until ${new Date(data.expires_at).toLocaleDateString()}.`);
      go('outgoing', data.transfer_id);
    } catch (ex) { err.hidden = false; err.textContent = errorMessage(ex, 'The transfer could not be created. Try again.'); btn.disabled = false; }
    finally { btn.classList.remove('busy'); }
  }, { signal });
  drawFiles();
}

/* ---------------------------------------------------------------- shared card */
function transferCard(t, dir, focus) {
  const other = dir === 'in' ? { name: t.sender_name || t.sender_email, email: t.sender_email } : { name: t.recipient_name || t.recipient_email, email: t.recipient_email };
  const items = t.file_transfer_items || [];
  const when = t.status === 'accepted' ? `Accepted ${fmtDateTime(t.responded_at)}` : t.status === 'rejected' ? `Rejected ${fmtDateTime(t.responded_at)}` : t.status === 'cancelled' ? `Cancelled ${fmtDateTime(t.cancelled_at)}`
    : t.status === 'expired' ? `Expired ${fmtDateTime(t.expired_at || t.expires_at)}` : t.status === 'failed' ? `Failed ${fmtDateTime(t.failed_at)}` : `Expires ${relTime(t.expires_at)}`;
  return `<article class="transfer${t.id === focus ? ' focus' : ''}" data-tid="${t.id}" id="t-${t.id}">
    <header class="transfer-head"><span class="avatar ${dir === 'in' ? 'transit' : ''}">${initial(other.name)}</span>
      <div class="transfer-who"><strong>${dir === 'in' ? 'From' : 'To'} ${esc(other.name)}</strong><small>${esc(other.email)}</small></div>
      ${statusBadge(t.status, STATUS[t.status])}</header>
    <div class="transfer-meta"><span><i data-lucide="calendar"></i>Sent ${esc(fmtDateTime(t.created_at))}</span><span><i data-lucide="files"></i>${plural(t.file_count, 'file')}, ${fmtSize(t.total_bytes)}</span><span><i data-lucide="${t.status === 'pending' ? 'hourglass' : 'flag'}"></i>${esc(when)}</span></div>
    ${t.message ? `<blockquote class="transfer-msg">${esc(t.message)}</blockquote>` : ''}
    ${t.last_error && ['pending', 'failed'].includes(t.status) ? `<p class="transfer-error"><i data-lucide="circle-alert"></i>${esc(t.last_error)}</p>` : ''}
    <details class="transfer-files" ${t.id === focus || items.length <= 3 ? 'open' : ''}><summary>File details</summary><ul>${items.map(i => `<li><span class="file-ico ${catClass({ name: i.filename })}"><i data-lucide="${iconFor({ name: i.filename })}"></i></span><span class="tf-name">${esc(i.filename)}<small>${esc((i.file_extension || extOf(i.filename) || 'file').toUpperCase())} file</small></span><span class="tf-size">${fmtSize(i.file_size)}</span>${dir === 'in' && i.recipient_file_id ? `<a class="link" href="${href('files')}" data-open-doc="${i.recipient_file_id}">Open</a>` : ''}</li>`).join('')}</ul></details>
    ${dir === 'in' && t.status === 'pending' ? '<p class="transfer-progress" role="status" aria-live="polite" hidden></p>' : ''}
    <footer class="transfer-acts">${dir === 'in' && t.status === 'pending' ? `<button class="btn ghost" data-t="reject">Reject</button><button class="btn primary" data-t="accept"><i data-lucide="check"></i>Accept transfer</button>`
      : dir === 'in' && t.status === 'accepting' ? '<span class="muted">Copying files…</span>'
      : dir === 'out' && t.status === 'pending' ? '<button class="btn ghost danger" data-t="cancel">Cancel transfer</button>'
      : dir === 'in' && t.status === 'accepted' ? '<button class="btn ghost" data-t="folder"><i data-lucide="folder-open"></i>Open Received files</button>' : ''}</footer></article>`;
}

/* ---------------------------------------------------------------- Incoming / Outgoing */
export async function renderInbox(main, { view, args, signal }) {
  const dir = view === 'incoming' ? 'in' : 'out', focus = args[0] || null; let tab = 'pending';
  main.innerHTML = pageHead({ title: dir === 'in' ? 'Incoming files' : 'Outgoing transfers', sub: dir === 'in' ? 'Files other LockLeaf users sent you. Nothing is added to your library until you accept.' : 'Transfers you sent and what happened to them.',
    actions: dir === 'out' ? `<a class="btn primary" href="${href('send')}"><i data-lucide="send"></i>Send files</a>` : '' }) +
    `<div class="tabs-row">${segmented('tab', [['pending', 'Pending'], ['history', 'History']], tab)}<button class="btn sm ghost" data-t="refresh"><i data-lucide="refresh-cw"></i>Refresh</button></div><div id="tlist">${skeleton(3)}</div>`;
  icons(main);
  let rows = [];
  async function load() {
    const box = main.querySelector('#tlist');
    try {
      await sb.rpc('refresh_my_transfers');
      let q = sb.from('file_transfers').select(TCOLS).eq(dir === 'in' ? 'recipient_id' : 'sender_id', S.user.id).order('created_at', { ascending: false }).limit(100);
      q = tab === 'pending' ? q.in('status', ['pending', 'accepting']) : q.not('status', 'in', '(pending,accepting)');
      const { data, error } = await q; if (error) throw error; rows = data || [];
      if (focus && !rows.some(r => r.id === focus) && tab === 'pending') { tab = 'history'; main.querySelector(`[data-value="history"]`)?.click(); return; }
      box.innerHTML = rows.length ? rows.map(t => transferCard(t, dir, focus)).join('') : emptyState(dir === 'in' ? 'inbox' : 'send', tab === 'pending' ? (dir === 'in' ? 'No transfers waiting' : 'No pending transfers') : 'No transfer history yet',
        dir === 'in' ? 'When someone sends you files, they will appear here for review.' : 'Files you send will be listed here.', dir === 'out' && tab === 'pending' ? `<a class="btn" href="${href('send')}">Send files</a>` : '');
      icons(box); if (focus) main.querySelector('#t-' + CSS.escape(focus))?.scrollIntoView({ block: 'center' });
      refreshBadges().catch(() => {});
    } catch (e) { box.innerHTML = errorBox(e, ''); icons(box); }
  }
  main.addEventListener('click', async e => {
    const seg = e.target.closest('[data-seg]'); if (seg) { tab = seg.dataset.value; main.querySelectorAll('[data-seg]').forEach(b => b.setAttribute('aria-selected', String(b === seg))); return load(); }
    const od = e.target.closest('[data-open-doc]'); if (od) { e.preventDefault(); const { data } = await sb.from('documents').select('*').eq('id', od.dataset.openDoc).maybeSingle(); if (!data) return toast('That file is no longer in your library.', 'err'); const { openViewer } = await import('../pdf.js'); return openViewer(data); }
    const b = e.target.closest('[data-t]'); if (!b) return; const a = b.dataset.t;
    if (a === 'refresh') return load();
    const t = rows.find(r => r.id === b.closest('[data-tid]')?.dataset.tid); if (!t) return;
    if (a === 'reject') {
      if (!(await confirmDialog('Reject this transfer?', `${plural(t.file_count, 'file')} from ${t.sender_name || t.sender_email} will not be added to your library. The sender will be told.`, 'Reject transfer', { danger: true }))) return;
      const { data, error } = await sb.rpc('reject_file_transfer', { p_transfer_id: t.id }); if (error) return fail(error);
      toast(data.status === 'expired' ? 'This transfer had already expired.' : 'Transfer rejected.'); load();
    }
    if (a === 'cancel') {
      if (!(await confirmDialog('Cancel this transfer?', `${t.recipient_name || t.recipient_email} will no longer be able to accept these files.`, 'Cancel transfer', { danger: true }))) return;
      const { data, error } = await sb.rpc('cancel_file_transfer', { p_transfer_id: t.id }); if (error) return fail(error);
      toast(data.status === 'expired' ? 'This transfer had already expired.' : 'Transfer cancelled.'); load();
    }
    if (a === 'accept') accept(t, b, load);
    if (a === 'folder') { const { data } = await sb.from('folders').select('id').eq('name', 'Received files').is('parent_id', null).is('deleted_at', null).limit(1).maybeSingle(); go('files', data?.id); }
  }, { signal });
  document.addEventListener('ll:transfers', load, { signal });
  load();
}

// One acceptance per transfer at a time from this tab (the server also serialises acceptance with a lease).
const accepting = new Set();
const NOT_PENDING = { accepted: 'You already accepted this transfer.', rejected: 'You rejected this transfer earlier, so it can no longer be accepted.',
  cancelled: 'The sender cancelled this transfer.', expired: 'This transfer has expired and can no longer be accepted.', failed: 'This transfer failed and can no longer be accepted. Ask the sender to send it again.' };
const pause = ms => new Promise(r => setTimeout(r, ms));

async function accept(t, btn, reload) {
  if (accepting.has(t.id)) return;
  const used = await usage().catch(() => S.used), free = Math.max(0, QUOTA - used);
  const ok = await modal({ title: 'Accept transfer?', ok: 'Accept and save files',
    body: `<p class="lead">${plural(t.file_count, 'file')} (${fmtSize(t.total_bytes)}) from ${esc(t.sender_name || t.sender_email)} will be copied into a folder called “Received files”.</p>
      <p class="hint">You have ${fmtSize(free)} free.${t.total_bytes > free ? ' That is not enough space for these files; free up space first.' : ''} Each copy is checked with SHA-256 before it is added.</p>` });
  if (!ok || accepting.has(t.id)) return;
  accepting.add(t.id);
  const card = btn.closest('.transfer'); card?.querySelectorAll('[data-t]').forEach(b => { b.disabled = true; }); btn.classList.add('busy'); card?.classList.add('working');
  const status = card?.querySelector('.transfer-progress'); if (status) { status.hidden = false; status.textContent = 'Copying and verifying files…'; }
  let accepted = false;
  try {
    let out = null, refreshed = false;
    for (let attempt = 1; attempt <= 4; attempt++) {
      const r = await callFunction('transfer-accept', { transfer_id: t.id }, { user: true });
      if (!r.ok && r.problem === 'session' && !refreshed) { refreshed = true; const { error } = await sb.auth.refreshSession(); if (!error) { attempt--; continue; } }
      if (!r.ok && r.problem) throw new Error(problemMessage(r, 'transfer-accept'));
      out = r.data || { status: 'retry', error: 'The transfer service sent an empty answer.' };
      if (out.status === 'retry' && (out.resumable || attempt < 2)) { if (status) status.textContent = out.resumable ? 'Continuing where it left off…' : 'Retrying…'; await pause(700); continue; }
      break;
    }
    if (out.status === 'accepted') {
      accepted = true;
      toast(out.already ? 'This transfer was already accepted. The files are in Received files.' : `Saved ${plural(t.file_count, 'file')} to Received files. Each copy matched its SHA-256 checksum.`);
      document.dispatchEvent(new Event('ll:files')); refreshBadges().catch(() => {});
    }
    else if (out.status === 'quota_exceeded') toast(`Not enough storage: these files need ${fmtSize(out.needed)} and you have ${fmtSize(out.available)} free. Free up space and try again.`, 'err');
    else if (out.status === 'in_progress') toast('This transfer is already being accepted, perhaps in another tab. Refresh in a moment.', 'err');
    else if (out.status === 'expired') toast(NOT_PENDING.expired, 'err');
    else if (out.status === 'not_pending') toast(NOT_PENDING[out.transfer_status] || 'This transfer is no longer available.', 'err');
    else if (out.status === 'forbidden' || out.status === 'not_found') toast('This transfer was not sent to your account, or it no longer exists.', 'err');
    else if (out.status === 'failed') toast(out.error || 'The files could not be copied. The sender has been told.', 'err');
    else toast(out.error || 'The files could not be accepted. Try again.', 'err');
  } catch (e) { fail(e, 'The files could not be accepted. Try again.'); }
  finally { accepting.delete(t.id); }
  // Show the result: an accepted transfer moves to History, focused, with its "Open" links.
  if (accepted) go('incoming', t.id); else reload();
}
