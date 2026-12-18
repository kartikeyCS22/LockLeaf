/* ===== LockLeaf UI kit: dialogs, drawers, menus, states, formatting ===== */
import { esc, fmtSize, fmtDate, toast } from './config.js';
import { extOf, categoryOf } from './files.js';
export { esc, fmtSize, fmtDate, toast };

export const $ = (s, r = document) => r.querySelector(s);
export const $$ = (s, r = document) => [...r.querySelectorAll(s)];
export const icons = (root) => { try { window.lucide?.createIcons({ attrs: { 'stroke-width': 1.75 }, ...(root ? { root } : {}) }); } catch { /* icons are decorative */ } };
export const debounce = (fn, ms = 300) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
export const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;

export function relTime(v) {
  const d = new Date(v); const t = d.getTime(); if (!Number.isFinite(t)) return '—';
  const s = (Date.now() - t) / 1000;
  if (s < 0) { const f = -s; if (f < 3600) return `in ${Math.max(1, Math.round(f / 60))} min`; if (f < 86400) return `in ${Math.round(f / 3600)} h`; return `in ${Math.round(f / 86400)} days`; }
  if (s < 60) return 'Just now'; if (s < 3600) return `${Math.floor(s / 60)} min ago`; if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)} d ago`;
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
}
export const fmtDateTime = v => v ? new Date(v).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—';
export const timeTag = v => `<time datetime="${esc(v)}" title="${esc(fmtDateTime(v))}">${esc(relTime(v))}</time>`;

/* ---------- file presentation ---------- */
const KIND_ICON = { document: 'file-text', spreadsheet: 'file-spreadsheet', presentation: 'presentation', image: 'image', archive: 'file-archive', audio: 'music', video: 'film', code: 'file-code' };
export const iconFor = d => extOf(d.original_filename || d.name) === 'pdf' ? 'file-text' : KIND_ICON[categoryOf(d.original_filename || d.name) || d.category] || 'file';
export const catClass = d => 'cat-' + (categoryOf(d.original_filename || d.name) || d.category || 'other');
export const extLabel = d => (extOf(d.original_filename || d.name) || d.file_extension || 'file').toUpperCase();
export const DOC_CATEGORIES = [
  ['education', 'Education', 'graduation-cap'], ['finance', 'Finance', 'landmark'], ['personal', 'Personal', 'user-round'],
  ['career', 'Career', 'briefcase'], ['legal', 'Legal', 'scale'], ['business', 'Business', 'building-2'],
  ['invoices', 'Invoices', 'receipt'], ['reports', 'Reports', 'chart-column'], ['certificates', 'Certificates', 'award'], ['other', 'Other', 'shapes']];
export const docCategoryLabel = id => (DOC_CATEGORIES.find(c => c[0] === id) || [])[1] || '';
export const FILE_KINDS = ['document', 'spreadsheet', 'presentation', 'image', 'archive', 'audio', 'video', 'code'];
export const kindLabel = k => ({ document: 'Documents', spreadsheet: 'Spreadsheets', presentation: 'Presentations', image: 'Images', archive: 'Archives', audio: 'Audio', video: 'Video', code: 'Code and data', other: 'Other' })[k] || 'Other';
export const tagChip = (t, removable = false) => t ? `<span class="chip" style="--chip:${esc(t.color || '#16866A')}" data-tag-id="${esc(t.id)}"><i></i>${esc(t.name)}${removable ? `<button type="button" class="chip-x" data-remove-tag="${esc(t.id)}" aria-label="Remove tag ${esc(t.name)}">×</button>` : ''}</span>` : '';
export const highlight = (text, q) => {
  const safe = esc(text); const words = String(q || '').trim().split(/\s+/).filter(w => w.length > 1).map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return words.length ? safe.replace(new RegExp(`(${words.map(w => esc(w)).join('|')})`, 'gi'), '<mark>$1</mark>') : safe;
};

/* ---------- errors ---------- */
const HINTS = {
  LL_QUOTA: 'Not enough storage space. Free up space in the recycle bin or remove duplicates.', LL_TOO_LARGE: 'The file is larger than the 25 MB limit.',
  LL_TYPE: 'This file type is not allowed.', LL_SESSION: 'This session was signed out. Sign in again.', LL_RATE: null, LL_READONLY: 'That change is not allowed.',
};
export function errorMessage(e, fallback = 'Something went wrong. Try again.') {
  if (!navigator.onLine) return 'You appear to be offline. Check your connection and try again.';
  const m = e?.message || String(e || '');
  if (e?.hint && HINTS[e.hint]) return HINTS[e.hint];
  if (/quota/i.test(m)) return HINTS.LL_QUOTA;
  if (/JWT expired|session.*expired|refresh token/i.test(m)) return 'Your session has expired. Sign in again.';
  if (/Could not find the function|schema cache|does not exist|PGRST20[2-5]/i.test(m) || ['42P01', '42883', 'PGRST202', 'PGRST205'].includes(e?.code)) return 'This feature needs the LockLeaf 3.0 database upgrade (migrations 006–010 in the README).';
  if (/permission denied|row-level security/i.test(m)) return "You don't have access to do that.";
  if (/Failed to fetch|NetworkError|Load failed/i.test(m)) return 'Could not reach the server. Check your connection and try again.';
  if (e?.hint?.startsWith?.('LL_') || /^[A-Z][^{}<>]{8,220}[.!?]$/.test(m)) return m;   // messages written for people by the database functions
  return fallback;
}
export const fail = (e, fallback) => { console.warn('[LockLeaf]', e?.message || e, e); toast(errorMessage(e, fallback), 'err'); };

/* ---------- states ---------- */
export const skeleton = (n = 5, cls = '') => `<div class="skeleton-list ${cls}" aria-busy="true" aria-label="Loading">${'<div class="skel"></div>'.repeat(n)}</div>`;
export const emptyState = (icon, title, text = '', action = '') => `<div class="empty"><span class="empty-icon"><i data-lucide="${icon}"></i></span><h3>${esc(title)}</h3>${text ? `<p>${esc(text)}</p>` : ''}${action}</div>`;
export const errorBox = (e, retry = 'retry') => `<div class="empty error-state" role="alert"><span class="empty-icon"><i data-lucide="circle-alert"></i></span><h3>This didn't load</h3><p>${esc(errorMessage(e, 'Check your connection, then try again.'))}</p>${retry ? `<button class="btn" data-go="${esc(retry)}">Try again</button>` : ''}</div>`;
export function pageHead({ title, sub = '', actions = '', back = '' }) {
  return `<header class="page-head">${back ? `<a class="back-link" href="${esc(back)}"><i data-lucide="arrow-left"></i>Back</a>` : ''}<div class="page-title"><h1>${esc(title)}</h1>${sub ? `<p>${sub}</p>` : ''}</div>${actions ? `<div class="page-actions">${actions}</div>` : ''}</header>`;
}
export const statusBadge = (status, label) => `<span class="status s-${esc(status)}">${esc(label || status)}</span>`;

/* ---------- dialogs ---------- */
// modal() resolves to the value returned by onOk (or true), or null when dismissed.
// onOk may return false to keep the dialog open, or throw to show the error inside the dialog.
export function modal({ title, body = '', ok = 'Save', cancel = 'Cancel', danger = false, wide = false, onOpen, onOk, hideOk = false }) {
  return new Promise(resolve => {
    const d = document.createElement('dialog'); d.className = 'modal' + (wide ? ' wide' : '');
    d.innerHTML = `<form method="dialog" novalidate><header class="modal-head"><h2>${esc(title)}</h2><button type="button" class="icon-btn" data-close aria-label="Close"><i data-lucide="x"></i></button></header>
      <div class="modal-body">${body}<p class="form-error" role="alert" hidden></p></div>
      <footer class="modal-foot"><button type="button" class="btn ghost" data-close>${esc(cancel)}</button>${hideOk ? '' : `<button type="submit" class="btn ${danger ? 'danger-solid' : 'primary'}" data-ok>${esc(ok)}</button>`}</footer></form>`;
    document.body.append(d); icons(d);
    let done = false;
    const finish = v => { if (done) return; done = true; resolve(v);
      const end = () => { d.close(); d.remove(); };
      if (matchMedia('(prefers-reduced-motion: reduce)').matches) return end();
      d.classList.add('closing'); setTimeout(end, 130); };
    const errEl = d.querySelector('.form-error');
    d.addEventListener('cancel', e => { e.preventDefault(); finish(null); });
    d.addEventListener('click', e => { if (e.target === d || e.target.closest('[data-close]')) finish(null); });
    d.querySelector('form').addEventListener('submit', async e => {
      e.preventDefault(); const btn = d.querySelector('[data-ok]'); if (btn?.disabled) return;
      const form = d.querySelector('form');
      const invalid = [...form.querySelectorAll('input,select,textarea')].find(el => !el.checkValidity());
      if (invalid) { errEl.hidden = false; errEl.textContent = invalid.validationMessage || 'Check the highlighted field.'; invalid.focus(); return; }
      errEl.hidden = true; if (btn) { btn.disabled = true; btn.classList.add('busy'); }
      try { const v = onOk ? await onOk(d) : true; if (v !== false) finish(v === undefined ? true : v); }
      catch (err) { errEl.hidden = false; errEl.textContent = errorMessage(err); console.warn(err); }
      finally { if (btn) { btn.disabled = false; btn.classList.remove('busy'); } }
    });
    d.showModal(); onOpen?.(d);
    (d.querySelector('[autofocus]') || d.querySelector('.modal-body input:not([type=hidden]),.modal-body select,.modal-body textarea') || d.querySelector('[data-ok]'))?.focus();
  });
}
export const confirmDialog = (title, message, ok = 'Confirm', { danger = false, details = '' } = {}) =>
  modal({ title, body: `<p class="lead">${esc(message)}</p>${details}`, ok, danger }).then(Boolean);
export const promptDialog = (title, label, value = '', { ok = 'Save', max = 200, type = 'text', required = true, hint = '' } = {}) =>
  modal({ title, ok, body: `<label class="field">${esc(label)}<input name="v" type="${type}" value="${esc(value)}" maxlength="${max}" ${required ? 'required' : ''} autofocus></label>${hint ? `<p class="hint">${esc(hint)}</p>` : ''}`,
    onOpen: d => { const i = d.querySelector('[name=v]'); i.select(); }, onOk: d => d.querySelector('[name=v]').value.trim() || (required ? false : '') });

/* ---------- side drawer ---------- */
let drawerEl = null;
export function drawer({ title, body, onOpen, wide = false }) {
  closeDrawer();
  drawerEl = document.createElement('div'); drawerEl.className = 'side-drawer-wrap';
  drawerEl.innerHTML = `<div class="side-scrim" data-close-drawer></div><aside class="side-drawer${wide ? ' wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(title)}" tabindex="-1">
    <header class="drawer-head"><h2>${esc(title)}</h2><button class="icon-btn" data-close-drawer aria-label="Close"><i data-lucide="x"></i></button></header><div class="drawer-body">${body}</div></aside>`;
  document.body.append(drawerEl); document.body.classList.add('drawer-locked'); icons(drawerEl);
  drawerEl.addEventListener('click', e => { if (e.target.closest('[data-close-drawer]')) closeDrawer(); });
  const panel = drawerEl.querySelector('.side-drawer'); panel.focus(); onOpen?.(panel); return panel;
}
export function closeDrawer() {
  if (!drawerEl) return; const el = drawerEl; drawerEl = null; document.body.classList.remove('drawer-locked');
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return el.remove();
  el.classList.add('closing'); el.style.pointerEvents = 'none'; setTimeout(() => el.remove(), 180);
}
export const drawerOpen = () => !!drawerEl;

/* ---------- popover menu ---------- */
let menuEl = null;
export function closeMenu() { menuEl?.remove(); menuEl = null; }
export function menu(anchor, items, onPick) {
  closeMenu();
  menuEl = document.createElement('div'); menuEl.className = 'popover-menu'; menuEl.setAttribute('role', 'menu');
  menuEl.innerHTML = items.map(it => it === '-' ? '<hr>' : `<button role="menuitem" type="button" data-pick="${esc(it.act)}" class="${it.danger ? 'danger' : ''}" ${it.disabled ? 'disabled' : ''}><i data-lucide="${esc(it.icon || 'dot')}"></i><span>${esc(it.label)}</span>${it.note ? `<small>${esc(it.note)}</small>` : ''}</button>`).join('');
  document.body.append(menuEl); icons(menuEl);
  const r = anchor.getBoundingClientRect(), mw = menuEl.offsetWidth, mh = menuEl.offsetHeight;
  menuEl.style.left = Math.max(8, Math.min(window.innerWidth - mw - 8, r.right - mw)) + 'px';
  menuEl.style.top = (r.bottom + mh + 8 > window.innerHeight ? Math.max(8, r.top - mh - 4) : r.bottom + 4) + 'px';
  menuEl.querySelector('button:not([disabled])')?.focus();
  menuEl.addEventListener('click', e => { const b = e.target.closest('[data-pick]'); if (!b) return; const act = b.dataset.pick; closeMenu(); onPick(act); });
  menuEl.addEventListener('keydown', e => {
    const btns = [...menuEl.querySelectorAll('button:not([disabled])')], i = btns.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); btns[(i + 1) % btns.length]?.focus(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); btns[(i - 1 + btns.length) % btns.length]?.focus(); }
    if (e.key === 'Escape') { closeMenu(); anchor.focus(); }
  });
}
document.addEventListener('click', e => { if (menuEl && !menuEl.contains(e.target) && !e.target.closest('[data-menu]')) closeMenu(); }, true);
window.addEventListener('resize', closeMenu);

/* ---------- small helpers ---------- */
export function copyText(text, label = 'Copied to clipboard.') {
  return navigator.clipboard?.writeText(text).then(() => toast(label), () => toast('Copy failed. Select the text and copy it manually.', 'err'));
}
export function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = name || 'download';
  document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 30000);
}
export const segmented = (name, options, value) => `<div class="segmented" role="tablist">${options.map(([v, l]) => `<button type="button" role="tab" data-seg="${esc(name)}" data-value="${esc(v)}" aria-selected="${v === value}">${esc(l)}</button>`).join('')}</div>`;

/* ---------- password fields with show/hide (Part 4) ---------- */
// <input> + an eye button. The button never submits, keeps focus in the field and announces its state.
export const pwField = (id, label, { autocomplete = 'current-password', hint = '', attrs = '' } = {}) =>
  `<div class="field pw-wrap"><label for="${esc(id)}">${esc(label)}</label><div class="pw-field"><input type="password" id="${esc(id)}" name="${esc(id)}" autocomplete="${esc(autocomplete)}" spellcheck="false" autocapitalize="off" ${attrs} aria-describedby="${esc(id)}-msg">
    <button type="button" class="pw-toggle" data-toggle-pw="${esc(id)}" aria-label="Show password" aria-pressed="false" aria-controls="${esc(id)}"><i data-lucide="eye"></i></button></div>
    <p class="field-msg" id="${esc(id)}-msg" aria-live="polite">${hint ? esc(hint) : ''}</p></div>`;
document.addEventListener('click', e => {
  const b = e.target.closest('[data-toggle-pw]'); if (!b || !b.classList.contains('pw-toggle')) return;
  const input = b.dataset.togglePw ? document.getElementById(b.dataset.togglePw) : b.parentElement.querySelector('input');
  if (!input) return; const show = input.type === 'password';
  input.type = show ? 'text' : 'password'; b.setAttribute('aria-pressed', String(show)); b.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
  b.innerHTML = `<i data-lucide="${show ? 'eye-off' : 'eye'}"></i>`; icons(b);
  const end = input.value.length; input.focus({ preventScroll: true }); try { input.setSelectionRange(end, end); } catch { /* some types */ }
});
// Inline validation: message under the field, aria-invalid on the input. Pass '' to clear.
export function fieldMsg(input, msg, kind = 'err') {
  if (!input) return; const out = document.getElementById(input.id + '-msg') || input.closest('.field')?.querySelector('.field-msg');
  input.setAttribute('aria-invalid', msg && kind === 'err' ? 'true' : 'false');
  if (out) { out.className = 'field-msg' + (msg ? ' ' + kind : ''); out.textContent = msg || out.dataset.hint || ''; }
}
export const passwordRules = p => [[/.{8,}/.test(p), 'At least 8 characters'], [/[a-z]/.test(p), 'A lower-case letter'], [/[A-Z]/.test(p), 'An upper-case letter'], [/\d/.test(p), 'A number']];
