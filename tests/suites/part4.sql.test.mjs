// LockLeaf Part 4 database tests: Private Vault recovery (migration 010).
// Runs against a fresh local database, as the real API roles with JWT claims (including "amr").
import { resetDatabase, createUser, as, rows, one, admin, closeAll } from '../lib/db.mjs';
import fs from 'node:fs';

const results = []; let current = '';
const section = s => { current = s; console.log(`\n## ${s}`); };
async function t(name, fn) {
  try { const evidence = await fn(); results.push({ section: current, name, status: 'PASS', evidence: evidence ?? '' }); console.log('PASS', name, evidence ? `— ${evidence}` : ''); }
  catch (e) { results.push({ section: current, name, status: 'FAIL', evidence: e.message }); console.log('FAIL', name, '—', e.message); }
}
const assert = (c, m) => { if (!c) throw new Error(m || 'assertion failed'); };
async function rejects(p, re) {
  try { await p; } catch (e) { if (re && !re.test(e.message + ' ' + (e.hint || '') + ' ' + (e.code || ''))) throw new Error(`unexpected error: ${e.message}`); return `rejected: ${e.message}`; }
  throw new Error('expected rejection, but it succeeded');
}
const now = () => Math.floor(Date.now() / 1000);
const viaEmail = (at = now() + 1) => ({ claims: { amr: [{ method: 'otp', timestamp: at }] } });
const viaMagic = (at = now() + 1) => ({ claims: { amr: [{ method: 'magiclink', timestamp: at }] } });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const B64 = n => Buffer.alloc(n, 7).toString('base64');
const vault = { it: 600000, salt: B64(16), wk: B64(48), iv: B64(12) };
const rk = (hint = 'AB12') => [B64(16), B64(48), B64(12), hint];

await resetDatabase({ log: () => {} });
const A = await createUser('asha.k@gmail.com', 'Asha Kumar'), B = await createUser('ben.r@gmail.com', 'Ben Rao');

section('Recovery key storage');
await t('a recovery key needs a vault first', () => rejects(as(A, `select set_vault_recovery_key($1,$2,$3,$4)`, rk()), /Set up the vault first|LL_VAULT/));
await t('recovery key saved through the function; browser can read its own row only', async () => {
  await as(A, `insert into vault_keys (user_id, iterations, salt, wrapped_key, wrap_iv) values ($1,$2,$3,$4,$5)`, [A.id, vault.it, vault.salt, vault.wk, vault.iv]);
  const r = await one(A, `select set_vault_recovery_key($1,$2,$3,$4) r`, rk('ab12')); assert(r.r.status === 'saved' && r.r.replaced === false, JSON.stringify(r));
  const mine = await rows(A, `select key_hint from vault_recovery_keys`); assert(mine.length === 1 && mine[0].key_hint === 'AB12', JSON.stringify(mine));
  const theirs = await rows(B, `select * from vault_recovery_keys`); assert(theirs.length === 0, 'B sees A');
  return 'hint stored upper-case; other accounts see nothing';
});
await t('browsers cannot write the recovery key table directly', async () => {
  await rejects(as(A, `update vault_recovery_keys set wrapped_key = $1`, [B64(48)]), /permission denied/);
  return rejects(as(B, `insert into vault_recovery_keys (user_id, salt, wrapped_key, wrap_iv) values ($1,$2,$3,$4)`, [B.id, B64(16), B64(48), B64(12)]), /permission denied/);
});
await t('recovery requests are invisible to browsers', () => rejects(as(A, `select * from vault_recovery_requests`), /permission denied/));
await t('anonymous visitors cannot call the recovery functions', () => rejects(as('anon', `select start_vault_recovery()`), /permission denied/));

section('E-mailed recovery link');
let req;
await t('a user without a recovery key is told so (no link is created)', async () => {
  await as(B, `insert into vault_keys (user_id, iterations, salt, wrapped_key, wrap_iv) values ($1,$2,$3,$4,$5)`, [B.id, vault.it, vault.salt, vault.wk, vault.iv]);
  const r = await one(B, `select start_vault_recovery() r`); assert(r.r.status === 'no_recovery_key', JSON.stringify(r.r));
  const n = await admin(`select count(*)::int c from vault_recovery_requests where user_id = $1`, [B.id]); assert(n.rows[0].c === 0); return r.r.status;
});
await t('start: one-time token returned once, only its SHA-256 stored, expires in 30 minutes', async () => {
  req = (await one(A, `select start_vault_recovery() r`)).r; assert(req.status === 'created' && req.token.length >= 40, JSON.stringify(req));
  const row = (await admin(`select token_hash, status, expires_at - created_at as ttl from vault_recovery_requests where id = $1`, [req.request_id])).rows[0];
  assert(row.token_hash !== req.token && /^[0-9a-f]{64}$/.test(row.token_hash) && row.status === 'pending', JSON.stringify(row));
  assert(row.ttl.minutes === 30, JSON.stringify(row.ttl)); return 'hash stored, TTL 30 min';
});
await t('a session from a password sign-in is not enough (e-mail link required)', async () => {
  const r = await one(A, `select check_vault_recovery($1,$2) r`, [req.request_id, req.token]); assert(r.r.status === 'email_required', JSON.stringify(r.r)); return r.r.status;
});
await t('an e-mail session from BEFORE the request does not count', async () => {
  const r = await one(A, `select check_vault_recovery($1,$2) r`, [req.request_id, req.token], viaEmail(now() - 600)); assert(r.r.status === 'email_required', JSON.stringify(r.r)); return r.r.status;
});
await t('a session created from the e-mail link after the request is accepted (otp and magiclink)', async () => {
  const r = await one(A, `select check_vault_recovery($1,$2) r`, [req.request_id, req.token], viaEmail()); assert(r.r.status === 'ready' && r.r.key_hint === 'AB12', JSON.stringify(r.r));
  const m = await one(A, `select check_vault_recovery($1,$2) r`, [req.request_id, req.token], viaMagic()); assert(m.r.status === 'ready'); return 'ready, hint AB12';
});
await t('wrong token, or another account\'s request, is invalid', async () => {
  const w = await one(A, `select check_vault_recovery($1,$2) r`, [req.request_id, req.token.slice(0, -2) + 'xx'], viaEmail()); assert(w.r.status === 'invalid');
  const o = await one(B, `select check_vault_recovery($1,$2) r`, [req.request_id, req.token], viaEmail()); assert(o.r.status === 'invalid'); return 'invalid ×2';
});
await t('complete: vault key re-wrapped, recovery key replaced, link used up, all in one step', async () => {
  const before = (await admin(`select key_version from vault_keys where user_id = $1`, [A.id])).rows[0].key_version;
  const newRk = { salt: B64(20), wrapped_key: B64(60), wrap_iv: B64(12), key_hint: 'ZZ99' };
  const r = await one(A, `select complete_vault_recovery($1,$2,$3,$4,$5,$6,$7) r`, [req.request_id, req.token, 600000, B64(18), B64(52), B64(12), newRk], viaEmail());
  assert(r.r.status === 'recovered', JSON.stringify(r.r));
  const vk = (await admin(`select key_version, salt, wrapped_key from vault_keys where user_id = $1`, [A.id])).rows[0];
  assert(vk.key_version === before + 1 && vk.salt === B64(18) && vk.wrapped_key === B64(52), JSON.stringify(vk));
  const k = (await admin(`select key_hint, wrapped_key from vault_recovery_keys where user_id = $1`, [A.id])).rows[0]; assert(k.key_hint === 'ZZ99' && k.wrapped_key === B64(60));
  const st = (await admin(`select status, used_at from vault_recovery_requests where id = $1`, [req.request_id])).rows[0]; assert(st.status === 'used' && st.used_at);
  return `key_version ${before} → ${vk.key_version}`;
});
await t('a used link cannot be used again', async () => {
  const r = await one(A, `select complete_vault_recovery($1,$2,$3,$4,$5,$6,$7) r`, [req.request_id, req.token, 600000, B64(18), B64(52), B64(12), null], viaEmail()); assert(r.r.status === 'used', JSON.stringify(r.r)); return r.r.status;
});
await t('security log and notification record the recovery', async () => {
  const ev = await rows(A, `select event_type from security_events where event_type like 'vault_recover%' order by created_at`); assert(ev.map(e => e.event_type).join() === 'vault_recovery_key_created,vault_recovery_requested,vault_recovered', ev.map(e => e.event_type).join());
  const nt = await rows(A, `select kind from notifications where kind = 'vault_recovered'`); assert(nt.length === 1); return ev.map(e => e.event_type).join(', ');
});
await t('an expired link is refused and marked expired', async () => {
  await sleep(1100);
  const r = (await one(A, `select start_vault_recovery() r`)).r; await admin(`update vault_recovery_requests set expires_at = now() - interval '1 second' where id = $1`, [r.request_id]);
  const c = await one(A, `select complete_vault_recovery($1,$2,$3,$4,$5,$6,$7) r`, [r.request_id, r.token, 600000, B64(18), B64(52), B64(12), null], viaEmail(now() + 5)); assert(c.r.status === 'expired', JSON.stringify(c.r));
  const st = (await admin(`select status from vault_recovery_requests where id = $1`, [r.request_id])).rows[0].status; assert(st === 'expired'); return st;
});
await t('only the newest link works (requesting again supersedes the old one)', async () => {
  const r1 = (await one(A, `select start_vault_recovery() r`)).r, r2 = (await one(A, `select start_vault_recovery() r`)).r;
  const c1 = await one(A, `select check_vault_recovery($1,$2) r`, [r1.request_id, r1.token], viaEmail(now() + 5)); assert(c1.r.status === 'superseded', JSON.stringify(c1.r));
  const c2 = await one(A, `select check_vault_recovery($1,$2) r`, [r2.request_id, r2.token], viaEmail(now() + 5)); assert(c2.r.status === 'ready', JSON.stringify(c2.r)); return 'old → superseded, new → ready';
});
await t('setting a new recovery key cancels a waiting link', async () => {
  const r = (await one(A, `select start_vault_recovery() r`)).r; await as(A, `select set_vault_recovery_key($1,$2,$3,$4)`, rk('CD34'));
  const c = await one(A, `select check_vault_recovery($1,$2) r`, [r.request_id, r.token], viaEmail(now() + 5)); assert(c.r.status === 'superseded', JSON.stringify(c.r)); return c.r.status;
});
await t('recovery requests are rate limited (5 per hour)', async () => {
  const n = (await admin(`select count(*)::int c from rate_limit_hits where user_id = $1 and bucket = 'vault_recovery'`, [A.id])).rows[0].c;
  let last; for (let i = n; i < 6; i++) last = (await one(A, `select start_vault_recovery() r`)).r;
  assert(last.status === 'rate_limited', JSON.stringify(last)); return `${n} earlier, then rate_limited`;
});
await t('invalid key derivation settings are rejected', async () => {
  await admin(`delete from rate_limit_hits where user_id = $1`, [B.id]);
  await as(B, `select set_vault_recovery_key($1,$2,$3,$4)`, rk('EF56')); const r = (await one(B, `select start_vault_recovery() r`)).r;
  return rejects(as(B, `select complete_vault_recovery($1,$2,$3,$4,$5,$6,$7)`, [r.request_id, r.token, 10, B64(18), B64(52), B64(12), null], viaEmail(now() + 5)), /derivation/);
});

const pass = results.filter(r => r.status === 'PASS').length, fail = results.filter(r => r.status === 'FAIL').length;
console.log(`\n${pass} passed, ${fail} failed, ${results.length} total`);
fs.mkdirSync(new URL('../reports/', import.meta.url), { recursive: true });
fs.writeFileSync(new URL('../reports/part4-sql-results.json', import.meta.url), JSON.stringify(results, null, 1));
await closeAll(); process.exit(fail ? 1 : 0);
