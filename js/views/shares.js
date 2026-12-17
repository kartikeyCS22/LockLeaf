/* ===== Shared files: secure share links you created ===== */
import { sb, esc } from '../config.js';
import { pageHead, icons, emptyState, errorBox, skeleton, confirmDialog, drawer, fail, toast, fmtDateTime, relTime, timeTag, statusBadge, segmented, plural, iconFor, catClass } from '../ui.js';
import { pickDocuments } from '../picker.js';
import { createShareLink } from '../actions.js';

const OUTCOME = { viewed: 'Viewed details', opened: 'Opened', downloaded: 'Downloaded', password_required: 'Asked for password', bad_password: 'Wrong password', expired: 'Tried after expiry', revoked: 'Tried after revocation', locked: 'Blocked (too many wrong passwords)', download_blocked: 'Download blocked (view only)', limit_reached: 'Download limit reached' };
const state = l => l.revoked_at ? ['revoked', 'Revoked'] : new Date(l.expires_at) <= new Date() ? ['expired', 'Expired'] : l.max_downloads && l.download_count >= l.max_downloads ? ['limit', 'Limit reached'] : ['active', 'Active'];

export async function render(main, { signal }) {
  let tab = 'active', rows = [];
  main.innerHTML = pageHead({ title: 'Shared files', sub: 'Links you created for people without a LockLeaf account. Every rule (expiry, password, downloads) is checked on the server each time a link is used.',
    actions: '<button class="btn primary" data-s="new"><i data-lucide="link"></i>Create share link</button>' }) +
    `<div class="tabs-row">${segmented('tab', [['active', 'Active'], ['ended', 'Expired or revoked']], tab)}</div><div id="slist">${skeleton(3)}</div>`;
  icons(main);
  async function load() {
    const box = main.querySelector('#slist');
    const { data, error } = await sb.from('share_links').select('id,document_id,expires_at,revoked_at,created_at,allow_download,max_downloads,download_count,view_count,last_accessed_at,label,has_password,documents(id,name,file_size,original_filename)').order('created_at', { ascending: false }).limit(200);
    if (error) { box.innerHTML = errorBox(error, ''); return icons(box); }
    rows = (data || []).filter(l => (state(l)[0] === 'active') === (tab === 'active'));
    box.innerHTML = rows.length ? `<ul class="share-list">${rows.map(l => { const [st, lbl] = state(l), d = l.documents || { name: 'Deleted file' }; return `<li data-lid="${l.id}">
      <span class="file-ico ${catClass(d)}"><i data-lucide="${iconFor(d)}"></i></span>
      <span class="row-main"><strong>${esc(d.name)}</strong><small>${l.label ? esc(l.label) + ', ' : ''}created ${esc(relTime(l.created_at))}, ${st === 'active' ? `expires ${esc(relTime(l.expires_at))}` : st === 'revoked' ? `revoked ${esc(relTime(l.revoked_at))}` : `ended ${esc(relTime(l.expires_at))}`}</small>
        <span class="share-flags">${l.has_password ? '<span><i data-lucide="key-round"></i>Password</span>' : '<span><i data-lucide="globe"></i>No password</span>'}<span><i data-lucide="${l.allow_download ? 'download' : 'eye'}"></i>${l.allow_download ? 'Download allowed' : 'View only'}</span><span><i data-lucide="activity"></i>${plural(l.view_count, 'view')}, ${l.download_count}${l.max_downloads ? ` of ${l.max_downloads}` : ''} downloads</span></span></span>
      ${statusBadge(st, lbl)}<span class="row-acts"><button class="btn sm ghost" data-s="log">Access log</button>${st === 'active' || st === 'limit' ? '<button class="btn sm ghost danger" data-s="revoke">Revoke</button>' : ''}</span></li>`; }).join('')}</ul>
      <p class="hint">Links are shown only once, when you create them, because LockLeaf stores just a fingerprint of each link. To share again, create a new link.</p>`
      : emptyState('link', tab === 'active' ? 'No active share links' : 'No ended links', tab === 'active' ? 'Create a link to let someone without a LockLeaf account view or download a file.' : '', tab === 'active' ? '<button class="btn" data-s="new">Create share link</button>' : '');
    icons(box);
  }
  main.addEventListener('click', async e => {
    const seg = e.target.closest('[data-seg]'); if (seg) { tab = seg.dataset.value; main.querySelectorAll('[data-seg]').forEach(b => b.setAttribute('aria-selected', String(b === seg))); return load(); }
    const b = e.target.closest('[data-s]'); if (!b) return; const l = rows.find(r => r.id === b.closest('[data-lid]')?.dataset.lid);
    if (b.dataset.s === 'new') { const picked = await pickDocuments({ title: 'Choose a file to share', multiple: false, okLabel: 'Continue' }); if (picked) { await createShareLink(picked[0]); load(); } }
    if (b.dataset.s === 'revoke') { if (!(await confirmDialog('Revoke this link?', 'Anyone who has the link will no longer be able to open the file.', 'Revoke link', { danger: true }))) return;
      const { error } = await sb.rpc('revoke_share_link', { p_link_id: l.id }); if (error) return fail(error); toast('Link revoked.'); load(); }
    if (b.dataset.s === 'log') {
      const { data, error } = await sb.from('share_access_logs').select('outcome,ip,user_agent,accessed_at').eq('link_id', l.id).order('accessed_at', { ascending: false }).limit(200); if (error) return fail(error);
      drawer({ title: 'Access log', body: `<p class="lead">${esc(l.documents?.name || 'File')}</p>${data?.length ? `<ul class="row-list dense">${data.map(x => `<li><span class="row-main"><strong>${esc(OUTCOME[x.outcome] || x.outcome)}</strong><small>${x.ip ? 'IP ' + esc(x.ip) : 'IP not recorded'}</small></span><span class="row-val">${timeTag(x.accessed_at)}</span></li>`).join('')}</ul>` : emptyState('activity', 'Nobody has used this link yet')}` });
    }
  }, { signal });
  load();
}
