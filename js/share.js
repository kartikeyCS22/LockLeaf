/* ===== Public share-link page (no account needed) =====
   The link token travels in the URL fragment (#t=…), so it never reaches the web host's logs.
   Every rule is checked by the share-access Edge Function on each call; this page only shows results. */
import { esc, fmtSize } from './config.js';
import { callFunction, problemMessage } from './edge.js';
import { renderPdf } from './lib/pdfview.js';

const box = document.getElementById('share');
const token = new URLSearchParams(location.hash.slice(1)).get('t') || '';
const icons = root => { try { window.lucide?.createIcons({ attrs: { 'stroke-width': 1.75 }, root }); } catch { /* decorative */ } };
const STATES = {
  not_found: ['link-2-off', 'Link not found', 'This link is not valid. Check that you copied all of it, or ask the sender for a new one.'],
  bad_request: ['link-2-off', 'Link not found', 'This link is not valid. Check that you copied all of it, or ask the sender for a new one.'],
  expired: ['clock-alert', 'This link has expired', 'Ask the person who shared it to send you a new link.'],
  revoked: ['ban', 'This link was turned off', 'The person who shared it has revoked access.'],
  locked: ['shield-alert', 'Too many wrong passwords', 'For your safety this link is locked for 15 minutes. Try again later.'],
  limit_reached: ['download-cloud', 'Download limit reached', 'This link has been used the maximum number of times. Ask the sender for a new link.'],
  download_not_allowed: ['eye', 'Viewing only', 'The sender allowed viewing this file but not downloading it.'],
  error: ['circle-alert', 'Something went wrong', 'The file could not be opened. Try again in a moment.'],
};
const VIEW = { pdf: 'pdf', png: 'img', jpg: 'img', jpeg: 'img', gif: 'img', webp: 'img', svg: 'img', txt: 'txt', md: 'txt', csv: 'txt', json: 'txt', log: 'txt' };
let password = '', fileName = '', viewer = null;

async function call(action) {
  const r = await callFunction('share-access', { token, password: password || undefined, action }, { timeoutMs: 30000 });
  if (r.ok) return r.data?.status ? r.data : { status: 'error' };
  if (r.data?.status && !r.problem) return r.data;
  return { status: 'unavailable', r };
}
function busy(on) { box.setAttribute('aria-busy', String(on)); }
function message(status, r) {
  const [icon, title, text] = status === 'unavailable' ? ['cloud-off', 'This link can’t be opened right now', problemMessage(r, 'share-access', { who: 'visitor' })] : STATES[status] || STATES.error;
  const detail = status === 'unavailable' && r?.problem && !['offline', 'unreachable'].includes(r.problem) ? problemMessage(r, 'share-access') : '';
  box.innerHTML = `<div class="share-state"><span class="share-state-icon s-${esc(status)}"><i data-lucide="${icon}"></i></span><h1 class="share-title">${esc(title)}</h1><p class="muted">${esc(text)}</p>
    ${status === 'error' || status === 'unavailable' ? '<button class="btn" type="button" id="retry"><i data-lucide="refresh-cw"></i>Try again</button>' : ''}
    ${detail ? `<details class="share-detail"><summary>Details for the person who shared this link</summary><p>${esc(detail)}</p></details>` : ''}</div>`;
  icons(box); busy(false);
  box.querySelector('#retry')?.addEventListener('click', () => { box.innerHTML = '<div class="skeleton-list"><div class="skel"></div><div class="skel"></div></div>'; load(); });
}
function passwordForm(wrong) {
  box.innerHTML = `<div class="share-state left"><span class="share-state-icon"><i data-lucide="key-round"></i></span><h1 class="share-title">${fileName ? esc(fileName) : 'Protected file'}</h1>
    <p class="muted">This file is protected. Enter the password the sender gave you.</p>
    <form id="pwf" class="share-form" novalidate><label class="field" for="pw">Password</label><div class="pw-field"><input type="password" id="pw" required autocomplete="off" maxlength="128" aria-describedby="pwerr" autofocus>
      <button type="button" class="pw-toggle" data-toggle-pw aria-label="Show password" aria-pressed="false"><i data-lucide="eye"></i></button></div>
      <p class="form-error" id="pwerr" role="alert" ${wrong ? '' : 'hidden'}>${wrong ? 'That password is not correct.' : ''}</p><button class="btn primary lg">Continue</button></form></div>`;
  icons(box); busy(false);
  const f = box.querySelector('#pwf'), pw = box.querySelector('#pw'); pw.focus();
  box.querySelector('[data-toggle-pw]').onclick = e => { const b = e.currentTarget, show = pw.type === 'password'; pw.type = show ? 'text' : 'password'; b.setAttribute('aria-pressed', String(show)); b.setAttribute('aria-label', show ? 'Hide password' : 'Show password'); b.innerHTML = `<i data-lucide="${show ? 'eye-off' : 'eye'}"></i>`; icons(b); };
  f.onsubmit = async e => {
    e.preventDefault(); if (!pw.value) { const er = box.querySelector('#pwerr'); er.hidden = false; er.textContent = 'Enter the password.'; return pw.focus(); }
    password = pw.value; const btn = f.querySelector('.btn'); btn.classList.add('busy'); btn.disabled = true; await load();
  };
}
function card(meta) {
  const ext = (meta.file_extension || meta.name.split('.').pop() || '').toLowerCase(), kind = VIEW[ext];
  fileName = meta.name;
  box.innerHTML = `<div class="share-file"><span class="file-ico lg"><span>${esc(ext.toUpperCase().slice(0, 4) || 'FILE')}</span></span><div class="share-file-text"><h1 class="share-title">${esc(meta.name)}</h1>
      <p class="muted">${fmtSize(meta.file_size)} · link expires ${esc(new Date(meta.expires_at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }))}</p></div></div>
    <div class="btn-row share-actions">${kind ? '<button class="btn primary" data-a="open"><i data-lucide="eye"></i>View</button>' : ''}${meta.allow_download ? `<button class="btn ${kind ? '' : 'primary'}" data-a="download"><i data-lucide="download"></i>Download</button>` : ''}</div>
    ${!meta.allow_download ? '<p class="hint">The sender turned off downloads for this link. Anyone who can view a file can still save what they see, so treat it with care.</p>' : ''}
    ${!kind ? '<p class="hint">This file type can’t be previewed in the browser.' + (meta.allow_download ? ' Download it to open it.' : '') + '</p>' : ''}<div id="preview" class="share-preview"></div>`;
  icons(box); busy(false);
  box.onclick = async e => {
    const btn = e.target.closest('[data-a]'); if (!btn || btn.disabled) return; const a = btn.dataset.a;
    btn.disabled = true; btn.classList.add('busy');
    const r = await call(a); btn.classList.remove('busy'); btn.disabled = false;
    if (r.status !== 'ok') return message(r.status, r.r);
    if (a === 'download') { const l = document.createElement('a'); l.href = r.url; l.rel = 'noopener'; document.body.append(l); l.click(); l.remove(); return; }
    const pv = box.querySelector('#preview'); viewer?.destroy(); viewer = null; pv.classList.add('loading'); pv.innerHTML = '<div class="skeleton-list"><div class="skel tall"></div></div>';
    try {
      if (kind === 'pdf') viewer = await renderPdf(pv, { url: r.url }, { label: meta.name });
      else if (kind === 'txt') { const res = await fetch(r.url); if (!res.ok) throw new Error(); pv.innerHTML = `<pre class="v-code">${esc((await res.text()).slice(0, 300000))}</pre>`; }
      else { const img = new Image(); img.className = 'share-img'; img.alt = meta.name; img.decoding = 'async'; await new Promise((ok, no) => { img.onload = ok; img.onerror = no; img.src = r.url; }); pv.replaceChildren(img); }
      btn.textContent = 'Reload preview'; pv.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
    } catch { pv.innerHTML = `<p class="form-error">The preview could not be shown.${meta.allow_download ? ' Try downloading the file instead.' : ''}</p>`; }
    finally { pv.classList.remove('loading'); }
  };
}
async function load() {
  busy(true);
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return message('not_found');
  const r = await call('meta');
  if (r.status === 'password_required') { fileName = r.name || fileName; return passwordForm(false); }
  if (r.status === 'invalid_password') return passwordForm(true);
  if (r.status !== 'ok') return message(r.status, r.r);
  card(r);
}
window.addEventListener('hashchange', () => location.reload());
load();
