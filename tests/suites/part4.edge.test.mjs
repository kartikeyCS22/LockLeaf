// LockLeaf Part 4: Edge Function key handling, health checks and the exact headers the platform accepts.
// Needs the gateway running (any KEY_MODE). Pure checks run without it.
import { APP } from '../lib/paths.mjs';
import { createClient } from '@supabase/supabase-js';
import fs from 'node:fs';
import path from 'node:path';
const core = await import(path.join(APP, 'supabase/functions/_shared/transfer-accept-core.js'));
const share = await import(path.join(APP, 'supabase/functions/_shared/share-access-core.js'));
const BASE = 'http://127.0.0.1:54321';
const KEY = (await (await fetch(BASE + '/js/config.js')).text()).match(/SUPABASE_ANON_KEY = '([^']+)'/)[1];
const results = []; const t = async (name, fn) => { try { const ev = await fn(); results.push({ section: 'Part 4 Edge', name, status: 'PASS', evidence: ev || '' }); console.log('PASS', name, ev ? '— ' + ev : ''); } catch (e) { results.push({ section: 'Part 4 Edge', name, status: 'FAIL', evidence: e.message }); console.log('FAIL', name, '—', e.message); } };
const ok = (c, m) => { if (!c) throw new Error(m || 'assertion failed'); };
const env = o => n => o[n];
const post = (fn, body, headers = {}) => fetch(`${BASE}/functions/v1/${fn}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }).then(async r => ({ status: r.status, body: await r.json().catch(() => null) }));

await t('service key: SUPABASE_SECRET_KEYS (new API keys) is preferred over the legacy key', async () => {
  const r = core.resolveServiceKey(env({ SUPABASE_SECRET_KEYS: JSON.stringify({ default: 'sb_secret_new' }), SUPABASE_SERVICE_ROLE_KEY: 'eyJlegacy' }));
  ok(r.key === 'sb_secret_new' && r.source === 'SUPABASE_SECRET_KEYS', JSON.stringify(r)); return r.source;
});
await t('service key: falls back to SUPABASE_SERVICE_ROLE_KEY, then to none', async () => {
  const a = core.resolveServiceKey(env({ SUPABASE_SECRET_KEYS: 'not json', SUPABASE_SERVICE_ROLE_KEY: 'eyJlegacy' })), b = core.resolveServiceKey(env({}));
  const c = core.resolveServiceKey(env({ SUPABASE_SECRET_KEYS: JSON.stringify({ ci: 'sb_secret_named' }) }));
  ok(a.key === 'eyJlegacy' && b === null && c.key === 'sb_secret_named'); return 'legacy; null; first named key';
});
await t('without a service key the functions answer "misconfigured" instead of failing to boot', async () => {
  const h1 = core.createTransferAcceptHandler({ admin: null }), h2 = share.createShareAccessHandler({ admin: null });
  const req = () => new Request('http://x/', { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } });
  const [r1, r2] = await Promise.all([h1(req()), h2(req())]); const [b1, b2] = await Promise.all([r1.json(), r2.json()]);
  ok(r1.status === 500 && b1.status === 'misconfigured' && b2.status === 'misconfigured' && r1.headers.get('access-control-allow-origin') === '*'); return `${b1.reason}, CORS headers present`;
});
await t('a refused service key is reported as such (not as an expired user session)', async () => {
  const bad = createClient(BASE, 'sb_secret_wrongKey0000000000000000000', { auth: { persistSession: false, autoRefreshToken: false } });
  const h = share.createShareAccessHandler({ admin: bad });
  const r = await h(new Request('http://x/', { method: 'POST', body: JSON.stringify({ action: 'health' }) })); const b = await r.json();
  ok(b.status === 'misconfigured' && b.reason === 'service_key_rejected', JSON.stringify(b)); return b.reason;
});
await t('CORS preflight allows the headers browsers send', async () => {
  const r = await core.createTransferAcceptHandler({ admin: null })(new Request('http://x/', { method: 'OPTIONS' }));
  const allow = r.headers.get('access-control-allow-headers'); ok(/authorization/.test(allow) && /apikey/.test(allow) && /content-type/.test(allow) && /x-client-info/.test(allow), allow); return allow;
});

// ---- through the local gateway (imitates the Edge Functions platform)
await t('share-access health check: ready', async () => { const r = await post('share-access', { action: 'health' }, { apikey: KEY }); ok(r.status === 200 && r.body.status === 'ready', JSON.stringify(r)); return r.body.key_source; });
await t('share-access with the project key on "apikey" only works for anonymous visitors', async () => {
  const r = await post('share-access', { token: 'x'.repeat(32), action: 'meta' }, { apikey: KEY }); ok(r.status === 200 && r.body.status === 'not_found', JSON.stringify(r)); return 'not_found (link unknown), as expected';
});
if (KEY.startsWith('sb_publishable_')) await t('root cause: a publishable key sent as "Authorization: Bearer" is refused by the platform', async () => {
  const r = await post('share-access', { token: 'x'.repeat(32), action: 'meta' }, { apikey: KEY, Authorization: 'Bearer ' + KEY });
  ok(r.status === 401 && /Invalid JWT/.test(r.body.message), JSON.stringify(r));
  const old = await createClient(BASE, KEY, { auth: { persistSession: false } }).functions.invoke('share-access', { body: { token: 'x'.repeat(32), action: 'meta' } });
  ok(old.error?.context?.status === 401, 'supabase-js invoke unexpectedly worked'); return '401 Invalid JWT, the same as supabase.functions.invoke from a visitor\'s browser';
});
await t('transfer-accept health check with a signed-in user: ready', async () => {
  const c = createClient(BASE, KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await c.auth.signInWithPassword({ email: 'ben.r@gmail.com', password: 'Passw0rd!x' }); if (error) throw error;
  const r = await post('transfer-accept', { action: 'health' }, { apikey: KEY, Authorization: 'Bearer ' + data.session.access_token }); ok(r.status === 200 && r.body.status === 'ready', JSON.stringify(r)); return r.body.key_source;
});
await t('transfer-accept without a user session: 401 with LockLeaf\'s own status (told apart from a platform refusal)', async () => {
  const r = await post('transfer-accept', { transfer_id: crypto.randomUUID() }, { apikey: KEY }); ok(r.status === 401 && r.body.status === 'unauthorized', JSON.stringify(r)); return r.body.status;
});
await t('a function that is not deployed returns 404 without a LockLeaf status', async () => {
  const r = await post('not-deployed', {}, { apikey: KEY }); ok(r.status === 404 && !r.body.status); return r.body.message;
});

const pass = results.filter(r => r.status === 'PASS').length, fail = results.length - pass;
console.log(`\n${pass}/${results.length} passed`);
fs.writeFileSync(new URL('../reports/part4-edge-results.json', import.meta.url), JSON.stringify(results, null, 1));
process.exit(fail ? 1 : 0);
