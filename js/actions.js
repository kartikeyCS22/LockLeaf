/* ===== Document actions shared by every file list: row menu, bulk bar, details panel ===== */
import { sb, BUCKET, TRASH_DAYS, MAX_FILE, toast, esc, fmtSize } from './config.js';
import { extOf } from './files.js';
import { S, ck, folderOptions, folderName, tagById, downloadDocument, verifyIntegrity, purgeDocuments, copyDocument, runBulk, fetchDocBlob, loadTags, refreshBadges, loadFolders } from './store.js';
import { modal, confirmDialog, promptDialog, drawer, closeDrawer, menu, icons, fail, tagChip, iconFor, catClass, extLabel, relTime, fmtDateTime, DOC_CATEGORIES, docCategoryLabel, copyText, saveBlob, statusBadge, plural } from './ui.js';
import { openViewer } from './pdf.js';
import { go } from './router.js';
import { uploadNewVersion, postProcess } from './uploads.js';
import { getJSZip, getTesseract } from './lib/loaders.js';
import { canExtract, extractText, ocrPdf } from './lib/extract.js';

const TAG_COLORS = ['#16866A', '#3E6A8A', '#D99A42', '#D96C60', '#7E6BB5', '#2E8B84', '#A7834A', '#5B6770'];

export function menuItems(doc, { trash = false, inCollection = false } = {}) {
  if (trash) return [{ act: 'restore', label: 'Restore', icon: 'undo-2' }, { act: 'purge', label: 'Delete forever', icon: 'trash', danger: true }];
  const v3 = S.v3;
  return [
    { act: 'open', label: 'Open', icon: 'eye' }, { act: 'details', label: 'Details', icon: 'info' }, { act: 'download', label: 'Download', icon: 'download' }, '-',
    { act: 'rename', label: 'Rename', icon: 'pencil' }, { act: 'move', label: 'Move', icon: 'folder-input' }, ...(v3 ? [{ act: 'copy', label: 'Make a copy', icon: 'copy' }] : []),
    ...(v3 ? ['-', { act: 'tags', label: 'Tags', icon: 'tag' }, { act: 'collections', label: 'Add to collection', icon: 'layers' }, ...(inCollection ? [{ act: 'uncollect', label: 'Remove from this collection', icon: 'minus-circle' }] : [])] : []),
    ...(v3 ? ['-', { act: 'send', label: 'Send to a LockLeaf user', icon: 'send', disabled: doc.file_size > 26214400, note: doc.file_size > 26214400 ? 'Over 25 MB' : '' }, { act: 'share', label: 'Create share link', icon: 'link' },
      { act: 'version', label: 'Upload new version', icon: 'file-up' }, { act: 'versions', label: 'Version history', icon: 'history' }, { act: 'verify', label: 'Verify integrity', icon: 'shield-check' }] : []),
    '-', { act: 'delete', label: 'Move to recycle bin', icon: 'trash-2', danger: true }];
}
export function openMenu(anchor, doc, ctx, opts) { menu(anchor, menuItems(doc, opts), act => docAction(act, doc, ctx)); }

export async function docAction(act, doc, ctx = {}) {
  const reload = ctx.reload || (() => {});
  try {
    switch (act) {
      case 'open': return openViewer(doc);
      case 'download': return await downloadDocument(doc);
      case 'details': return openDetails(doc, ctx);
      case 'fav': { const on = doc.favorites?.length; ck(on ? await sb.from('favorites').delete().eq('document_id', doc.id) : await sb.from('favorites').insert({ user_id: S.user.id, document_id: doc.id })); toast(on ? 'Removed from favourites.' : 'Added to favourites.'); return reload(); }
      case 'rename': { const n = await promptDialog('Rename file', 'Name', doc.name, { ok: 'Rename', max: 200 }); if (!n || n === doc.name) return; ck(await sb.from('documents').update({ name: n, updated_at: new Date().toISOString() }).eq('id', doc.id)); toast('File renamed.'); return reload(); }
      case 'move': { const f = await chooseFolder('Move file', 'Move', doc.folder_id); if (f === null) return; ck(await sb.from('documents').update({ folder_id: f || null, updated_at: new Date().toISOString() }).eq('id', doc.id)); toast(`Moved to ${folderName(f)}.`); return reload(); }
      case 'copy': { const f = await chooseFolder('Make a copy', 'Copy', doc.folder_id); if (f === null) return; await copyDocument(doc, f || null); toast(`Copied to ${folderName(f)}.`); return reload(); }
      case 'tags': return editTags([doc], 'set', reload);
      case 'collections': return addToCollection([doc], reload);
      case 'uncollect': ck(await sb.from('collection_items').delete().eq('collection_id', ctx.collectionId).eq('document_id', doc.id)); toast('Removed from collection.'); return reload();
      case 'send': return go('send', doc.id);
      case 'share': return createShareLink(doc);
      case 'version': return pickNewVersion(doc, reload);
      case 'versions': return go('versions', doc.id);
      case 'verify': { const r = await verifyIntegrity(doc); toast(r.status === 'verified' ? `“${doc.name}” matches its SHA-256 checksum.` : r.status === 'recorded' ? `Checksum recorded for “${doc.name}”.` : `“${doc.name}” does not match its checksum. The stored copy may be damaged.`, r.status === 'mismatch' ? 'err' : 'ok'); return reload(); }
      case 'index': return indexText(doc, reload);
      case 'ocr': return runOcr(doc, reload);
      case 'delete': if (!(await confirmDialog('Move to recycle bin?', `“${doc.name}” will be kept in the recycle bin for ${TRASH_DAYS} days.`, 'Move to recycle bin', { danger: true }))) return;
        ck(await sb.from('documents').update({ deleted_at: new Date().toISOString() }).eq('id', doc.id)); closeDrawer(); toast('Moved to the recycle bin.'); return reload();
      case 'restore': ck(await sb.from('documents').update({ deleted_at: null }).eq('id', doc.id)); toast('File restored.'); return reload();
      case 'purge': if (!(await confirmDialog('Delete forever?', `“${doc.name}” and its stored versions will be deleted permanently. This cannot be undone.`, 'Delete forever', { danger: true }))) return;
        await purgeDocuments([doc]); toast('Deleted permanently.'); return reload();
    }
  } catch (e) { fail(e); }
}

export async function bulkAction(act, docs, ctx = {}) {
  const reload = ctx.reload || (() => {}); if (!docs.length) return;
  const label = plural(docs.length, 'file');
  try {
    switch (act) {
      case 'download': return downloadZip(docs);
      case 'move': { const f = await chooseFolder(`Move ${label}`, 'Move'); if (f === null) return; const { error } = await sb.from('documents').update({ folder_id: f || null, updated_at: new Date().toISOString() }).in('id', docs.map(d => d.id)); if (error) throw error; toast(`Moved ${label} to ${folderName(f)}.`); return reload(); }
      case 'copy': { const f = await chooseFolder(`Copy ${label}`, 'Copy'); if (f === null) return; await runBulk(docs, 'Copy', d => copyDocument(d, f || null)); return reload(); }
      case 'tag': return editTags(docs, 'add', reload);
      case 'untag': return editTags(docs, 'remove', reload);
      case 'collect': return addToCollection(docs, reload);
      case 'uncollect': ck(await sb.from('collection_items').delete().eq('collection_id', ctx.collectionId).in('document_id', docs.map(d => d.id))); toast(`Removed ${label} from the collection.`); return reload();
      case 'send': { const big = docs.filter(d => d.file_size > 26214400); if (big.length) toast(`${plural(big.length, 'file')} over 25 MB can't be sent and ${big.length === 1 ? 'was' : 'were'} left out.`, 'err'); const ok = docs.filter(d => d.file_size <= 26214400).slice(0, 20); if (ok.length) go('send', ok.map(d => d.id).join(',')); return; }
      case 'delete': if (!(await confirmDialog(`Move ${label} to the recycle bin?`, `They will be kept for ${TRASH_DAYS} days before being deleted permanently.`, 'Move to recycle bin', { danger: true }))) return;
        ck(await sb.from('documents').update({ deleted_at: new Date().toISOString() }).in('id', docs.map(d => d.id))); toast(`Moved ${label} to the recycle bin.`); return reload();
      case 'restore': ck(await sb.from('documents').update({ deleted_at: null }).in('id', docs.map(d => d.id))); toast(`Restored ${label}.`); return reload();
      case 'purge': if (!(await confirmDialog(`Delete ${label} forever?`, 'The files and their stored versions will be deleted permanently. This cannot be undone.', 'Delete forever', { danger: true }))) return;
        await purgeDocuments(docs); toast(`Deleted ${label} permanently.`); return reload();
    }
  } catch (e) { fail(e); }
}

/* ---------- helpers ---------- */
const chooseFolder = (title, ok, current = null) => modal({ title, ok, body: `<label class="field">Folder<select name="f">${folderOptions(null, current)}</select></label>`, onOk: d => d.querySelector('[name=f]').value || '' });

async function downloadZip(docs) {
  const total = docs.reduce((a, d) => a + d.file_size, 0);
  if (total > 250 * 1048576) throw new Error(`That is ${fmtSize(total)}. Download up to 250 MB at a time.`);
  if (docs.length === 1) return downloadDocument(docs[0]);
  const JSZip = await getJSZip(); const zip = new JSZip(); const names = new Set(); let mismatched = 0, failed = 0;
  toast(`Preparing ${plural(docs.length, 'file')} (${fmtSize(total)})…`);
  for (const d of docs) {
    try {
      const blob = await fetchDocBlob(d);
      if (d.content_hash) { const { sha256Hex } = await import('./files.js'); if (await sha256Hex(blob) !== d.content_hash) mismatched++; }
      let n = d.name, i = 1; const dot = n.lastIndexOf('.'); while (names.has(n.toLowerCase())) n = dot > 0 ? `${d.name.slice(0, dot)} (${++i})${d.name.slice(dot)}` : `${d.name} (${++i})`;
      names.add(n.toLowerCase()); zip.file(n, blob);
    } catch { failed++; }
  }
  if (failed === docs.length) throw new Error('None of the files could be downloaded.');
  saveBlob(await zip.generateAsync({ type: 'blob' }), `LockLeaf ${new Date().toISOString().slice(0, 10)}.zip`);
  toast(failed || mismatched ? `ZIP saved. ${failed ? failed + ' failed to download. ' : ''}${mismatched ? mismatched + ' did not match their checksum.' : ''}` : `ZIP saved with ${plural(docs.length - failed, 'file')}. Checksums verified.`, failed || mismatched ? 'err' : 'ok');
}

export async function editTags(docs, mode, reload) {
  await loadTags();
  const current = new Set(docs.length === 1 ? (docs[0].document_tags || []).map(t => t.tag_id) : []);
  const title = mode === 'set' ? 'Tags' : mode === 'add' ? `Add tags to ${plural(docs.length, 'file')}` : `Remove tags from ${plural(docs.length, 'file')}`;
  const list = S.tags.length ? `<div class="check-grid">${S.tags.map(t => `<label class="check-chip"><input type="checkbox" value="${t.id}" ${current.has(t.id) ? 'checked' : ''}>${tagChip(t)}</label>`).join('')}</div>` : '<p class="hint">No tags yet. Create your first one below.</p>';
  const res = await modal({ title, ok: mode === 'remove' ? 'Remove tags' : 'Save tags', body: `${list}${mode !== 'remove' ? `<div class="inline-form"><label class="field grow">New tag<input name="newtag" maxlength="40" placeholder="For example Tax 2025"></label><label class="field">Colour<select name="color">${TAG_COLORS.map((c, i) => `<option value="${c}" ${i === 0 ? 'selected' : ''}>${['Leaf', 'Transit blue', 'Amber', 'Coral', 'Violet', 'Teal', 'Bronze', 'Slate'][i]}</option>`).join('')}</select></label></div>` : ''}`,
    onOk: async d => {
      const chosen = new Set([...d.querySelectorAll('.check-grid input:checked')].map(i => i.value));
      const newName = d.querySelector('[name=newtag]')?.value.trim();
      if (newName) {
        const existing = S.tags.find(t => t.name.toLowerCase() === newName.toLowerCase());
        if (existing) chosen.add(existing.id); else { const { data, error } = await sb.from('tags').insert({ user_id: S.user.id, name: newName, color: d.querySelector('[name=color]').value }).select().single(); if (error) throw error; chosen.add(data.id); }
      }
      return chosen;
    } });
  if (!res) return;
  const ids = docs.map(d => d.id);
  if (mode === 'remove') { if (res.size) ck(await sb.from('document_tags').delete().in('document_id', ids).in('tag_id', [...res])); toast('Tags removed.'); }
  else {
    const rows = ids.flatMap(id => [...res].map(tag_id => ({ document_id: id, tag_id, user_id: S.user.id })));
    if (rows.length) ck(await sb.from('document_tags').upsert(rows, { onConflict: 'document_id,tag_id', ignoreDuplicates: true }));
    if (mode === 'set') { const drop = [...current].filter(t => !res.has(t)); if (drop.length) ck(await sb.from('document_tags').delete().eq('document_id', ids[0]).in('tag_id', drop)); }
    toast('Tags saved.');
  }
  await loadTags(); reload();
}

export async function addToCollection(docs, reload) {
  const { data: cols, error } = await sb.from('collections').select('id,name,color,kind').order('name'); if (error) throw error;
  const manual = (cols || []);
  const res = await modal({ title: `Add ${plural(docs.length, 'file')} to a collection`, ok: 'Add',
    body: `${manual.length ? `<div class="radio-list">${manual.map((c, i) => `<label class="radio-row"><input type="radio" name="c" value="${c.id}" ${i === 0 ? 'checked' : ''}><span class="dot" style="--dot:${esc(c.color)}"></span>${esc(c.name)}${c.kind === 'smart' ? '<small>Smart: also includes files matching its rules</small>' : ''}</label>`).join('')}</div>` : ''}
      <label class="field">${manual.length ? 'Or create a new collection' : 'New collection name'}<input name="newc" maxlength="80" ${manual.length ? '' : 'required'} placeholder="For example Visa application"></label>`,
    onOk: async d => { const n = d.querySelector('[name=newc]').value.trim(); if (n) { const { data, error: e } = await sb.from('collections').insert({ user_id: S.user.id, name: n }).select().single(); if (e) throw e; return data.id; } return d.querySelector('[name=c]:checked')?.value || false; } });
  if (!res) return;
  ck(await sb.from('collection_items').upsert(docs.map(d => ({ collection_id: res, document_id: d.id, user_id: S.user.id })), { onConflict: 'collection_id,document_id', ignoreDuplicates: true }));
  toast(`Added ${plural(docs.length, 'file')} to the collection.`); reload();
}

export async function createShareLink(doc) {
  const res = await modal({ title: 'Create share link', ok: 'Create link',
    body: `<p class="lead">Anyone with the link can open “${esc(doc.name)}” until it expires. Add a password for extra protection.</p>
      <div class="form-grid"><label class="field">Expires after<select name="exp"><option value="1">1 hour</option><option value="24">1 day</option><option value="72" selected>3 days</option><option value="168">7 days</option><option value="720">30 days</option></select></label>
      <label class="field">Download limit<input name="max" type="number" min="1" max="10000" placeholder="No limit"></label></div>
      <div class="field"><label for="slpw">Password (optional)</label><div class="pw-field"><input id="slpw" name="pw" type="password" minlength="6" maxlength="128" autocomplete="new-password" placeholder="At least 6 characters" spellcheck="false"><button type="button" class="pw-toggle" data-toggle-pw="slpw" aria-label="Show password" aria-pressed="false"><i data-lucide="eye"></i></button></div></div>
      <label class="check"><input type="checkbox" name="dl" checked> Allow downloading (otherwise view only)</label>
      <label class="field">Label (only you see this)<input name="label" maxlength="80" placeholder="For example Sent to the CA"></label>`,
    onOk: async d => {
      const pw = d.querySelector('[name=pw]').value, max = d.querySelector('[name=max]').value;
      const { data, error } = await sb.rpc('create_share_link', { p_document_id: doc.id, p_expires_in_hours: +d.querySelector('[name=exp]').value, p_password: pw || null, p_allow_download: d.querySelector('[name=dl]').checked, p_max_downloads: max ? +max : null, p_label: d.querySelector('[name=label]').value || null });
      if (error) throw error; return { ...data, hasPassword: !!pw };
    } });
  if (!res) return;
  const url = new URL('share.html', location.href); url.hash = 't=' + res.token;
  await modal({ title: 'Share link created', cancel: 'Close', hideOk: true,
    body: `<p class="lead">Copy the link now. For your security it is only shown once; you can revoke it any time from Shared files.</p>
      <div class="copy-field"><input readonly value="${esc(url.href)}" id="shareUrl" aria-label="Share link"><button type="button" class="btn primary" id="copyShare"><i data-lucide="copy"></i>Copy</button>${navigator.share ? '<button type="button" class="btn" id="nativeShare"><i data-lucide="share-2"></i>Share</button>' : ''}</div>
      <p class="hint">Expires ${esc(fmtDateTime(res.expires_at))}.${res.hasPassword ? ' Send the password separately, not in the same message.' : ''} Anyone with the link can open it in any browser, without a LockLeaf account.</p>`,
    onOpen: d => { d.querySelector('#copyShare').onclick = () => copyText(url.href, 'Link copied.'); d.querySelector('#nativeShare')?.addEventListener('click', () => navigator.share({ title: doc.name, url: url.href }).catch(() => {})); d.querySelector('#shareUrl').select(); } });
}

function pickNewVersion(doc, reload) {
  const inp = document.createElement('input'); inp.type = 'file'; inp.accept = '.' + extOf(doc.original_filename || doc.name);
  inp.onchange = async () => {
    const f = inp.files[0]; if (!f) return;
    const note = await modal({ title: 'Upload new version', ok: 'Upload version', body: `<p class="lead">“${esc(f.name)}” (${fmtSize(f.size)}) will become the current version of “${esc(doc.name)}”. The current file is kept in the version history.</p><label class="field">What changed? (optional)<input name="n" maxlength="200" placeholder="For example Signed copy"></label>`, onOk: d => d.querySelector('[name=n]').value.trim() || ' ' });
    if (!note) return;
    try { toast('Uploading new version…'); const r = await uploadNewVersion(doc, f, note.trim()); toast(`Version ${r.current_version} saved. Version ${r.archived_version} is in the history.`); reload(); }
    catch (e) { fail(e); }
  };
  inp.click();
}

async function indexText(doc, reload) {
  const ext = extOf(doc.original_filename || doc.name);
  if (!canExtract(ext)) { await sb.from('documents').update({ text_status: 'unsupported' }).eq('id', doc.id); return toast('Text search is not available for this file type.', 'err'); }
  toast(`Indexing “${doc.name}”…`);
  const blob = await fetchDocBlob(doc);
  const res = await extractText(blob, ext, { JSZip: ['docx', 'pptx', 'odt', 'odp'].includes(ext) ? await getJSZip() : undefined });
  const { data, error } = await sb.rpc('save_document_text', { p_document_id: doc.id, p_pages: res.pages, p_page_count: res.pageCount, p_method: res.method }); if (error) throw error;
  toast(data.status === 'indexed' ? `Indexed ${plural(data.pages_indexed, 'page')} for search.` : ext === 'pdf' ? 'No text found. This looks like a scanned PDF: use Run OCR in the details panel.' : 'No text found in this file.');
  reload();
}
async function runOcr(doc, reload) {
  if (!(await confirmDialog('Run OCR on this PDF?', 'Text recognition runs on this device and can take a minute for long documents (first 30 pages). The page images are not sent anywhere.', 'Run OCR'))) return;
  toast('Loading the OCR engine…');
  const Tesseract = await getTesseract(); const buf = await (await fetchDocBlob(doc)).arrayBuffer();
  const res = await ocrPdf(buf, { Tesseract, onProgress: (i, n) => { if (i === 1 || i === n || i % 5 === 0) toast(`OCR page ${i} of ${n}…`); } });
  const { data, error } = await sb.rpc('save_document_text', { p_document_id: doc.id, p_pages: res.pages, p_page_count: res.pageCount, p_method: 'ocr' }); if (error) throw error;
  toast(data.pages_indexed ? `OCR indexed ${plural(data.pages_indexed, 'page')}.${res.truncated ? ' Only the first 30 pages were processed.' : ''}` : 'OCR did not find readable text.'); reload();
}

/* ---------- details panel ---------- */
export async function openDetails(doc, ctx = {}) {
  const reload = async () => { ctx.reload?.(); const { data } = await sb.from('documents').select('*, favorites(id), document_tags(tag_id)').eq('id', doc.id).maybeSingle(); if (data) openDetails(data, ctx); else closeDrawer(); };
  const v3 = S.v3;
  let versions = 0, shares = 0, collections = [];
  if (v3) {
    const [vr, sr, cr] = await Promise.all([sb.from('document_versions').select('id', { count: 'exact', head: true }).eq('document_id', doc.id),
      sb.from('share_links').select('id', { count: 'exact', head: true }).eq('document_id', doc.id).is('revoked_at', null).gt('expires_at', new Date().toISOString()),
      sb.from('collection_items').select('collection_id, collections(id,name,color)').eq('document_id', doc.id)]);
    versions = vr.count || 0; shares = sr.count || 0; collections = (cr.data || []).map(r => r.collections).filter(Boolean);
  }
  const tags = (doc.document_tags || []).map(t => tagById(t.tag_id)).filter(Boolean);
  const integ = !doc.content_hash ? ['none', 'No checksum yet'] : doc.integrity_status === 'mismatch' ? ['mismatch', 'Mismatch'] : doc.integrity_status === 'verified' ? ['verified', 'Verified'] : ['pending', 'Not checked yet'];
  const textState = { indexed: `Indexed${doc.page_count ? `, ${plural(doc.page_count, 'page')}` : ''}`, empty: 'No text found', unsupported: 'Not supported for this type', failed: 'Indexing failed' }[doc.text_status] || 'Not indexed yet';
  const sug = doc.classification?.status === 'pending' ? doc.classification : null;
  drawer({ title: 'File details', body: `
    <div class="detail-hero"><span class="file-ico lg ${catClass(doc)}"><i data-lucide="${iconFor(doc)}"></i></span><div><h3>${esc(doc.name)}</h3><p>${esc(extLabel(doc))}, ${fmtSize(doc.file_size)}</p></div></div>
    <div class="detail-actions"><button class="btn primary" data-d="open"><i data-lucide="eye"></i>Open</button><button class="btn" data-d="download"><i data-lucide="download"></i>Download</button>${v3 ? `<button class="btn" data-d="send" ${doc.file_size > 26214400 ? 'disabled title="Over the 25 MB transfer limit"' : ''}><i data-lucide="send"></i>Send</button>` : ''}<button class="icon-btn" data-d="more" data-menu aria-label="More actions"><i data-lucide="ellipsis"></i></button></div>
    <dl class="meta-list"><dt>Folder</dt><dd>${esc(folderName(doc.folder_id))}</dd><dt>Uploaded</dt><dd>${esc(fmtDateTime(doc.created_at))}</dd>
      ${doc.content_updated_at && doc.content_updated_at !== doc.created_at ? `<dt>Content updated</dt><dd>${esc(fmtDateTime(doc.content_updated_at))}</dd>` : ''}<dt>Last opened</dt><dd>${doc.last_accessed_at ? esc(relTime(doc.last_accessed_at)) : 'Never'}</dd>
      ${doc.original_filename && doc.original_filename !== doc.name ? `<dt>Original name</dt><dd>${esc(doc.original_filename)}</dd>` : ''}</dl>
    ${v3 ? `
    ${sug ? `<section class="detail-sec suggestion"><h4>Suggestion</h4><p>Looks like <strong>${esc(docCategoryLabel(sug.category))}</strong> (${Math.round(sug.confidence * 100)}% confidence)${sug.sensitive?.length ? `. Contains ${esc(sug.sensitive.join(', '))}: consider the Private Vault` : ''}.</p><button class="btn sm" data-d="review">Review suggestion</button></section>` : ''}
    <section class="detail-sec"><h4>Category</h4><select data-d-field="doc_category" aria-label="Category"><option value="">Not set</option>${DOC_CATEGORIES.map(([id, l]) => `<option value="${id}" ${doc.doc_category === id ? 'selected' : ''}>${l}</option>`).join('')}</select></section>
    <section class="detail-sec"><h4>Description</h4><textarea data-d-field="description" rows="3" maxlength="2000" placeholder="Add a short description to make this file easier to find">${esc(doc.description || '')}</textarea><button class="btn sm" data-d="save-desc" hidden>Save description</button></section>
    <section class="detail-sec"><h4>Tags</h4><div class="chips">${tags.map(t => tagChip(t)).join('') || '<span class="muted">No tags</span>'}</div><button class="btn sm ghost" data-d="tags"><i data-lucide="tag"></i>Edit tags</button></section>
    <section class="detail-sec"><h4>Collections</h4><div class="chips">${collections.map(c => `<span class="chip" style="--chip:${esc(c.color)}"><i></i>${esc(c.name)}</span>`).join('') || '<span class="muted">Not in a collection</span>'}</div><button class="btn sm ghost" data-d="collections"><i data-lucide="layers"></i>Add to collection</button></section>
    <section class="detail-sec"><h4>Integrity</h4><p>${statusBadge(integ[0], integ[1])}${doc.integrity_checked_at ? ` <span class="muted">checked ${esc(relTime(doc.integrity_checked_at))}</span>` : ''}</p>
      ${doc.content_hash ? `<div class="hash-row"><code title="SHA-256">${esc(doc.content_hash)}</code><button class="icon-btn" data-d="copy-hash" aria-label="Copy checksum"><i data-lucide="copy"></i></button></div>` : ''}<button class="btn sm ghost" data-d="verify"><i data-lucide="shield-check"></i>${doc.content_hash ? 'Verify now' : 'Record checksum'}</button></section>
    <section class="detail-sec"><h4>Search inside</h4><p class="muted">${esc(textState)}</p>${canExtract(extOf(doc.original_filename || doc.name)) ? `<button class="btn sm ghost" data-d="index"><i data-lucide="scan-text"></i>${doc.text_status === 'indexed' ? 'Re-index' : 'Index text'}</button>` : ''}${doc.text_status === 'empty' && extOf(doc.name) === 'pdf' ? `<button class="btn sm ghost" data-d="ocr"><i data-lucide="scan-line"></i>Run OCR</button>` : ''}</section>
    <section class="detail-sec"><h4>History and sharing</h4><p class="muted">${plural(versions, 'earlier version')}, ${plural(shares, 'active share link')}</p><div class="btn-row"><button class="btn sm ghost" data-d="versions"><i data-lucide="history"></i>Versions</button><button class="btn sm ghost" data-d="version"><i data-lucide="file-up"></i>New version</button><button class="btn sm ghost" data-d="share"><i data-lucide="link"></i>Share link</button></div></section>` : '<p class="hint">Run the LockLeaf 3.0 database upgrade to add tags, versions and integrity checks.</p>'}`,
    onOpen: panel => {
      panel.addEventListener('click', e => {
        const b = e.target.closest('[data-d]'); if (!b) return; const a = b.dataset.d;
        if (a === 'more') return openMenu(b, doc, { ...ctx, reload });
        if (a === 'copy-hash') return copyText(doc.content_hash, 'Checksum copied.');
        if (a === 'review') { closeDrawer(); return go('classify'); }
        if (a === 'save-desc') { const val = panel.querySelector('[data-d-field=description]').value.trim(); return sb.from('documents').update({ description: val || null }).eq('id', doc.id).then(({ error }) => error ? fail(error) : (toast('Description saved.'), b.hidden = true, ctx.reload?.())); }
        if (['open', 'download', 'send', 'versions'].includes(a)) closeDrawer();
        docAction(a, doc, { ...ctx, reload });
      });
      panel.querySelector('[data-d-field=description]')?.addEventListener('input', () => { panel.querySelector('[data-d=save-desc]').hidden = false; });
      panel.querySelector('[data-d-field=doc_category]')?.addEventListener('change', async e => { const { error } = await sb.from('documents').update({ doc_category: e.target.value || null }).eq('id', doc.id); error ? fail(error) : (toast('Category saved.'), ctx.reload?.()); });
    } });
}
