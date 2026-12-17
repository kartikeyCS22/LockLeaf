/* ===== Activity history (user-visible file activity; security events are kept separately) ===== */
import { sb, esc } from '../config.js';
import { S } from '../store.js';
import { pageHead, icons, emptyState, errorBox, skeleton, timeTag, confirmDialog, fail, toast, plural } from '../ui.js';

export const LABEL = { upload: 'Uploaded', file_uploaded: 'Uploaded', download: 'Downloaded', preview: 'Opened', rename: 'Renamed', move: 'Moved', delete: 'Moved to recycle bin', restore: 'Restored', purge: 'Deleted permanently',
  copy: 'Copied', version_added: 'New version', version_restored: 'Version restored', transfer_sent: 'Sent', transfer_received: 'Received' };
const ICON = { upload: 'upload', file_uploaded: 'upload', download: 'download', preview: 'eye', rename: 'pencil', move: 'folder-input', delete: 'trash-2', restore: 'undo-2', purge: 'trash',
  copy: 'copy', version_added: 'file-up', version_restored: 'history', transfer_sent: 'send', transfer_received: 'inbox' };
const detail = x => x.action === 'rename' && x.details?.from ? `from “${esc(x.details.from)}”` : x.action === 'transfer_sent' && x.details?.to ? `to ${esc(x.details.to)}` : x.action === 'transfer_received' && x.details?.from ? `from ${esc(x.details.from)}`
  : x.action === 'copy' && x.details?.source ? `from “${esc(x.details.source)}”` : (x.action === 'version_added' || x.action === 'version_restored') && x.details?.version ? `version ${esc(x.details.version)}` : '';
export const activityItem = (x, deletable = false) => `<li class="act-item" data-act-id="${x.id}"><span class="act-ico a-${esc(x.action)}"><i data-lucide="${ICON[x.action] || 'activity'}"></i></span>
  <span class="act-text"><span><strong>${esc(LABEL[x.action] || x.action)}</strong> ${esc(x.details?.name || 'a file')} <span class="muted">${detail(x)}</span></span>${timeTag(x.created_at)}</span>
  ${deletable ? `<button class="icon-btn act-del" data-del-act aria-label="Remove this entry"><i data-lucide="x"></i></button>` : ''}</li>`;
export const fetchActivity = (offset = 0, limit = 20) => sb.from('audit_logs').select('id,document_id,action,details,created_at').order('created_at', { ascending: false }).order('id', { ascending: false }).range(offset, offset + limit - 1);

export async function clearAllActivity() {
  if (!(await confirmDialog('Clear activity history?', 'This removes your file activity timeline. Your files, folders and the protected security log are not affected.', 'Clear history', { danger: true }))) return false;
  const { data, error } = await sb.rpc('clear_activity'); if (error) { fail(error); return false; }
  toast(data ? `Cleared ${plural(data, 'entry', 'entries')}.` : 'Nothing to clear.'); return true;
}

export async function render(main, { signal }) {
  let offset = 0;
  main.innerHTML = pageHead({ title: 'Activity', sub: 'What happened to your files, newest first. Security events are listed separately in the Security Centre.',
    actions: `<button class="btn" data-a="refresh"><i data-lucide="refresh-cw"></i>Refresh</button>${S.v3 ? '<button class="btn danger" data-a="clear"><i data-lucide="eraser"></i>Clear history</button>' : ''}` }) +
    `<section class="panel"><ul class="act-list" id="actList">${skeleton(6)}</ul><div class="list-more" id="actMore"></div></section>`;
  icons(main);
  const list = main.querySelector('#actList'), more = main.querySelector('#actMore');
  async function load(append = false) {
    if (!append) offset = 0;
    const { data, error } = await fetchActivity(offset, 20);
    if (error) { list.innerHTML = errorBox(error, ''); icons(list); return; }
    const html = (data || []).map(x => activityItem(x, S.v3)).join('');
    if (append) list.insertAdjacentHTML('beforeend', html);
    else list.innerHTML = html || emptyState('clock-3', 'No activity yet', 'Uploads, downloads, renames and moves will appear here.');
    offset += data?.length || 0;
    more.innerHTML = data?.length === 20 ? '<button class="btn ghost" data-a="more">Show older activity</button>' : '';
    icons(main);
  }
  main.addEventListener('click', async e => {
    const del = e.target.closest('[data-del-act]');
    if (del) { const li = del.closest('[data-act-id]'); const { error } = await sb.rpc('clear_activity', { p_ids: [li.dataset.actId] }); if (error) return fail(error); li.remove(); if (!list.children.length) load(); return; }
    const a = e.target.closest('[data-a]')?.dataset.a;
    if (a === 'refresh') load(); if (a === 'more') load(true);
    if (a === 'clear' && await clearAllActivity()) load();
  }, { signal });
  document.addEventListener('ll:activity', () => load(), { signal });
  load();
}
