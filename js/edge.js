/* ===== Calls to LockLeaf's Edge Functions (transfer-accept, share-access) =====
   These use fetch directly instead of supabase.functions.invoke so the headers are exactly what the
   Edge Functions gateway accepts on every kind of project:
   * apikey        always the project key from config.js (publishable sb_publishable_… or legacy anon JWT)
   * Authorization the signed-in user's access token for user functions. For public calls it is sent
                   only when the project key is itself a JWT (legacy anon key). supabase-js sends the
                   publishable key as "Bearer sb_publishable_…", which the gateway rejects with
                   "Invalid JWT" — the reason share links failed for visitors without an account. */
import { sb, SUPABASE_URL, SUPABASE_ANON_KEY } from './config.js';

const isJwt = k => /^eyJ[\w-]+\.[\w-]+\.[\w-]*$/.test(String(k || ''));
const NAMES = { 'transfer-accept': 'transfer service', 'share-access': 'share-link service' };

// Messages for the person running the site; `who` decides how much setup detail is shown.
export function problemMessage(r, fn, { who = 'owner' } = {}) {
  const name = NAMES[fn] || fn;
  if (who === 'visitor') {
    return r.problem === 'offline' ? 'You appear to be offline. Check your connection and try again.'
      : r.problem === 'unreachable' ? 'The file service could not be reached. Check your connection and try again.'
      : 'This link cannot be opened right now. Try again later, or ask the person who shared it.';
  }
  switch (r.problem) {
    case 'offline': return 'You appear to be offline. Check your connection and try again.';
    case 'signed_out': case 'session': return 'Your session has expired. Sign in again.';
    case 'not_deployed': return `The ${name} (${fn}) is not deployed on this Supabase project. Deploy it as described in the README under Edge Functions.`;
    case 'jwt_rejected': return `Supabase rejected the request before the ${name} ran. Turn off "Verify JWT" for ${fn} (Edge Functions → ${fn} → Details), or redeploy it with --no-verify-jwt.`;
    case 'boot_error': return `The ${name} (${fn}) failed to start. Redeploy it from this version of LockLeaf and check its logs in Supabase.`;
    case 'misconfigured': return r.data?.reason === 'database'
      ? `The ${name} cannot use the database functions it needs. Run the LockLeaf migrations (README) and try again.`
      : `The ${name} cannot authenticate with Supabase: its secret key is missing or disabled. Check Settings → API Keys and the function's secrets, then redeploy ${fn}.`;
    case 'unreachable': return `Could not reach the ${name}. Check your connection. If this keeps happening, check that ${fn} is deployed with "Verify JWT" turned off.`;
    default: return r.data?.error || `The ${name} returned an unexpected response (HTTP ${r.status || '?'}). Try again.`;
  }
}

// Returns { ok, status, data } or { ok: false, problem, status, data }. Never throws.
export async function callFunction(fn, body, { user = false, timeoutMs = 150000 } = {}) {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return { ok: false, problem: 'offline' };
  const headers = { 'Content-Type': 'application/json', apikey: SUPABASE_ANON_KEY };
  if (user) {
    const { data: { session } } = await sb.auth.getSession();          // refreshes an expired token first
    if (!session?.access_token) return { ok: false, problem: 'signed_out' };
    headers.Authorization = 'Bearer ' + session.access_token;
  } else if (isJwt(SUPABASE_ANON_KEY)) headers.Authorization = 'Bearer ' + SUPABASE_ANON_KEY;

  let res;
  try {
    const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined;
    res = await fetch(`${SUPABASE_URL}/functions/v1/${fn}`, { method: 'POST', headers, body: JSON.stringify(body || {}), signal });
  } catch (error) {
    return { ok: false, problem: typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'unreachable', error };
  }
  const text = await res.text().catch(() => '');
  let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  const ours = data && typeof data.status === 'string';      // LockLeaf's handlers always answer with a status field
  if (res.ok) return { ok: true, status: res.status, data };
  const platformMsg = String(data?.message || data?.msg || data?.code || text || '');
  if (!ours) {
    if (res.status === 404) return { ok: false, status: 404, problem: 'not_deployed', data };
    if (res.status === 401 || res.status === 403) return { ok: false, status: res.status, problem: 'jwt_rejected', data, message: platformMsg };
    if (/BOOT_ERROR|WORKER_ERROR|failed to start/i.test(platformMsg) || res.status >= 500) return { ok: false, status: res.status, problem: 'boot_error', data, message: platformMsg };
    return { ok: false, status: res.status, problem: 'unexpected', data };
  }
  if (data.status === 'unauthorized') return { ok: false, status: res.status, problem: 'session', data };
  if (data.status === 'misconfigured') return { ok: false, status: res.status, problem: 'misconfigured', data };
  return { ok: false, status: res.status, data };       // retry / bad_request / error: the caller reads data.status
}

// Checks both functions end to end. Used by Settings → Sharing services.
export async function checkSharingServices() {
  const [share, transfer] = await Promise.all([
    callFunction('share-access', { action: 'health' }, { timeoutMs: 20000 }),
    callFunction('transfer-accept', { action: 'health' }, { user: true, timeoutMs: 20000 })]);
  const view = (r, fn) => r.ok && r.data?.status === 'ready'
    ? { fn, ok: true, text: 'Working', detail: r.data.key_source ? `Uses ${r.data.key_source}.` : '' }
    : { fn, ok: false, text: 'Not working', detail: r.problem ? problemMessage(r, fn) : r.data?.error || `Unexpected answer (HTTP ${r.status || '?'}).` };
  return [view(transfer, 'transfer-accept'), view(share, 'share-access')];
}
