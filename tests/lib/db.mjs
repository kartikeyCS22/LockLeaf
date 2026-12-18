// Database helpers for the local LockLeaf/Supabase test stack.
import { STACK, APP } from './paths.mjs';
import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
pg.types.setTypeParser(20, v => Number(v)); // bigint -> number (sizes are < 2^53)
export const PROJECT = process.env.LOCKLEAF_DIR || APP;
export const DBNAME = process.env.LOCKLEAF_DB || 'lockleaf';
const base = { host: '127.0.0.1', port: 54322 };
export const pool = (user, database = DBNAME, max = 10) => new pg.Pool({ ...base, user, database, max });

export function readBaseSetup() {
  const md = fs.readFileSync(path.join(PROJECT, 'README.md'), 'utf8');
  const i = md.indexOf('## SQL setup'); const a = md.indexOf('```sql', i) + 6; const b = md.indexOf('```', a);
  return md.slice(a, b);
}
export const MIGRATIONS_OLD = ['003_grants.sql', '002_multiformat.sql', '004_atomic_quota.sql', '005_activity_audit.sql'];
export const MIGRATIONS_NEW = ['006_platform_core.sql', '007_security.sql', '008_document_workspace.sql', '009_transfers.sql', '010_vault_recovery.sql'];
const mig = f => fs.readFileSync(path.join(PROJECT, 'supabase/migrations', f), 'utf8');

export async function resetDatabase({ log = console.log, rerun = true } = {}) {
  const admin = new pg.Client({ ...base, user: 'supabase_admin', database: 'postgres' }); await admin.connect();
  await admin.query(`drop database if exists ${DBNAME} with (force)`); await admin.query(`create database ${DBNAME}`); await admin.end();
  const su = new pg.Client({ ...base, user: 'supabase_admin', database: DBNAME }); await su.connect();
  await su.query(fs.readFileSync(new URL('../shim/supabase_shim.sql', import.meta.url), 'utf8')); await su.end();
  const owner = new pg.Client({ ...base, user: 'postgres', database: DBNAME }); await owner.connect();
  const notices = []; owner.on('notice', n => notices.push(n.message));
  const run = async (label, sql) => { const t = Date.now(); try { await owner.query(sql); log(`  applied ${label} (${Date.now() - t} ms)`); } catch (e) { e.message = `${label}: ${e.message}${e.position ? ' @' + e.position : ''}${e.where ? ' | ' + e.where : ''}`; throw e; } };
  await run('README SQL setup (2.x base schema)', readBaseSetup());
  for (const f of MIGRATIONS_OLD) await run(f, mig(f));
  for (const f of MIGRATIONS_NEW) await run(f, mig(f));
  if (rerun) for (const f of MIGRATIONS_NEW) await run(f + ' (re-run)', mig(f));
  await owner.end();
  return notices;
}

// ---------------------------------------------------------------- identities
const adminPool = () => (adminPool.p ||= pool('supabase_admin', DBNAME, 4));
export async function createUser(email, fullName = null, { confirmed = true } = {}) {
  const { rows } = await adminPool().query(
    `insert into auth.users (email, encrypted_password, email_confirmed_at, raw_user_meta_data)
     values ($1, extensions.crypt('Passw0rd!x', extensions.gen_salt('bf', 4)), $2, $3) returning id`,
    [email, confirmed ? new Date() : null, fullName ? { full_name: fullName } : {}]);
  const id = rows[0].id; const sid = await createSession(id);
  return { id, email, sid, name: fullName };
}
export async function createSession(userId, ua = 'Mozilla/5.0 test', ip = '203.0.113.10') {
  const sid = crypto.randomUUID();
  await adminPool().query(`insert into auth.sessions (id, user_id, created_at, updated_at, aal, user_agent, ip) values ($1,$2,now(),now(),'aal1',$3,$4)`, [sid, userId, ua, ip]);
  return sid;
}
export const admin = (sql, params) => adminPool().query(sql, params);

// ---------------------------------------------------------------- role-scoped execution (what PostgREST / Storage do)
const apiPool = () => (apiPool.p ||= pool('authenticator', DBNAME, 20));
export async function as(identity, sql, params = [], { headers, claims: extra } = {}) {
  const c = await apiPool().connect();
  try {
    await c.query('begin');
    const role = identity === 'anon' ? 'anon' : identity === 'service' ? 'service_role' : 'authenticated';
    const claims = identity === 'anon' ? { role: 'anon' } : identity === 'service' ? { role: 'service_role' }
      : { sub: identity.id, role: 'authenticated', email: identity.email, session_id: identity.sid, aud: 'authenticated', amr: [{ method: 'password', timestamp: Math.floor(Date.now() / 1000) - 3600 }], ...(extra || {}) };
    await c.query(`select set_config('role', $1, true), set_config('request.jwt.claims', $2, true), set_config('request.headers', $3, true), set_config('search_path', 'public, extensions', true)`,
      [role, JSON.stringify(claims), JSON.stringify(headers || { 'x-forwarded-for': '198.51.100.7', 'user-agent': 'LockLeafTest/1.0' })]);
    const r = await c.query(sql, params); await c.query('commit'); return r;
  } catch (e) { await c.query('rollback').catch(() => {}); throw e; } finally { c.release(); }
}
export const rows = async (...a) => (await as(...a)).rows;
export const one = async (...a) => (await as(...a)).rows[0];
// Put an object row the way the Storage API does (RLS-checked as that identity).
export async function putObject(identity, name, size, mimetype = 'application/pdf') {
  const owner = identity === 'service' ? null : identity.id;
  await as(identity, `insert into storage.objects (bucket_id, name, owner, owner_id, metadata) values ('vault-documents', $1, $2, $3, $4)`,
    [name, owner, owner, { size, mimetype, eTag: '"x"' }]);
  return name;
}
export async function closeAll() { await adminPool.p?.end(); await apiPool.p?.end(); adminPool.p = apiPool.p = null; }
