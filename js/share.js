/* ===== Public share-link page (no account needed) ===== */
import { sb, esc, fmtSize } from './config.js';
const box = document.getElementById('share');
const token = new URLSearchParams(location.hash.slice(1)).get('t') || '';
const MESSAGES = { not_found: ['Link not found', 'This link is not valid. Check that you copied all of it, or ask the sender for a new one.'],
  expired: ['This link has expired', 'Ask the person who shared it to send a new link.'], revoked: ['This link was turned off', 'The person who shared it revoked access.'],
  locked: ['Too many wrong passwords', 'For safety this link is locked for 15 minutes. Try again later.'], limit_reached: ['Download limit reached', 'This link has been used the maximum number of times.'],
  download_not_allowed: ['Viewing only', 'The sender allowed viewing but not downloading.'], error: ['Something went wrong', 'The file could not be opened. Try again in a moment.'],
  bad_request: ['Link not found', 'This link is not valid.'] };
let password = '';
const call = async action => {
  const { data, error } = await sb.functions.invoke('share-access', { body: { token, password: password || undefined, action } });
  if (error) { const st = error.context?.status; return { status: st === 404 ? 'unavailable' : 'error' }; }
  return data;
};
function message(status) {
  const [t, d] = status === 'unavailable' ? ['Sharing is not set up', 'This LockLeaf site has not deployed the share-access service yet.'] : MESSAGES[status] || MESSAGES.error;
  box.innerHTML = `<h1 class="share-title">${esc(t)}</h1><p class="muted">${esc(d)}</p>`;
}
function passwordForm(name, wrong) {
  box.innerHTML = `<h1 class="share-title">${name ? esc(name) : 'Protected file'}</h1><p class="muted">Enter the password the sender gave you.</p>
    <form id="pwf" class="share-form"><label class="field">Password<input type="password" id="pw" required autocomplete="off" autofocus></label>${wrong ? '<p class="form-error">That password is not correct.</p>' : ''}<button class="btn primary lg">Continue</button></form>`;
  document.getElementById('pwf').onsubmit = async e => { e.preventDefault(); password = document.getElementById('pw').value; e.target.querySelector('button').classList.add('busy'); await load(); };
}
function card(meta) {
  const ext = (meta.file_extension || '').toLowerCase(), viewable = ['pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'txt', 'md', 'csv'].includes(ext);
  box.innerHTML = `<div class="share-file"><span class="file-ico lg cat-document"><span>${esc(ext.toUpperCase() || 'FILE')}</span></span><div><h1 class="share-title">${esc(meta.name)}</h1><p class="muted">${fmtSize(meta.file_size)}, link expires ${new Date(meta.expires_at).toLocaleString()}</p></div></div>
    <div class="btn-row">${viewable ? '<button class="btn" data-a="open">View</button>' : ''}${meta.allow_download ? '<button class="btn primary" data-a="download">Download</button>' : ''}</div>
    ${!meta.allow_download ? '<p class="hint">The sender turned off downloads for this link. Anyone who can view a file can still save what they see, so share sensitive files carefully.</p>' : ''}
    ${!viewable && !meta.allow_download ? '<p class="hint">This file type cannot be previewed in the browser.</p>' : ''}<div id="preview"></div>`;
  box.onclick = async e => {
    const a = e.target.closest('[data-a]')?.dataset.a; if (!a) return; const btn = e.target.closest('button'); btn.classList.add('busy');
    const r = await call(a); btn.classList.remove('busy');
    if (r.status !== 'ok') return message(r.status);
    if (a === 'download') { const l = document.createElement('a'); l.href = r.url; l.rel = 'noopener'; document.body.append(l); l.click(); l.remove(); return; }
    const pv = document.getElementById('preview');
    if (ext === 'pdf') pv.innerHTML = `<iframe class="share-frame" src="${esc(r.url)}" title="${esc(meta.name)}"></iframe>`;
    else if (['txt', 'md', 'csv'].includes(ext)) { const t = await (await fetch(r.url)).text(); pv.innerHTML = `<pre class="v-code">${esc(t.slice(0, 300000))}</pre>`; }
    else pv.innerHTML = `<img class="share-img" src="${esc(r.url)}" alt="${esc(meta.name)}">`;
  };
}
async function load() {
  if (!token) return message('not_found');
  const r = await call('meta');
  if (r.status === 'password_required') return passwordForm(r.name, false);
  if (r.status === 'invalid_password') return passwordForm('', true);
  if (r.status !== 'ok') return message(r.status);
  card(r);
}
load();
