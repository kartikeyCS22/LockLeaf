/* ===== Version history ===== */
import { sb, esc, fmtSize, toast } from '../config.js';
import { sha256Hex } from '../files.js';
import { S, signedUrl, removeObjects } from '../store.js';
import { pageHead, icons, emptyState, errorBox, skeleton, confirmDialog, fail, fmtDateTime, relTime, iconFor, catClass, saveBlob, statusBadge, plural } from '../ui.js';
import { pickDocuments } from '../picker.js';
import { docAction } from '../actions.js';
import { go, href } from '../router.js';

export async function render(main, { args, signal }) {
  if (args[0]) return history(main, args[0], signal);
  main.innerHTML = pageHead({ title: 'Version history', sub: 'Files with earlier versions. Upload a new version from any file’s menu; the previous content is kept here.', actions: '<button class="btn" data-v="pick"><i data-lucide="file-search"></i>Open a file’s history</button>' }) + `<div id="vlist">${skeleton(4)}</div>`;
  icons(main);
  const box = main.querySelector('#vlist');
  const { data, error } = await sb.from('document_versions').select('document_id, file_size, created_at, documents(id,name,original_filename,deleted_at,file_size)').order('created_at', { ascending: false }).limit(1000);
  if (error) { box.innerHTML = errorBox(error, ''); return icons(box); }
  const byDoc = new Map(); for (const v of data || []) { if (!v.documents || v.documents.deleted_at) continue; const e = byDoc.get(v.document_id) || { doc: v.documents, n: 0, bytes: 0, last: v.created_at }; e.n++; e.bytes += v.file_size || 0; byDoc.set(v.document_id, e); }
  box.innerHTML = byDoc.size ? `<ul class="row-list panel">${[...byDoc.values()].map(e => `<li><a class="row-main" href="${href('versions', e.doc.id)}"><span class="file-ico ${catClass(e.doc)}"><i data-lucide="${iconFor(e.doc)}"></i></span><span><strong>${esc(e.doc.name)}</strong><small>${plural(e.n + 1, 'version')}, last change ${esc(relTime(e.last))}, earlier versions use ${fmtSize(e.bytes)}</small></span></a><i data-lucide="chevron-right"></i></li>`).join('')}</ul>`
    : emptyState('history', 'No version history yet', 'Choose “Upload new version” on a file to replace its content while keeping the old one.');
  icons(box);
  main.addEventListener('click', async e => { if (e.target.closest('[data-v=pick]')) { const p = await pickDocuments({ title: 'Choose a file', multiple: false, okLabel: 'Show history' }); if (p) go('versions', p[0].id); } }, { signal });
}

async function history(main, id, signal) {
  const [{ data: doc, error }, vr] = await Promise.all([sb.from('documents').select('*, favorites(id), document_tags(tag_id)').eq('id', id).maybeSingle(), sb.from('document_versions').select('*').eq('document_id', id).order('version_number', { ascending: false })]);
  if (error || vr.error) throw error || vr.error;
  if (!doc) { main.innerHTML = emptyState('file-x', 'File not found', 'It may have been deleted permanently.', `<a class="btn" href="${href('versions')}">Back to version history</a>`); return icons(main); }
  const versions = vr.data || [], current = (versions[0]?.version_number || 0) + 1;
  main.innerHTML = pageHead({ title: doc.name, back: href('versions'), sub: `${plural(current, 'version')}. Restoring a version keeps the current content as a new entry, so nothing is lost.`,
    actions: `<button class="btn" data-v="open"><i data-lucide="eye"></i>Open current</button>${doc.deleted_at ? '' : '<button class="btn primary" data-v="upload"><i data-lucide="file-up"></i>Upload new version</button>'}` }) +
    `<ol class="timeline">
      <li class="current"><span class="tl-dot"></span><div class="tl-body"><strong>Version ${current} ${statusBadge('current', 'Current')}</strong><small>${esc(fmtDateTime(doc.content_updated_at || doc.created_at))}, ${fmtSize(doc.file_size)}</small>${doc.content_hash ? `<code title="SHA-256">${esc(doc.content_hash.slice(0, 16))}…</code>` : ''}</div></li>
      ${versions.map(v => `<li data-vid="${v.id}"><span class="tl-dot"></span><div class="tl-body"><strong>Version ${v.version_number}</strong><small>Uploaded ${esc(fmtDateTime(v.uploaded_at || v.created_at))}, ${fmtSize(v.file_size || 0)}${v.note ? `, ${esc(v.note)}` : ''}</small>${v.content_hash ? `<code title="SHA-256">${esc(v.content_hash.slice(0, 16))}…</code>` : ''}</div>
        <div class="tl-acts"><button class="btn sm ghost" data-v="dl"><i data-lucide="download"></i>Download</button>${doc.deleted_at ? '' : '<button class="btn sm" data-v="restore"><i data-lucide="undo-2"></i>Restore</button>'}<button class="icon-btn" data-v="del" aria-label="Delete version ${v.version_number}"><i data-lucide="trash-2"></i></button></div></li>`).join('')}
    </ol>${versions.length ? '' : '<p class="muted">There are no earlier versions yet.</p>'}`;
  icons(main);
  main.addEventListener('click', async e => {
    const b = e.target.closest('[data-v]'); if (!b) return; const v = versions.find(x => x.id === b.closest('[data-vid]')?.dataset.vid);
    try {
      if (b.dataset.v === 'open') return docAction('open', doc);
      if (b.dataset.v === 'upload') return docAction('version', doc, { reload: () => go('versions', id) });
      if (b.dataset.v === 'dl') {
        const res = await fetch(await signedUrl(v.storage_path)); if (!res.ok) throw new Error('This version could not be downloaded.'); const blob = await res.blob();
        if (v.content_hash && await sha256Hex(blob) !== v.content_hash) { if (!(await confirmDialog('Integrity check failed', 'This version does not match its recorded SHA-256 checksum and may be damaged.', 'Download anyway', { danger: true }))) return; }
        const dot = doc.name.lastIndexOf('.'); saveBlob(blob, dot > 0 ? `${doc.name.slice(0, dot)} (version ${v.version_number})${doc.name.slice(dot)}` : `${doc.name} (version ${v.version_number})`); return;
      }
      if (b.dataset.v === 'restore') { if (!(await confirmDialog(`Restore version ${v.version_number}?`, `It becomes the current content of “${doc.name}”. The current content is kept as a new version.`, 'Restore version'))) return;
        const { error: er } = await sb.rpc('restore_document_version', { p_version_id: v.id }); if (er) throw er; toast(`Version ${v.version_number} restored.`); return go('versions', id); }
      if (b.dataset.v === 'del') { if (!(await confirmDialog(`Delete version ${v.version_number}?`, 'This earlier version will be deleted permanently and its space freed.', 'Delete version', { danger: true }))) return;
        const { data, error: er } = await sb.rpc('delete_document_version', { p_version_id: v.id }); if (er) throw er; await removeObjects([data.path]); toast('Version deleted.'); return go('versions', id); }
    } catch (err) { fail(err); }
  }, { signal });
}
