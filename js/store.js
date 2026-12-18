/* ===== Shared state and data operations ===== */
import { sb, BUCKET, TTL, toast, progressToast } from './config.js';
import { sha256Hex, extOf } from './files.js';
import { saveBlob, confirmDialog, plural } from './ui.js';

export const S = {
  user: null, name: '', prefs: {}, v3: true, used: 0,
  folders: [], tags: [], collections: [],
  badges: { incoming: 0, review: 0, unread: 0 },
};
export const docCols = () => S.v3 ? '*, favorites(id), document_tags(tag_id)' : '*, favorites(id)';
export const ck = r => { if (r.error) throw r.error; return r; };
export const uid = () => S.user.id;

/* ---------- bootstrap data ---------- */
export async function detectV3() {
  const { error } = await sb.from('lockleaf_config').select('key').limit(1);
  S.v3 = !error; return S.v3;
}
export async function loadFolders() { const { data, error } = await sb.from('folders').select('*').is('deleted_at', null); if (error) throw error; S.folders = data || []; return S.folders; }
export async function loadTags() { if (!S.v3) return (S.tags = []); const { data, error } = await sb.from('tags').select('id,name,color,created_at').order('name'); if (error) throw error; S.tags = data || []; return S.tags; }
export async function loadCollections() { if (!S.v3) return (S.collections = []); const { data, error } = await sb.from('collections').select('id,name,color,icon,kind').order('name'); if (error) throw error; S.collections = data || []; return S.collections; }
export async function usage() { const { data, error } = await sb.rpc('storage_used'); if (error) throw error; S.used = Number(data) || 0; return S.used; }
export async function loadProfile() {
  const cols = S.v3 ? 'full_name, preferences' : 'full_name';
  const { data } = await sb.from('profiles').select(cols).eq('id', S.user.id).maybeSingle();
  S.prefs = { verifyUploads: true, verifyDownloads: true, indexText: true, autoClassify: true, ...(data?.preferences || {}) };
  if (data?.full_name) S.name = data.full_name;
}
export async function savePrefs(patch) {
  const next = { ...S.prefs, ...patch };
  const { error } = await sb.from('profiles').update({ preferences: next, updated_at: new Date().toISOString() }).eq('id', S.user.id);
  if (error) throw error; S.prefs = next;
}
export const tagById = id => S.tags.find(t => t.id === id);
export const folderName = id => id ? (S.folders.find(f => f.id === id)?.name || 'Folder') : 'My Library';
export function folderPath(id) { const out = []; let c = S.folders.find(f => f.id === id); while (c) { out.unshift(c); c = S.folders.find(f => f.id === c.parent_id); } return out; }
export function folderOptions(exclude = null, selected = null, rootLabel = 'My Library (top level)') {
  const out = [], walk = (pid, depth) => S.folders.filter(f => f.parent_id === pid).sort((a, b) => a.name.localeCompare(b.name)).forEach(f => {
    if (f.id === exclude) return; out.push(`<option value="${f.id}" ${f.id === selected ? 'selected' : ''}>${'\u2003'.repeat(depth)}${f.name.replace(/[<>&"]/g, '')}</option>`); walk(f.id, depth + 1); });
  walk(null, 0); return `<option value="">${rootLabel}</option>` + out.join('');
}
export const descendants = id => { const o = [id]; for (let i = 0; i < o.length; i++) S.folders.filter(x => x.parent_id === o[i]).forEach(x => o.push(x.id)); return o; };

/* ---------- files ---------- */
export async function signedUrl(path, download) {
  const { data, error } = await sb.storage.from(BUCKET).createSignedUrl(path, TTL, download ? { download } : undefined);
  if (error) throw error; return data.signedUrl;
}
export async function fetchDocBlob(doc, { onProgress } = {}) {
  const res = await fetch(await signedUrl(doc.storage_path));
  if (!res.ok) throw new Error(`Download failed (${res.status}).`);
  const total = Number(res.headers.get('content-length')) || doc.file_size || 0;
  if (!onProgress || !res.body?.getReader) return res.blob();
  const reader = res.body.getReader(), parts = []; let got = 0;
  for (;;) { const { done, value } = await reader.read(); if (done) break; parts.push(value); got += value.byteLength; onProgress(total ? got / total : null, got); }
  return new Blob(parts, { type: res.headers.get('content-type') || doc.file_type || 'application/octet-stream' });
}
export async function markAccess(doc, action) {
  const now = new Date().toISOString();
  sb.from('documents').update({ last_accessed_at: now }).eq('id', doc.id).then(({ error }) => error && console.warn(error.message));
  if (action === 'preview') sb.from('recent_activity').upsert({ user_id: S.user.id, document_id: doc.id, last_accessed_at: now }, { onConflict: 'user_id,document_id' }).then(() => {});
  sb.rpc('record_file_access', { p_document_id: doc.id, p_action: action }).then(({ error }) => error && console.warn('Activity not recorded:', error.message));
}
async function setIntegrity(doc, status, hash) {
  if (!S.v3) return;
  const patch = { integrity_status: status, integrity_checked_at: new Date().toISOString() };
  if (hash && !doc.content_hash) patch.content_hash = hash;
  const { error } = await sb.from('documents').update(patch).eq('id', doc.id); if (error) console.warn(error.message);
  Object.assign(doc, patch);
}
// Downloads with SHA-256 verification against the checksum recorded at upload.
export async function downloadDocument(doc, { verify = S.prefs.verifyDownloads !== false } = {}) {
  if (!verify || !S.v3) {
    const a = document.createElement('a'); a.href = await signedUrl(doc.storage_path, doc.name); document.body.append(a); a.click(); a.remove();
    markAccess(doc, 'download'); return 'unverified';
  }
  const big = doc.file_size > 1048576, pt = big ? progressToast(`Downloading “${doc.name}”…`) : null;
  let blob;
  try { blob = await fetchDocBlob(doc, { onProgress: pt ? f => pt.update(f) : undefined }); }
  catch (e) { pt?.fail('Download failed. Try again.'); throw e; }
  pt?.update(null, 'Checking SHA-256…');
  const hash = await sha256Hex(blob);
  let result = 'recorded';
  if (doc.content_hash && hash !== doc.content_hash) {
    await setIntegrity(doc, 'mismatch'); pt?.fail(`“${doc.name}” does not match its checksum.`);
    const proceed = await confirmDialog('Integrity check failed', `The stored copy of “${doc.name}” does not match the SHA-256 checksum recorded when it was uploaded, so it may be damaged.`, 'Download anyway', { danger: true });
    if (!proceed) return 'mismatch'; result = 'mismatch';
  } else { await setIntegrity(doc, 'verified', hash); result = doc.content_hash === hash ? 'verified' : 'recorded'; }
  saveBlob(blob, doc.name); markAccess(doc, 'download');
  if (pt) pt.done(result === 'verified' ? `Downloaded “${doc.name}”. SHA-256 verified.` : `Downloaded “${doc.name}”.`);
  else if (result === 'verified') toast(`Downloaded “${doc.name}”. SHA-256 verified.`);
  return result;
}
export async function verifyIntegrity(doc) {
  const blob = await fetchDocBlob(doc); const hash = await sha256Hex(blob);
  if (!doc.content_hash) { await setIntegrity(doc, 'verified', hash); return { status: 'recorded', hash }; }
  const ok = hash === doc.content_hash; await setIntegrity(doc, ok ? 'verified' : 'mismatch'); return { status: ok ? 'verified' : 'mismatch', hash };
}

/* ---------- permanent deletion with storage cleanup ---------- */
// Database rows go first (the database is the source of truth); object paths come back and are removed
// through the Storage API. Anything that fails stays in storage_cleanup_queue and is retried later.
export async function purgeDocuments(docs) {
  if (!docs?.length) return 0;
  if (!S.v3) { // 2.x database: original order
    ck(await sb.storage.from(BUCKET).remove(docs.map(d => d.storage_path))); ck(await sb.from('documents').delete().in('id', docs.map(d => d.id))); return docs.length;
  }
  let n = 0;
  for (let i = 0; i < docs.length; i += 500) {
    const ids = docs.slice(i, i + 500).map(d => d.id);
    const { data: paths, error } = await sb.rpc('purge_documents', { p_ids: ids }); if (error) throw error;
    n += ids.length; await removeObjects(paths || []);
  }
  return n;
}
export async function removeObjects(paths) {
  if (!paths?.length || !S.v3) return;
  for (let i = 0; i < paths.length; i += 100) {
    const chunk = paths.slice(i, i + 100);
    const { error } = await sb.storage.from(BUCKET).remove(chunk);
    if (!error) await sb.rpc('ack_storage_cleanup', { p_paths: chunk });
    else console.warn('Storage cleanup deferred:', error.message);
  }
}
export async function processCleanupQueue() {
  if (!S.v3) return;
  const { data, error } = await sb.rpc('claim_storage_cleanup', { p_limit: 100 });
  if (!error && data?.length) await removeObjects(data);
}

/* ---------- copy ---------- */
export async function copyDocument(doc, folderId) {
  const id = crypto.randomUUID(), ext = extOf(doc.storage_path) || extOf(doc.name), path = `${S.user.id}/${folderId || 'root'}/${id}.${ext}`;
  const cp = await sb.storage.from(BUCKET).copy(doc.storage_path, path); if (cp.error) throw cp.error;
  const { error } = await sb.rpc('register_document_copy', { p_source_id: doc.id, p_new_id: id, p_new_path: path, p_folder_id: folderId || null });
  if (error) { await sb.storage.from(BUCKET).remove([path]); throw error; }
  return id;
}

/* ---------- badges ---------- */
export async function refreshBadges() {
  if (!S.v3) return S.badges;
  const [inc, rev, unr] = await Promise.all([
    sb.from('file_transfers').select('id', { count: 'exact', head: true }).eq('recipient_id', S.user.id).eq('status', 'pending'),
    sb.from('documents').select('id', { count: 'exact', head: true }).is('deleted_at', null).eq('classification->>status', 'pending'),
    sb.from('notifications').select('id', { count: 'exact', head: true }).is('read_at', null)]);
  S.badges = { incoming: inc.count || 0, review: rev.count || 0, unread: unr.count || 0 };
  document.dispatchEvent(new CustomEvent('ll:badges', { detail: S.badges }));
  return S.badges;
}

/* ---------- bulk runner with partial-failure reporting ---------- */
export async function runBulk(items, label, fn, { concurrency = 3, onProgress } = {}) {
  const failed = []; let done = 0, i = 0;
  const worker = async () => { while (i < items.length) { const it = items[i++]; try { await fn(it); } catch (e) { failed.push({ item: it, error: e }); } done++; onProgress?.(done, items.length); } };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  const ok = items.length - failed.length;
  if (!failed.length) toast(`${label}: ${plural(ok, 'file')} done.`);
  else toast(`${label}: ${ok} done, ${failed.length} failed. ${failed[0].error?.message ? 'First error: ' + failed[0].error.message : ''}`, 'err');
  return { ok, failed };
}
