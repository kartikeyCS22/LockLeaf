/* ===== Tags ===== */
import { sb, esc } from '../config.js';
import { S, loadTags } from '../store.js';
import { pageHead, icons, emptyState, errorBox, skeleton, modal, confirmDialog, fail, toast, tagChip, plural } from '../ui.js';
import { href } from '../router.js';

const COLORS = [['#16866A', 'Leaf'], ['#3E6A8A', 'Transit blue'], ['#D99A42', 'Amber'], ['#D96C60', 'Coral'], ['#7E6BB5', 'Violet'], ['#2E8B84', 'Teal'], ['#A7834A', 'Bronze'], ['#5B6770', 'Slate']];
const tagForm = (t = {}) => modal({ title: t.id ? 'Edit tag' : 'New tag', ok: t.id ? 'Save tag' : 'Create tag',
  body: `<div class="form-grid"><label class="field">Name<input name="n" maxlength="40" required value="${esc(t.name || '')}" autofocus></label><label class="field">Colour<select name="c">${COLORS.map(([c, l]) => `<option value="${c}" ${(t.color || COLORS[0][0]).toUpperCase() === c.toUpperCase() ? 'selected' : ''}>${l}</option>`).join('')}</select></label></div>`,
  onOk: async d => { const row = { name: d.querySelector('[name=n]').value.trim(), color: d.querySelector('[name=c]').value };
    const r = t.id ? await sb.from('tags').update(row).eq('id', t.id) : await sb.from('tags').insert({ ...row, user_id: S.user.id });
    if (r.error) throw /duplicate/.test(r.error.message) ? new Error('A tag with that name already exists.') : r.error; return true; } });

export async function render(main, { signal }) {
  main.innerHTML = pageHead({ title: 'Tags', sub: 'Label files across folders. Click a tag to see every file that has it.', actions: '<button class="btn primary" data-t="new"><i data-lucide="plus"></i>New tag</button>' }) + `<section class="panel" id="tlist">${skeleton(4)}</section>`;
  icons(main);
  const box = main.querySelector('#tlist');
  async function load() {
    try {
      await loadTags();
      const { data, error } = await sb.from('document_tags').select('tag_id, documents!inner(id)').is('documents.deleted_at', null); if (error) throw error;
      const counts = {}; (data || []).forEach(r => counts[r.tag_id] = (counts[r.tag_id] || 0) + 1);
      box.innerHTML = S.tags.length ? `<ul class="row-list">${S.tags.map(t => `<li data-tag="${t.id}"><a class="row-main" href="${href('search', '@tag=' + t.id)}">${tagChip(t)}<small>${plural(counts[t.id] || 0, 'file')}</small></a>
        <span class="row-acts"><button class="icon-btn" data-t="edit" aria-label="Edit ${esc(t.name)}"><i data-lucide="pencil"></i></button><button class="icon-btn" data-t="delete" aria-label="Delete ${esc(t.name)}"><i data-lucide="trash-2"></i></button></span></li>`).join('')}</ul>`
        : emptyState('tag', 'No tags yet', 'Tags like “Tax 2025” or “Visa” help you find related files quickly.', '<button class="btn primary" data-t="new">New tag</button>');
      icons(box);
    } catch (e) { box.innerHTML = errorBox(e, ''); icons(box); }
  }
  main.addEventListener('click', async e => {
    const b = e.target.closest('[data-t]'); if (!b) return; const t = S.tags.find(x => x.id === b.closest('[data-tag]')?.dataset.tag);
    if (b.dataset.t === 'new' && await tagForm()) { toast('Tag created.'); load(); }
    if (b.dataset.t === 'edit' && await tagForm(t)) { toast('Tag saved.'); load(); }
    if (b.dataset.t === 'delete') { if (!(await confirmDialog('Delete tag?', `“${t.name}” will be removed from every file. The files themselves are not affected.`, 'Delete tag', { danger: true }))) return;
      const { error } = await sb.from('tags').delete().eq('id', t.id); if (error) return fail(error); toast('Tag deleted.'); load(); }
  }, { signal });
  load();
}
