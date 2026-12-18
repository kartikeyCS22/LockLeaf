/* ===== LockLeaf config: paste your Supabase project values below ===== */
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';
export const SUPABASE_URL = 'https://efwvnffjvnohmobzwufn.supabase.co';
export const SUPABASE_ANON_KEY = 'sb_publishable_1oYoFYUgVwVH7Qk360y9qQ_PHeKaYGd'; // publishable key only, never service_role
export const CONFIGURED = !SUPABASE_URL.startsWith('YOUR_');
export const sb = createClient(CONFIGURED ? SUPABASE_URL : 'https://placeholder.supabase.co', CONFIGURED ? SUPABASE_ANON_KEY : 'placeholder',
  { auth: { persistSession: true, autoRefreshToken: true } });
export const BUCKET = 'vault-documents', MAX_FILE = 25 * 1024 * 1024, QUOTA = 500 * 1024 * 1024, TTL = 300, PAGE = 50, TRASH_DAYS = 30;
// LockLeaf 3.0: account-to-account transfers (also enforced in the database and the transfer-accept Edge Function)
export const TRANSFER_MAX = 26214400, TRANSFER_MAX_FILES = 20;
export const TRANSFER_TOO_LARGE = 'File exceeds the 25 MB transfer limit. Please select a smaller file.';
export const VAULT_MAX = MAX_FILE - 16; // AES-GCM adds a 16-byte tag; the stored object must stay within the bucket limit

/* ===== Shared helpers ===== */
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const fmtSize = b => b < 1024 ? b + ' B' : b < 1048576 ? (b / 1024).toFixed(1) + ' KB' : b < 1073741824 ? (b / 1048576).toFixed(1) + ' MB' : (b / 1073741824).toFixed(2) + ' GB';
export const fmtDate = d => d ? new Date(d).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
export function toast(msg, type = 'ok') {
  let box = document.getElementById('toasts');
  if (!box) { box = document.createElement('div'); box.id = 'toasts'; box.setAttribute('role', 'status'); document.body.append(box); }
  const t = document.createElement('div'); t.className = 'toast ' + type; t.setAttribute('role', type === 'err' ? 'alert' : 'status');
  const m = document.createElement('span'); m.textContent = msg; const x = document.createElement('button'); x.textContent = '×'; x.className = 'tx'; x.setAttribute('aria-label', 'Dismiss'); x.onclick = () => dismissToast(t);
  t.append(m, x); box.append(t); while (box.children.length > (innerWidth < 680 ? 2 : 4)) box.firstElementChild.remove(); setTimeout(() => { if (!t.dataset.sticky) dismissToast(t); }, type === 'err' ? 7000 : 4000);
  return t;
}
export function dismissToast(t) { if (!t?.isConnected || t.classList.contains('leaving')) return; t.classList.add('leaving'); setTimeout(() => t.remove(), 180); }
// A toast with a progress bar, for downloads and other long actions. update(0..1 or null, text); done(msg); fail(msg)
export function progressToast(label) {
  const t = toast(label); t.classList.add('progress'); const bar = document.createElement('progress'); bar.max = 1; t.querySelector('span').append(bar);
  const text = t.querySelector('span').firstChild;
  t.dataset.sticky = '1';                                  // stays until done() or fail()
  return {
    update(f, msg) { if (msg) text.textContent = msg; if (f === null || f === undefined) bar.removeAttribute('value'); else bar.value = Math.max(0, Math.min(1, f)); },
    done(msg) { bar.value = 1; if (msg) text.textContent = msg; setTimeout(() => dismissToast(t), 1600); },
    fail(msg) { t.classList.add('err'); bar.remove(); if (msg) text.textContent = msg; setTimeout(() => dismissToast(t), 6000); },
  };
}
export function setTheme(mode) { // light | dark | system
  localStorage.setItem('ll-theme', mode);
  const dark = mode === 'dark' || (mode === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}
export const initTheme = () => setTheme(localStorage.getItem('ll-theme') || 'system');
initTheme();
