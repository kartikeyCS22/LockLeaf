/* ===== Collections: manual and rule-based ("smart") ===== */
import { sb, esc, fmtSize } from '../config.js';
import { S, ck, docCols, loadTags, loadCollections, tagById } from '../store.js';
import { pageHead, icons, emptyState, errorBox, skeleton, modal, confirmDialog, fail, toast, FILE_KINDS, kindLabel, DOC_CATEGORIES, docCategoryLabel, tagChip, plural, debounce } from '../ui.js';
import { createFileList } from '../filelist.js';
import { pickDocuments } from '../picker.js';
import { go, href } from '../router.js';

const COLORS = [['#16866A', 'Leaf'], ['#3E6A8A', 'Transit blue'], ['#D99A42', 'Amber'], ['#D96C60', 'Coral'], ['#7E6BB5', 'Violet'], ['#2E8B84', 'Teal'], ['#A7834A', 'Bronze'], ['#5B6770', 'Slate']];

export function describeRules(r = {}) {
  const parts = [];
  if (r.categories?.length) parts.push(r.categories.map(kindLabel).join(' or '));
  if (r.doc_categories?.length) parts.push('category ' + r.doc_categories.map(docCategoryLabel).join(' or '));
  if (r.extensions?.length) parts.push(r.extensions.map(e => '.' + e).join(', '));
  if (r.tags?.length) parts.push('tagged ' + r.tags.map(id => tagById(id)?.name || 'deleted tag').join(' or '));
  if (r.uploaded_within_days) parts.push(`uploaded in the last ${r.uploaded_within_days} days`);
  if (r.uploaded_after) parts.push(`uploaded after ${r.uploaded_after}`);
  if (r.uploaded_before) parts.push(`uploaded before ${r.uploaded_before}`);
  if (r.min_size) parts.push(`at least ${fmtSize(r.min_size)}`);
  if (r.max_size) parts.push(`at most ${fmtSize(r.max_size)}`);
  if (r.name_contains) parts.push(`name contains “${r.name_contains}”`);
  return parts.length ? `Files that match ${r.match === 'any' ? 'any' : 'all'} of: ${parts.join('; ')}` : 'No rules';
}

async function editor(existing = null) {
  await loadTags(); const r = existing?.rules || {}; const kind = existing?.kind || 'manual';
  const checks = (name, opts, sel = []) => `<div class="check-grid">${opts.map(([v, l]) => `<label class="check-pill"><input type="checkbox" name="${name}" value="${v}" ${sel.includes(v) ? 'checked' : ''}><span>${esc(l)}</span></label>`).join('')}</div>`;
  return modal({ title: existing ? 'Edit collection' : 'New collection', ok: existing ? 'Save changes' : 'Create collection', wide: true,
    body: `<div class="form-grid"><label class="field">Name<input name="name" maxlength="80" required value="${esc(existing?.name || '')}" autofocus></label>
      <label class="field">Colour<select name="color">${COLORS.map(([c, l]) => `<option value="${c}" ${(existing?.color || COLORS[0][0]) === c ? 'selected' : ''}>${l}</option>`).join('')}</select></label></div>
      <label class="field">Description (optional)<input name="description" maxlength="500" value="${esc(existing?.description || '')}"></label>
      <fieldset class="field"><legend>Type</legend><label class="radio-row"><input type="radio" name="kind" value="manual" ${kind === 'manual' ? 'checked' : ''}> <span><strong>Manual</strong><small>You add files yourself.</small></span></label>
        <label class="radio-row"><input type="radio" name="kind" value="smart" ${kind === 'smart' ? 'checked' : ''}> <span><strong>Smart</strong><small>Files are included automatically when they match rules. You can still add files by hand.</small></span></label></fieldset>
      <div class="rules" id="rules" ${kind === 'smart' ? '' : 'hidden'}>
        <label class="field inline">Include files that match <select name="match"><option value="all" ${r.match !== 'any' ? 'selected' : ''}>all rules</option><option value="any" ${r.match === 'any' ? 'selected' : ''}>any rule</option></select></label>
        <div class="field"><span>File types</span>${checks('categories', FILE_KINDS.map(k => [k, kindLabel(k)]), r.categories)}</div>
        <div class="field"><span>Document categories</span>${checks('doc_categories', DOC_CATEGORIES.map(([id, l]) => [id, l]), r.doc_categories)}</div>
        ${S.tags.length ? `<div class="field"><span>Tags (any of)</span>${checks('tags', S.tags.map(t => [t.id, t.name]), r.tags)}</div>` : ''}
        <div class="form-grid"><label class="field">Extensions<input name="extensions" placeholder="pdf, docx" value="${esc((r.extensions || []).join(', '))}"></label><label class="field">Name contains<input name="name_contains" maxlength="80" value="${esc(r.name_contains || '')}"></label></div>
        <div class="form-grid three"><label class="field">Uploaded in the last (days)<input name="uploaded_within_days" type="number" min="1" max="36500" value="${r.uploaded_within_days || ''}"></label><label class="field">Uploaded after<input name="uploaded_after" type="date" value="${r.uploaded_after || ''}"></label><label class="field">Uploaded before<input name="uploaded_before" type="date" value="${r.uploaded_before || ''}"></label></div>
        <div class="form-grid"><label class="field">Minimum size (MB)<input name="min_size" type="number" min="0" step="0.1" value="${r.min_size ? r.min_size / 1048576 : ''}"></label><label class="field">Maximum size (MB)<input name="max_size" type="number" min="0" step="0.1" value="${r.max_size ? r.max_size / 1048576 : ''}"></label></div>
      </div>`,
    onOpen: d => d.addEventListener('change', e => { if (e.target.name === 'kind') d.querySelector('#rules').hidden = e.target.value !== 'smart'; }),
    onOk: async d => {
      const v = n => d.querySelector(`[name=${n}]`)?.value.trim(); const all = n => [...d.querySelectorAll(`[name=${n}]:checked`)].map(i => i.value);
      const kindV = d.querySelector('[name=kind]:checked').value; const rules = {};
      if (kindV === 'smart') {
        rules.match = v('match');
        for (const k of ['categories', 'doc_categories', 'tags']) if (all(k).length) rules[k] = all(k);
        const exts = (v('extensions') || '').split(/[\s,]+/).map(x => x.replace(/^\./, '').toLowerCase()).filter(Boolean); if (exts.length) rules.extensions = exts;
        if (v('name_contains')) rules.name_contains = v('name_contains');
        if (v('uploaded_within_days')) rules.uploaded_within_days = +v('uploaded_within_days');
        if (v('uploaded_after')) rules.uploaded_after = v('uploaded_after'); if (v('uploaded_before')) rules.uploaded_before = v('uploaded_before');
        if (v('min_size')) rules.min_size = Math.round(+v('min_size') * 1048576); if (v('max_size')) rules.max_size = Math.round(+v('max_size') * 1048576);
        if (Object.keys(rules).length < 2) throw new Error('Add at least one rule for a smart collection.');
      }
      const row = { name: v('name'), description: v('description') || null, color: v('color'), kind: kindV, rules };
      const res = existing ? await sb.from('collections').update(row).eq('id', existing.id).select().single() : await sb.from('collections').insert({ ...row, user_id: S.user.id }).select().single();
      if (res.error) throw /duplicate/.test(res.error.message) ? new Error('You already have a collection with that name.') : res.error;
      return res.data;
    } });
}

export async function render(main, { args, signal }) {
  if (args[0]) return renderOne(main, args[0], signal);
  await loadTags();
  main.innerHTML = pageHead({ title: 'Collections', sub: 'Group related files without moving them. Smart collections fill themselves using rules.', actions: '<button class="btn primary" data-c="new"><i data-lucide="plus"></i>New collection</button>' }) + `<div id="clist">${skeleton(4)}</div>`;
  icons(main);
  const box = main.querySelector('#clist'); let rows = [];
  async function load() {
    const { data, error } = await sb.rpc('collection_summaries'); if (error) { box.innerHTML = errorBox(error, ''); return icons(box); }
    rows = data || [];
    box.innerHTML = rows.length ? `<ul class="collection-list">${rows.map(c => `<li data-cid="${c.id}"><a href="${href('collections', c.id)}" class="coll-main"><span class="coll-swatch" style="--c:${esc(c.color)}"><i data-lucide="${c.kind === 'smart' ? 'sparkles' : 'layers'}"></i></span>
      <span class="coll-text"><strong>${esc(c.name)}</strong><small>${c.kind === 'smart' ? esc(describeRules(c.rules)) : esc(c.description || 'Manual collection')}</small></span>
      <span class="coll-count">${plural(Number(c.item_count), 'file')}<small>${fmtSize(Number(c.total_bytes))}</small></span></a>
      <span class="row-acts"><button class="icon-btn" data-c="edit" aria-label="Edit ${esc(c.name)}"><i data-lucide="pencil"></i></button><button class="icon-btn" data-c="delete" aria-label="Delete ${esc(c.name)}"><i data-lucide="trash-2"></i></button></span></li>`).join('')}</ul>`
      : emptyState('layers', 'No collections yet', 'Create a collection for a trip, a project or a set of documents you need together.', '<button class="btn primary" data-c="new">New collection</button>');
    icons(box);
  }
  main.addEventListener('click', async e => {
    const b = e.target.closest('[data-c]'); if (!b) return; const c = rows.find(r => r.id === b.closest('[data-cid]')?.dataset.cid);
    if (b.dataset.c === 'new') { const created = await editor(); if (created) { toast('Collection created.'); loadCollections(); go('collections', created.id); } }
    if (b.dataset.c === 'edit') { if (await editor(c)) { toast('Collection saved.'); loadCollections(); load(); } }
    if (b.dataset.c === 'delete') { if (!(await confirmDialog('Delete collection?', `“${c.name}” will be deleted. The files in it are not affected.`, 'Delete collection', { danger: true }))) return; const { error } = await sb.from('collections').delete().eq('id', c.id); if (error) return fail(error); toast('Collection deleted.'); loadCollections(); load(); }
  }, { signal });
  load();
}

async function renderOne(main, id, signal) {
  await loadTags();
  const { data: c, error } = await sb.from('collections').select('*').eq('id', id).maybeSingle();
  if (error) throw error; if (!c) { main.innerHTML = emptyState('layers', 'Collection not found', 'It may have been deleted.', `<a class="btn" href="${href('collections')}">All collections</a>`); return icons(main); }
  let q = '';
  main.innerHTML = pageHead({ title: c.name, back: href('collections'), sub: esc(c.kind === 'smart' ? describeRules(c.rules) : c.description || 'Manual collection'),
    actions: `<button class="btn" data-c="edit"><i data-lucide="pencil"></i>Edit</button><button class="btn primary" data-c="add"><i data-lucide="plus"></i>Add files</button>` }) +
    `<div class="toolbar"><div class="search-inline"><i data-lucide="search"></i><input type="search" id="cq" placeholder="Filter this collection" aria-label="Filter this collection"></div></div><div id="clist"></div>`;
  icons(main);
  const list = createFileList(main.querySelector('#clist'), { collectionId: c.id, signal,
    empty: emptyState('layers', 'This collection is empty', c.kind === 'smart' ? 'No files match the rules yet. Edit the rules or add files by hand.' : 'Add files from your library.', '<button class="btn" data-c="add">Add files</button>'),
    fetch: async (offset, limit) => { let r = sb.rpc('collection_documents', { p_collection_id: c.id }, { count: 'exact' }).select(docCols()); if (q) r = r.ilike('name', `%${q.replace(/[%_,()]/g, ' ')}%`);
      const { data, error: e, count } = await r.order('created_at', { ascending: false }).order('id').range(offset, offset + limit - 1); if (e) throw e; return { data, count }; } });
  main.querySelector('#cq').addEventListener('input', debounce(e => { q = e.target.value.trim(); list.reload(); }, 250), { signal });
  main.addEventListener('click', async e => {
    const b = e.target.closest('[data-c]')?.dataset.c;
    if (b === 'add') { const docs = await pickDocuments({ title: `Add files to ${c.name}`, okLabel: 'Add to collection' }); if (!docs) return;
      const { error: err } = await sb.from('collection_items').upsert(docs.map(d => ({ collection_id: c.id, document_id: d.id, user_id: S.user.id })), { onConflict: 'collection_id,document_id', ignoreDuplicates: true });
      if (err) return fail(err); toast(`Added ${plural(docs.length, 'file')}.`); list.reload(); }
    if (b === 'edit') { if (await editor(c)) { toast('Collection saved.'); loadCollections(); go('collections', c.id); } }
  }, { signal });
}
