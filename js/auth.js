/* ===== Authentication: signup, login, reset, session guard ===== */
import { sb, CONFIGURED, toast } from './config.js';
const $ = s => document.querySelector(s);
const msg = (t, ok) => { const m = $('#msg'); if (m) { m.textContent = t; m.className = 'msg ' + (ok ? 'ok' : 'err'); } };
const emailOk = e => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e);
const here = f => new URL(f, location.href).href;

export async function requireSession() {
  const { data: { session } } = await sb.auth.getSession();
  if (!CONFIGURED || !session) { location.replace('login.html'); return null; }
  if (!(await sessionStillValid())) return null;
  sb.auth.onAuthStateChange((ev, s) => { if (!s) location.replace('login.html?expired=1'); });
  return session;
}
// Asks the auth server whether this session still exists, so a session signed out from another
// device stops working immediately. Network errors are ignored (offline use keeps working).
export async function sessionStillValid() {
  const { error } = await sb.auth.getUser();
  if (error && (error.status === 401 || error.status === 403 || /session.*(not found|does not exist)|invalid.*token/i.test(error.message))) {
    await sb.auth.signOut({ scope: 'local' }).catch(() => {}); location.replace('login.html?expired=1'); return false;
  }
  return true;
}
export async function logout() { await sb.auth.signOut(); location.replace('login.html'); }

function wireToggles() {
  document.querySelectorAll('[data-toggle-pw]').forEach(b => b.addEventListener('click', () => {
    const i = b.previousElementSibling; i.type = i.type === 'password' ? 'text' : 'password'; b.textContent = i.type === 'password' ? 'Show' : 'Hide'; b.setAttribute('aria-label', i.type === 'password' ? 'Show password' : 'Hide password');
  }));
}
const strength = p => [/.{8,}/, /[a-z]/, /[A-Z]/, /\d/, /[^\w]/].filter(r => r.test(p)).length;
// A short fade before leaving the page, so signing in feels continuous (skipped with reduced motion).
const leave = () => matchMedia('(prefers-reduced-motion: reduce)').matches ? Promise.resolve() : new Promise(r => { document.body.classList.add('leaving'); setTimeout(r, 170); });
async function busy(btn, fn) { if (btn.disabled) return; btn.disabled = true; btn.classList.add('busy'); try { await fn(); } finally { btn.disabled = false; btn.classList.remove('busy'); } }

async function init() {
  if (!$('#authForm')) return;
  wireToggles();
  if (!CONFIGURED) msg('Supabase is not connected. Add your project URL and key in js/config.js (see README).', false);
  const page = document.body.dataset.page, f = $('#authForm');
  if (new URLSearchParams(location.search).get('expired')) msg('Your session has expired. Please sign in again.', false);
  if (new URLSearchParams(location.search).get('link') === 'expired') msg('That e-mail link is invalid or has expired. Sign in, then request a new link.', false);
  if (page !== 'signup' && CONFIGURED) { const { data } = await sb.auth.getSession(); if (data.session && !location.search.includes('reset')) location.replace('dashboard.html'); }

  if (page === 'signup') {
    const pw = $('#password'), bar = $('#strength');
    pw.addEventListener('input', () => { const s = strength(pw.value); bar.value = s; bar.dataset.s = s; const label = $('#strengthText'); if (label) label.textContent = ['Not set','Very weak','Weak','Fair','Good','Strong'][s]; });
    f.addEventListener('submit', e => { e.preventDefault(); busy($('button[type=submit]'), async () => {
      const name = $('#name').value.trim(), email = $('#email').value.trim(), p = pw.value;
      if (name.length < 2) return msg('Enter your full name.', false);
      if (!emailOk(email)) return msg('Enter a valid email address.', false);
      if (strength(p) < 4) return msg('Use at least 8 characters with upper-case, lower-case and a number.', false);
      if (p !== $('#confirm').value) return msg('Passwords do not match.', false);
      if (!$('#terms').checked) return msg('Please accept the Terms and Privacy Policy.', false);
      const { error } = await sb.auth.signUp({ email, password: p, options: { data: { full_name: name }, emailRedirectTo: here('login.html') } });
      if (error) return msg(error.message.includes('registered') ? 'An account with this email already exists.' : 'Could not create the account. Please try again.', false);
      f.reset(); msg('Account created. Check your email and click the verification link, then sign in.', true);
    }); });
  }
  if (page === 'login') {
    f.addEventListener('submit', e => { e.preventDefault(); busy($('button[type=submit]'), async () => {
      const { error } = await sb.auth.signInWithPassword({ email: $('#email').value.trim(), password: $('#password').value });
      if (error) return msg(/confirm/i.test(error.message) ? 'Please verify your email before signing in.' : 'Incorrect email or password.', false);
      try { await sb.rpc('record_security_event', { p_type: 'login' }); } catch { /* 2.x database: no security log yet */ }
      await leave(); location.replace('dashboard.html');
    }); });
    $('#forgot').addEventListener('click', async e => { e.preventDefault();
      const email = $('#email').value.trim(); if (!emailOk(email)) return msg('Enter your email above first.', false);
      await sb.auth.resetPasswordForEmail(email, { redirectTo: here('login.html?reset=1') });
      msg('If an account exists for that email, a reset link is on its way.', true); });
    sb.auth.onAuthStateChange(ev => { if (ev === 'PASSWORD_RECOVERY') { f.hidden = true; $('#resetForm').hidden = false; } });
    $('#resetForm').addEventListener('submit', e => { e.preventDefault(); busy($('#resetForm button'), async () => {
      const p = $('#newpw').value; if (strength(p) < 4) return msg('Use at least 8 characters with upper-case, lower-case and a number.', false);
      const { error } = await sb.auth.updateUser({ password: p }); if (error) return msg('Could not update the password. Request a new link.', false);
      try { await sb.rpc('record_security_event', { p_type: 'password_changed' }); } catch { /* optional */ }
      msg('Password updated.', true); setTimeout(() => location.replace('dashboard.html'), 800); }); });
  }
}
init();
