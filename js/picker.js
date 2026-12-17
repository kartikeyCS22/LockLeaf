/* ===== Choose documents from the library (used by Send, PDF tools, Compare, Collections, Shares) ===== */
import { sb, esc, fmtSize, fmtDate } from './config.js';
import { extOf } from './files.js';
import { S, folderName } from './store.js';
import { modal, icons, iconFor, catClass, debounce, emptyState, skeleton, errorBox } from './ui.js';

// Resolves to an array of documents (or null if cancelled).
// filter: { extensions: ['pdf'], maxSize: bytes, maxSizeReason } ; exclude: Set of ids
export function pickDocuments({ title = 'Choose files', multiple = true, okLabel = 'Choose', filter = {}, exclude = new Set(), min = 1, max = 200 } = {}) {
  const picked = new Map(); let rows = [], q = '', offset = 0, total = 0;
  return modal({ title, ok: okLabel, wide: true,
    body: `<div class="picker"><div class="picker-search"><i data-lucide="search"></i><input type="search" id="pickQ" placeholder="Search by name" aria-label="Search files"></div>
      <div class="picker-list" id="pickList">${skeleton(5)}</div><div class="picker-foot"><span id="pickCount">Nothing selected</span><button type="button" class="btn sm ghost" id="pickMore" hidden>Show more</button></div></div>`,
    onOpen: d => {
      const list = d.querySelector('#pickList');
      const load = async (append = false) => {
        if (!append) { offset = 0; rows = []; list.innerHTML = skeleton(5); }
        let qq = sb.from('documents').select('id,name,original_filename,file_extension,file_size,file_type,category,folder_id,created_at,storage_path,content_hash', { count: 'exact' }).is('deleted_at', null);
        if (filter.extensions?.length) qq = qq.in('file_extension', filter.extensions);
        if (q) qq = qq.ilike('name', `%${q.replace(/[%_\\,()]/g, ' ')}%`);
        const { data, error, count } = await qq.order('created_at', { ascending: false }).range(offset, offset + 49);
        if (error) { list.innerHTML = errorBox(error, ''); icons(list); return; }
        rows = rows.concat(data || []); total = count || 0; offset = rows.length;
        list.innerHTML = rows.length ? rows.map(row).join('') : emptyState('file-search', q ? 'No matching files' : 'No files yet', filter.extensions ? `Only ${filter.extensions.map(e => '.' + e).join(', ')} files can be used here.` : '');
        d.querySelector('#pickMore').hidden = rows.length >= total; icons(list); sync();
      };
      const row = doc => {
        const tooBig = filter.maxSize && doc.file_size > filter.maxSize, excluded = exclude.has(doc.id), disabled = tooBig || excluded;
        return `<label class="pick-row${disabled ? ' disabled' : ''}"><input type="${multiple ? 'checkbox' : 'radio'}" name="pick" value="${doc.id}" ${disabled ? 'disabled' : ''} ${picked.has(doc.id) ? 'checked' : ''}>
          <span class="file-ico ${catClass(doc)}"><i data-lucide="${iconFor(doc)}"></i></span>
          <span class="pick-name"><strong>${esc(doc.name)}</strong><small>${esc(folderName(doc.folder_id))}, ${fmtDate(doc.created_at)}</small></span>
          <span class="pick-meta">${esc((extOf(doc.name) || doc.file_extension || '').toUpperCase())}<small class="${tooBig ? 'warn' : ''}">${fmtSize(doc.file_size)}</small></span>
          ${tooBig ? `<span class="pick-why">${esc(filter.maxSizeReason || 'Too large')}</span>` : excluded ? '<span class="pick-why">Already added</span>' : ''}</label>`;
      };
      const sync = () => { const n = picked.size; d.querySelector('#pickCount').textContent = n ? `${n} selected, ${fmtSize([...picked.values()].reduce((a, x) => a + x.file_size, 0))}` : 'Nothing selected'; };
      list.addEventListener('change', e => {
        const inp = e.target.closest('input[name=pick]'); if (!inp) return; const doc = rows.find(r => r.id === inp.value);
        if (!multiple) picked.clear();
        if (inp.checked) { if (picked.size >= max) { inp.checked = false; return; } picked.set(doc.id, doc); } else picked.delete(doc.id); sync();
      });
      d.querySelector('#pickQ').addEventListener('input', debounce(e => { q = e.target.value.trim(); load(); }, 250));
      d.querySelector('#pickMore').addEventListener('click', () => load(true));
      load();
    },
    onOk: () => { if (picked.size < min) throw new Error(min === 1 ? 'Choose at least one file.' : `Choose at least ${min} files.`); return [...picked.values()]; } });
}
