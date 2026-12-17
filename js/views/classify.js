/* ===== Smart Classification: review and approve suggestions (nothing changes without approval) ===== */
import { sb, esc, toast } from '../config.js';
import { extOf } from '../files.js';
import { S, loadFolders, loadCollections, folderOptions, savePrefs, refreshBadges, fetchDocBlob, runBulk } from '../store.js';
import { pageHead, icons, emptyState, errorBox, skeleton, DOC_CATEGORIES, docCategoryLabel, iconFor, catClass, fail, plural, confirmDialog } from '../ui.js';
import { classify, CATEGORY_LABELS } from '../lib/classify.js';
import { canExtract, extractText } from '../lib/extract.js';
import { getJSZip } from '../lib/loaders.js';
import { href } from '../router.js';
import { docAction } from '../actions.js';

export async function render(main, { signal }) {
  await Promise.all([loadFolders(), loadCollections()]);
  main.innerHTML = pageHead({ title: 'Smart Classification', sub: 'LockLeaf suggests a category, tags and a folder for new files. Nothing is moved or changed until you approve it.',
    actions: '<button class="btn" data-k="run"><i data-lucide="wand-sparkles"></i>Classify existing files</button>' }) + `
    <div class="privacy-note"><i data-lucide="shield-check"></i><p><strong>Private by design.</strong> Suggestions are made in your browser from each file's text and name using LockLeaf's built-in rules. File contents are not sent to any outside AI service.</p>
      <label class="switch"><input type="checkbox" id="autoToggle" ${S.prefs.autoClassify !== false ? 'checked' : ''}><span>Suggest for new uploads</span></label></div>
    <div class="tabs-row"><h2 class="section-title" id="sugTitle">Suggestions to review</h2><button class="btn sm ghost" data-k="apply-high" hidden><i data-lucide="check-check"></i>Apply all with high confidence</button></div>
    <div id="sugs">${skeleton(3)}</div><h2 class="section-title">Classified files</h2><div id="summary"></div>`;
  icons(main);
  let rows = [];
  async function load() {
    const box = main.querySelector('#sugs');
    const { data, error } = await sb.from('documents').select('id,name,original_filename,file_extension,category,folder_id,file_size,classification,storage_path').is('deleted_at', null).eq('classification->>status', 'pending').order('created_at', { ascending: false }).limit(50);
    if (error) { box.innerHTML = errorBox(error, ''); return icons(box); }
    rows = data || []; main.querySelector('#sugTitle').textContent = rows.length ? `${plural(rows.length, 'suggestion')} to review` : 'Suggestions to review';
    main.querySelector('[data-k=apply-high]').hidden = !rows.some(r => r.classification.confidence >= 0.7);
    box.innerHTML = rows.length ? rows.map(card).join('') : emptyState('sparkles', 'Nothing to review', 'New uploads get suggestions automatically. You can also classify files you uploaded earlier.');
    icons(box); refreshBadges().catch(() => {});
    const { data: cats } = await sb.from('documents').select('doc_category').is('deleted_at', null).not('doc_category', 'is', null).limit(5000);
    const counts = {}; (cats || []).forEach(r => counts[r.doc_category] = (counts[r.doc_category] || 0) + 1);
    const sb2 = main.querySelector('#summary');
    sb2.innerHTML = Object.keys(counts).length ? `<div class="cat-summary">${DOC_CATEGORIES.filter(([id]) => counts[id]).map(([id, l, ic]) => `<a href="${href('search', '@category=' + id)}" class="cat-pill"><i data-lucide="${ic}"></i>${esc(l)}<span>${counts[id]}</span></a>`).join('')}</div>` : '<p class="muted">No files have a category yet. Approve suggestions or set a category in a file\'s details.</p>';
    icons(sb2);
  }
  function card(d) {
    const s = d.classification, conf = Math.round((s.confidence || 0) * 100);
    const folderSel = `<select data-f="folder"><option value="">Don't move</option>${s.folder?.new ? `<option value="new:${esc(s.folder.new)}" selected>New folder “${esc(s.folder.new)}”</option>` : ''}${folderOptions(null, s.folder?.id || null, 'My Library (top level)').replace('<option value="">My Library (top level)</option>', '<option value="root">My Library (top level)</option>')}</select>`;
    return `<article class="suggestion-card" data-id="${d.id}">
      <header><button class="file-name-btn" data-k="open"><span class="file-ico ${catClass(d)}"><i data-lucide="${iconFor(d)}"></i></span><strong>${esc(d.name)}</strong></button>
        <span class="confidence" title="Confidence"><span class="conf-bar"><span style="--w:${conf}%"></span></span>${conf}%</span></header>
      ${s.sensitive?.length ? `<p class="sensitive"><i data-lucide="lock-keyhole"></i>Contains what looks like ${esc(s.sensitive.join(', '))}. Consider keeping it in the <a href="${href('vault')}">Private Vault</a>.</p>` : ''}
      <div class="sug-grid">
        <label class="field">Category<select data-f="category">${DOC_CATEGORIES.map(([id, l]) => `<option value="${id}" ${s.category === id ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
        <label class="field">Folder${folderSel}</label>
        ${S.collections.filter(c => c.kind === 'manual').length ? `<label class="field">Collection<select data-f="collection"><option value="">None</option>${S.collections.filter(c => c.kind === 'manual').map(c => `<option value="${c.id}" ${s.collection?.id === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></label>` : ''}
        <label class="field span-all">Tags<input data-f="tags" value="${esc((s.tags || []).join(', '))}" placeholder="Comma-separated"></label>
      </div>
      <p class="reasons">${s.reasons?.length ? `Based on ${esc(s.reasons.join(', '))}.` : ''} <span class="muted">Engine ${esc(s.engine || '')}</span></p>
      <footer><button class="btn ghost" data-k="dismiss">Dismiss</button><button class="btn primary" data-k="apply"><i data-lucide="check"></i>Apply</button></footer></article>`;
  }
  async function apply(el) {
    const v = f => el.querySelector(`[data-f=${f}]`)?.value || '';
    const folder = v('folder');
    const { error } = await sb.rpc('apply_classification', { p_document_id: el.dataset.id, p_category: v('category'), p_tag_names: v('tags').split(',').map(t => t.trim()).filter(Boolean),
      p_folder_id: folder && folder !== 'root' && !folder.startsWith('new:') ? folder : null, p_new_folder_name: folder.startsWith('new:') ? folder.slice(4) : null, p_collection_id: v('collection') || null });
    if (error) throw error;
    if (folder === 'root') await sb.from('documents').update({ folder_id: null }).eq('id', el.dataset.id);
  }
  main.querySelector('#autoToggle').addEventListener('change', async e => { try { await savePrefs({ autoClassify: e.target.checked }); toast(e.target.checked ? 'New uploads will get suggestions.' : 'Automatic suggestions turned off. You can still classify files here.'); } catch (err) { fail(err); e.target.checked = !e.target.checked; } }, { signal });
  main.addEventListener('click', async e => {
    const b = e.target.closest('[data-k]'); if (!b) return; const a = b.dataset.k, el = b.closest('[data-id]');
    try {
      if (a === 'open') { const { data } = await sb.from('documents').select('*').eq('id', el.dataset.id).maybeSingle(); return data && docAction('open', data); }
      if (a === 'apply') { b.classList.add('busy'); await apply(el); toast('Classification applied.'); return load(); }
      if (a === 'dismiss') { const d = rows.find(r => r.id === el.dataset.id); const { error } = await sb.from('documents').update({ classification: { ...d.classification, status: 'dismissed' } }).eq('id', d.id); if (error) throw error; el.remove(); return load(); }
      if (a === 'apply-high') { const high = [...main.querySelectorAll('.suggestion-card')].filter(c => (rows.find(r => r.id === c.dataset.id)?.classification.confidence || 0) >= 0.7);
        if (!(await confirmDialog(`Apply ${plural(high.length, 'suggestion')}?`, 'Each file gets the category, tags and folder shown on its card. Review the cards first if you want to change anything.', 'Apply suggestions'))) return;
        await runBulk(high, 'Classification', apply, { concurrency: 2 }); return load(); }
      if (a === 'run') { b.disabled = true; await classifyExisting(); b.disabled = false; return load(); }
    } catch (err) { fail(err); b.classList.remove('busy'); }
  }, { signal });
  load();
}

async function classifyExisting() {
  const { data, error } = await sb.from('documents').select('id,name,original_filename,storage_path,file_size,text_status').is('deleted_at', null).is('doc_category', null).is('classification', null).limit(100);
  if (error) return fail(error);
  if (!data?.length) return toast('Every file already has a category or a suggestion.');
  toast(`Classifying ${plural(data.length, 'file')} on this device…`);
  await runBulk(data, 'Classification', async d => {
    const ext = extOf(d.original_filename || d.name); let text = '';
    if (d.text_status === 'indexed') { const { data: pages } = await sb.from('document_pages').select('content').eq('document_id', d.id).order('page_number').limit(50); text = (pages || []).map(p => p.content).join('\n'); }
    else if (canExtract(ext) && d.file_size <= 15 * 1048576) { try { text = (await extractText(await fetchDocBlob(d), ext, { dedicatedWorker: true, JSZip: ['docx', 'pptx', 'odt', 'odp'].includes(ext) ? await getJSZip() : undefined })).pages.join('\n'); } catch { /* filename only */ } }
    const s = classify({ text, name: d.name, ext, folders: S.folders, collections: S.collections });
    const { error: e } = await sb.from('documents').update({ classification: s.category ? s : { ...s, status: 'unclassified' } }).eq('id', d.id); if (e) throw e;
  }, { concurrency: 2 });
}
