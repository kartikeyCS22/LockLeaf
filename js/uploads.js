/* ===== Upload queue: 3 at a time, progress, cancel, retry, folder structure =====
   3.0 adds: SHA-256 before upload, server-verified registration, optional post-upload integrity
   check, text indexing for search, local classification suggestions, and new-version uploads. */
import { sb, SUPABASE_URL, SUPABASE_ANON_KEY, BUCKET, MAX_FILE, QUOTA, toast, esc, fmtSize } from './config.js';
import { ALLOWED_EXT, extOf, categoryOf, safeName, validateFile, uploadWithProgress, sha256Hex } from './files.js';
import { S, usage, refreshBadges, fetchDocBlob, removeObjects, folderOptions } from './store.js';
import { $, icons, errorMessage } from './ui.js';
import { canExtract, extractText } from './lib/extract.js';
import { classify } from './lib/classify.js';
import { getJSZip } from './lib/loaders.js';

const Q = []; let running = 0, changed = false;
const STATUS = { queued: 'Waiting', hashing: 'Checking', uploading: 'Uploading', saving: 'Saving', done: 'Uploaded', error: 'Failed', cancelled: 'Cancelled' };
const ACTIVE = ['queued', 'hashing', 'uploading', 'saving'];
const dbErr = e => new Error(/quota/i.test(e.message) ? 'Storage quota exceeded.' : /not allowed|file type/i.test(e.message) ? 'This file type is not allowed.' : /too large/i.test(e.message) ? 'The file is larger than the 25 MB limit.' : 'The file record could not be saved, so the upload was rolled back.');
export const onUploadsSettled = new Set();   // callbacks when the queue becomes idle after changes

export async function enqueue(files, folder = null, { silent = false } = {}) {
  if (!running) await usage().catch(() => {});
  const promises = [];
  for (const f of files) {
    let resolve, reject; const p = new Promise((a, b) => { resolve = a; reject = b; }); p.catch(() => {});
    Q.push({ id: crypto.randomUUID(), file: f, folder, status: 'queued', pct: 0, err: '', resolve, reject, silent }); promises.push(p);
  }
  drawQueue(); pump(); return promises;
}
function pump() {
  while (running < 3) { const it = Q.find(i => i.status === 'queued'); if (!it) break; running++; runItem(it).finally(() => { running--; pump(); }); }
  if (!running && changed) { changed = false; onUploadsSettled.forEach(f => f()); }
}
async function runItem(it) {
  const { file } = it; let path = null, preserve = false; it.status = 'hashing'; it.err = ''; it.pct = 0; it.cancelled = false; drawQueue();
  try {
    const stop = () => { if (it.cancelled) throw Object.assign(new Error('cancelled'), { cancelled: true }); };
    const bad = await validateFile(file, MAX_FILE); stop(); if (bad) throw new Error(bad);
    const hash = S.v3 ? await sha256Hex(file) : null; stop();
    const { data: { session }, error: se } = await sb.auth.getSession(); stop(); if (se) throw se; if (!session) throw new Error('Your session has expired. Sign in again.');
    if (S.used + file.size > QUOTA) throw new Error(`Storage quota exceeded (${fmtSize(Math.max(0, QUOTA - S.used))} left).`);
    const target = file.webkitRelativePath ? await ensurePath(file.webkitRelativePath.split('/').slice(0, -1), it.folder) : it.folder; stop();
    const ext = extOf(file.name), id = crypto.randomUUID(); path = `${S.user.id}/${target || 'root'}/${id}.${ext}`;
    it.status = 'uploading'; drawQueue();
    const up = uploadWithProgress({ base: SUPABASE_URL, key: SUPABASE_ANON_KEY, token: session.access_token, bucket: BUCKET, path, file,
      onProgress: p => { it.pct = p; const el = $(`[data-q="${it.id}"] progress`); if (el) el.value = p; updateIndicator(); } });
    it.abort = up.abort; await up; it.abort = null; stop();
    it.status = 'saving'; drawQueue();
    const clean = safeName(file.name), dot = clean.lastIndexOf('.'), stem = dot > 0 ? clean.slice(0, dot) : clean, tail = dot > 0 ? clean.slice(dot) : '';
    let dq = sb.from('documents').select('name').ilike('name', stem.replace(/[%_\\]/g, '\\$&') + '%'); dq = target ? dq.eq('folder_id', target) : dq.is('folder_id', null);
    const { data: ex, error: le } = await dq; if (le) throw le; let n = clean, i = 1; while (ex?.some(x => x.name === n)) n = `${stem} (${++i})${tail}`;
    stop();
    const row = { id, user_id: S.user.id, folder_id: target, name: n, original_filename: clean, storage_path: path, file_type: file.type || 'application/octet-stream', file_extension: ext, category: categoryOf(file.name), file_size: file.size };
    if (hash) row.content_hash = hash;
    const ins = await sb.from('documents').insert(row);
    if (ins.error) {
      // A lost response can make a committed insert look like a failure: verify before deleting the object.
      const verify = await sb.from('documents').select('id').eq('id', id).maybeSingle();
      if (verify.error) { preserve = true; throw new Error('The save result could not be verified. The upload was kept for safety; refresh before retrying.'); }
      if (!verify.data) throw dbErr(ins.error);
    }
    path = null; S.used += file.size; it.status = 'done'; it.pct = 1; changed = true;
    it.doc = { ...row }; it.resolve(it.doc);
    if (!$('#uploadList') && !it.silent) toast(`Uploaded “${n}”.`);
    if (S.v3) postQueue.push({ doc: it.doc, file }), runPost();
  } catch (e) {
    if (path && !preserve) { try { const { error } = await sb.storage.from(BUCKET).remove([path]); if (error) console.warn('Upload cleanup failed:', error.message); } catch (ce) { console.warn('Upload cleanup failed:', ce); } }
    it.status = e.cancelled ? 'cancelled' : 'error'; it.err = e.cancelled ? '' : errorMessage(e, e.message); it.pct = 0; it.reject(e);
    if (!e.cancelled && !$('#uploadList') && !it.silent) toast(`${file.name}: ${it.err}`, 'err');
  }
  drawQueue();
}
const mkCache = new Map();
export const clearFolderCache = () => mkCache.clear();
async function ensurePath(parts, parent) {
  for (const name of parts) {
    const k = parent + '|' + name; let p = mkCache.get(k);
    if (!p) {
      p = (async () => { let f = S.folders.find(x => x.parent_id === parent && x.name === name);
        if (!f) { const { data, error } = await sb.from('folders').insert({ user_id: S.user.id, name: name.slice(0, 120), parent_id: parent }).select().single(); if (error) throw error; S.folders.push(data); f = data; }
        return f.id; })();
      mkCache.set(k, p); p.catch(() => mkCache.delete(k));
    }
    parent = await p;
  }
  return parent;
}

/* ---------- after upload: verify, index, classify (one at a time, in the background) ---------- */
const postQueue = []; let postBusy = false; let newSuggestions = 0;
async function runPost() {
  if (postBusy) return; postBusy = true;
  while (postQueue.length) { const job = postQueue.shift(); await postProcess(job.doc, job.file).catch(e => console.warn('Post-processing:', e)); }
  postBusy = false;
  if (newSuggestions) { const n = newSuggestions; newSuggestions = 0; refreshBadges().catch(() => {}); toast(`${n} classification suggestion${n === 1 ? '' : 's'} ready to review in Smart Classification.`); }
}
export async function postProcess(doc, file, { classifyIt = S.prefs.autoClassify !== false } = {}) {
  const ext = extOf(doc.original_filename || doc.name);
  if (S.prefs.verifyUploads !== false && doc.content_hash) {
    try {
      const stored = await fetchDocBlob(doc); const h = await sha256Hex(stored);
      const status = h === doc.content_hash ? 'verified' : 'mismatch';
      await sb.from('documents').update({ integrity_status: status, integrity_checked_at: new Date().toISOString() }).eq('id', doc.id);
      if (status === 'mismatch') toast(`“${doc.name}” did not match its checksum after upload. Delete it and upload again.`, 'err');
    } catch (e) { console.warn('Upload verification skipped:', e.message); }
  }
  let text = '';
  if (S.prefs.indexText !== false) {
    if (canExtract(ext)) {
      try {
        const res = await extractText(file, ext, { dedicatedWorker: true, JSZip: ['docx', 'pptx', 'odt', 'odp'].includes(ext) ? await getJSZip() : undefined });
        text = res.pages.join('\n');
        const { error } = await sb.rpc('save_document_text', { p_document_id: doc.id, p_pages: res.pages, p_page_count: res.pageCount, p_method: res.method }); if (error) throw error;
      } catch (e) { console.warn('Text indexing failed:', e.message); await sb.from('documents').update({ text_status: 'failed' }).eq('id', doc.id); }
    } else await sb.from('documents').update({ text_status: 'unsupported' }).eq('id', doc.id);
  }
  if (classifyIt) {
    const s = classify({ text, name: doc.name, ext, folders: S.folders, collections: S.collections });
    if (s.category) { const { error } = await sb.from('documents').update({ classification: s }).eq('id', doc.id); if (!error) newSuggestions++; }
  }
}

/* ---------- new version of an existing file ---------- */
export async function uploadNewVersion(doc, file, note = '') {
  const want = extOf(doc.original_filename || doc.name);
  if (extOf(file.name) !== want) throw new Error(`A new version must be the same file type (.${want}).`);
  const bad = await validateFile(file, MAX_FILE); if (bad) throw new Error(bad);
  const hash = await sha256Hex(file);
  if (hash === doc.content_hash) throw new Error('This file is identical to the current version.');
  const { data: { session } } = await sb.auth.getSession(); if (!session) throw new Error('Your session has expired. Sign in again.');
  const path = `${S.user.id}/${doc.folder_id || 'root'}/${crypto.randomUUID()}.${want}`;
  await uploadWithProgress({ base: SUPABASE_URL, key: SUPABASE_ANON_KEY, token: session.access_token, bucket: BUCKET, path, file, onProgress: () => {} });
  const { data, error } = await sb.rpc('add_document_version', { p_document_id: doc.id, p_new_path: path, p_content_hash: hash, p_file_type: file.type || doc.file_type, p_original_filename: safeName(file.name), p_note: note || null });
  if (error) { await sb.storage.from(BUCKET).remove([path]); throw error; }
  if (data?.pruned_paths?.length) await removeObjects(data.pruned_paths);
  postQueue.push({ doc: { ...doc, storage_path: path, content_hash: hash, original_filename: safeName(file.name) }, file }); runPost();
  return data;
}

/* ---------- header indicator + upload panel ---------- */
function updateIndicator() {
  const b = $('#uploadIndicator'); if (!b) return;
  const active = Q.filter(i => ACTIVE.includes(i.status)), failed = Q.filter(i => i.status === 'error').length, done = Q.filter(i => i.status === 'done').length;
  const total = Q.reduce((n, i) => n + i.file.size, 0) || 1, progress = Q.reduce((n, i) => n + i.file.size * (i.status === 'done' ? 1 : i.pct || 0), 0) / total;
  b.hidden = Q.length === 0;
  $('#uploadIndicatorTitle').textContent = active.length ? `${active.length} uploading` : failed ? 'Upload issues' : 'Uploads complete';
  $('#uploadIndicatorMeta').textContent = `${done} done${failed ? `, ${failed} failed` : ''}`;
  $('#uploadIndicatorProgress').value = progress;
  b.classList.toggle('has-error', !!failed && !active.length);
  b.setAttribute('aria-label', `${active.length} active uploads, ${Math.round(progress * 100)} percent overall. Open upload queue.`);
  const o = $('#uploadOverall'); if (o) o.value = progress;
}
function drawQueue() {
  const ul = $('#uploadList');
  if (ul) ul.innerHTML = Q.length ? Q.map(it => {
    const act = ['queued', 'hashing', 'uploading'].includes(it.status), bad = ['error', 'cancelled'].includes(it.status), lbl = act ? 'Cancel upload' : 'Remove from list';
    return `<li data-q="${it.id}" class="q-${it.status}"><div class="q-row"><span class="q-name">${esc(it.file.webkitRelativePath || it.file.name)}<small>${fmtSize(it.file.size)}</small></span>
      <span class="q-status">${STATUS[it.status]}${it.status === 'uploading' ? ` ${Math.round(it.pct * 100)}%` : ''}${it.err ? `<small>${esc(it.err)}</small>` : ''}</span>
      <span class="q-actions">${bad ? '<button type="button" class="btn sm" data-q-act="retry">Retry</button>' : ''}${it.status === 'saving' ? '' : it.status === 'done' ? '' : `<button type="button" class="icon-btn" data-q-act="${act ? 'cancel' : 'remove'}" title="${lbl}" aria-label="${lbl}"><i data-lucide="x"></i></button>`}</span></div>
      <progress max="1" value="${it.status === 'done' ? 1 : it.pct}"></progress></li>`; }).join('') : '<li class="q-empty">No files yet. Drop files above or choose them.</li>';
  if (ul) icons(ul);
  const cb = $('#uploadCancelAll'); if (cb) cb.hidden = !Q.some(i => ['queued', 'hashing', 'uploading'].includes(i.status));
  const sum = $('#uploadSummary'); if (sum) sum.textContent = Q.length ? `${Q.length} file${Q.length === 1 ? '' : 's'}, ${fmtSize(Q.reduce((n, i) => n + i.file.size, 0))}` : '';
  updateIndicator();
}
export function openUploadPanel(folder = null) {
  if ($('#uploadDialog')) { $('#uploadDialog').showModal?.(); return; }
  const d = document.createElement('dialog'); d.id = 'uploadDialog'; d.className = 'modal wide';
  d.innerHTML = `<div class="modal-head"><h2>Upload files</h2><button type="button" class="icon-btn" data-close aria-label="Close"><i data-lucide="x"></i></button></div>
    <div class="modal-body">
      <label class="field">Upload to<select id="uploadTarget">${folderOptions(null, folder)}</select></label>
      <label class="dropzone" id="dropzone"><i data-lucide="upload-cloud"></i><strong>Drop files here or choose them</strong><span>Documents, images, audio, video, archives and code, up to ${fmtSize(MAX_FILE)} each</span>
        <input type="file" id="pickFiles" multiple hidden accept="${ALLOWED_EXT.map(x => '.' + x).join(',')}"></label>
      <div class="upload-choices"><button type="button" class="btn" id="chooseFiles"><i data-lucide="file-plus"></i>Choose files</button><button type="button" class="btn" id="chooseFolder"><i data-lucide="folder-plus"></i>Choose a folder</button><button type="button" class="btn" id="writeNote"><i data-lucide="notebook-pen"></i>Write a note</button></div>
      <input type="file" id="pickFolder" webkitdirectory hidden>
      <p class="hint">You can close this window; uploads continue in the background.${S.v3 ? ' Each file gets a SHA-256 checksum so later downloads can be verified.' : ''}</p>
      <div class="queue-head"><span id="uploadSummary"></span><progress id="uploadOverall" max="1" value="0"></progress></div>
      <ul id="uploadList" class="upload-list"></ul>
    </div>
    <div class="modal-foot"><button type="button" class="btn ghost" data-q-act="clear">Clear finished</button><button type="button" class="btn danger" id="uploadCancelAll" data-q-act="cancelall" hidden>Cancel all</button><button type="button" class="btn primary" data-close>Done</button></div>`;
  document.body.append(d); icons(d); d.showModal(); drawQueue();
  const go = fs => enqueue([...fs].filter(f => f.name !== '.DS_Store'), $('#uploadTarget').value || null);
  $('#pickFiles').onchange = e => { go(e.target.files); e.target.value = ''; };
  $('#pickFolder').onchange = e => { go(e.target.files); e.target.value = ''; };
  $('#chooseFiles').onclick = () => $('#pickFiles').click(); $('#chooseFolder').onclick = () => $('#pickFolder').click();
  $('#writeNote').onclick = () => { d.close(); d.remove(); noteDialog($('#uploadTarget')?.value || folder); };
  const dz = $('#dropzone');
  ['dragover', 'dragenter'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.add('over'); }));
  ['dragleave', 'drop'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.remove('over'); }));
  dz.addEventListener('drop', e => go(e.dataTransfer.files));
  d.addEventListener('click', e => {
    if (e.target === d || e.target.closest('[data-close]')) { d.close(); d.remove(); return; }
    const b = e.target.closest('[data-q-act]'); if (!b) return; const a = b.dataset.qAct, it = Q.find(x => x.id === b.closest('[data-q]')?.dataset.q);
    if (a === 'clear') { for (let i = Q.length - 1; i >= 0; i--) if (['done', 'cancelled'].includes(Q[i].status)) Q.splice(i, 1); return drawQueue(); }
    if (a === 'cancelall') { import('./ui.js').then(({ confirmDialog }) => confirmDialog('Cancel all uploads?', 'Active uploads stop and queued files are cancelled. Finished uploads are kept.', 'Cancel uploads', { danger: true })).then(ok => { if (!ok) return; Q.forEach(x => { if (['uploading', 'hashing'].includes(x.status)) { x.cancelled = true; x.abort?.(); } else if (x.status === 'queued') { x.status = 'cancelled'; x.reject(Object.assign(new Error('cancelled'), { cancelled: true })); } }); drawQueue(); }); return; }
    if (!it) return;
    if (a === 'remove') { Q.splice(Q.indexOf(it), 1); return drawQueue(); }
    if (a === 'cancel') { if (['uploading', 'hashing'].includes(it.status)) { it.cancelled = true; it.abort?.(); } else { it.status = 'cancelled'; drawQueue(); } }
    if (a === 'retry') { it.status = 'queued'; drawQueue(); pump(); }
  });
  d.addEventListener('cancel', e => { e.preventDefault(); d.close(); d.remove(); });
}
async function noteDialog(folder) {
  const { modal } = await import('./ui.js');
  await modal({ title: 'Write a note', ok: 'Save note', wide: true,
    body: `<label class="field">Title<input name="t" maxlength="120" required autofocus></label><label class="field">Note<textarea name="b" rows="10" required></textarea></label>`,
    onOk: async d => { const t = d.querySelector('[name=t]').value.trim(), body = d.querySelector('[name=b]').value; if (!t || !body.trim()) throw new Error('Add a title and some text.');
      await enqueue([new File([body], /\.[A-Za-z0-9]+$/.test(t) ? t : t + '.md', { type: 'text/markdown' })], folder || null); } });
}
export const queueActive = () => Q.some(i => ACTIVE.includes(i.status));
