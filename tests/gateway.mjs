// Local stand-in for a hosted Supabase project, used only for testing LockLeaf.
//   /rest/v1      PostgREST-compatible subset (select/embed/filter/order/range/count, insert/upsert/update/delete, rpc)
//   /auth/v1      GoTrue-compatible subset (signup, password + refresh grants, user, logout scopes, recover)
//   /storage/v1   Storage API subset (upload, signed URLs, download, copy, remove) with RLS-checked object rows
//   /functions/v1 transfer-accept and share-access running the real shared Edge Function code
//   /realtime/v1  minimal Phoenix socket (join acks, heartbeats, postgres_changes for notifications/audit_logs)
// Every database statement runs as the caller's API role with request.jwt.claims set, so Postgres RLS
// and grants decide access exactly as they would behind PostgREST.
import { STACK, APP } from './lib/paths.mjs';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import pg from 'pg';
import { WebSocketServer } from 'ws';
import { createClient } from '@supabase/supabase-js';

pg.types.setTypeParser(20, v => Number(v));
pg.types.setTypeParser(1700, v => Number(v));
const PORT = Number(process.env.PORT || 54321);
const DB = process.env.LOCKLEAF_DB || 'lockleaf';
const APP_DIR = process.env.APP_DIR || APP;
const DATA_DIR = process.env.DATA_DIR || STACK + '/storage-data';
const SECRET = 'local-test-jwt-secret-with-at-least-32-characters';
const BASE = `http://127.0.0.1:${PORT}`;
fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------------------------------------------------------------- JWT
const b64u = b => Buffer.from(b).toString('base64url');
export const signJwt = payload => { const h = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' })), p = b64u(JSON.stringify(payload)); return `${h}.${p}.${crypto.createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url')}`; };
function verifyJwt(t) {
  const [h, p, s] = String(t || '').split('.'); if (!s) return null;
  const want = crypto.createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url');
  if (want.length !== s.length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(s))) return null;
  const c = JSON.parse(Buffer.from(p, 'base64url').toString()); if (c.exp && c.exp < Date.now() / 1000) return { expired: true }; return c;
}
export const ANON_KEY = signJwt({ iss: 'supabase-local', role: 'anon', iat: 1700000000, exp: 4900000000 });
export const SERVICE_KEY = signJwt({ iss: 'supabase-local', role: 'service_role', iat: 1700000000, exp: 4900000000 });
// New-style API keys (not JWTs). KEY_MODE=publishable serves config.js with the publishable key, like a
// project that moved to publishable/secret keys. FUNCTIONS_VERIFY_JWT=1 imitates the legacy "Verify JWT" check.
export const PUBLISHABLE_KEY = 'sb_publishable_localTestKey000000000000', SECRET_KEY = 'sb_secret_localTestKey00000000000000000';
const KEY_MODE = process.env.KEY_MODE || 'legacy', VERIFY_JWT = process.env.FUNCTIONS_VERIFY_JWT === '1';
const API_KEYS = { [PUBLISHABLE_KEY]: { role: 'anon' }, [SECRET_KEY]: { role: 'service_role' } };

// ---------------------------------------------------------------- db
const apiPool = new pg.Pool({ host: '127.0.0.1', port: 54322, user: 'authenticator', database: DB, max: 30 });
const adminPool = new pg.Pool({ host: '127.0.0.1', port: 54322, user: 'supabase_admin', database: DB, max: 8 });
apiPool.on('error', e => console.warn('[gateway] idle api connection dropped:', e.message)); adminPool.on('error', e => console.warn('[gateway] idle admin connection dropped:', e.message));
const q = (s, p) => adminPool.query(s, p);

function roleOf(claims) { return claims?.role === 'service_role' ? 'service_role' : claims?.role === 'authenticated' ? 'authenticated' : 'anon'; }
async function withRole(claims, headers, fn) {
  const c = await apiPool.connect();
  try {
    await c.query('begin');
    await c.query(`select set_config('role',$1,true), set_config('request.jwt.claims',$2,true), set_config('request.headers',$3,true), set_config('search_path','public, extensions',true)`,
      [roleOf(claims), JSON.stringify(claims || { role: 'anon' }), JSON.stringify(headers || {})]);
    const out = await fn(c); await c.query('commit'); return out;
  } catch (e) { await c.query('rollback').catch(() => {}); throw e; } finally { c.release(); }
}

// ---------------------------------------------------------------- catalog
let CAT = null;
async function catalog() {
  if (CAT) return CAT;
  const cols = await q(`select c.relname t, a.attname n, format_type(a.atttypid, a.atttypmod) ty, a.attnum
    from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace s on s.oid = c.relnamespace
    where s.nspname = 'public' and c.relkind in ('r','v') and a.attnum > 0 and not a.attisdropped order by c.relname, a.attnum`);
  const fks = await q(`select con.conname, c.relname t, a.attname col, rc.relname rt, ra.attname rcol
    from pg_constraint con join pg_class c on c.oid = con.conrelid join pg_namespace s on s.oid = c.relnamespace
    join pg_class rc on rc.oid = con.confrelid join pg_namespace rs on rs.oid = rc.relnamespace
    join pg_attribute a on a.attrelid = con.conrelid and a.attnum = con.conkey[1]
    join pg_attribute ra on ra.attrelid = con.confrelid and ra.attnum = con.confkey[1]
    where con.contype = 'f' and s.nspname = 'public' and rs.nspname = 'public' and array_length(con.conkey,1) = 1`);
  const fns = await q(`select p.proname n, p.proretset rs, format_type(p.prorettype, null) rt, t.typtype tt, rc.relname rel,
      coalesce(p.proargnames, '{}') an, coalesce(p.proargmodes::text[], '{}') am,
      array(select format_type(x, null) from unnest(p.proargtypes) x) aty, p.pronargs na
    from pg_proc p join pg_namespace s on s.oid = p.pronamespace join pg_type t on t.oid = p.prorettype
    left join pg_class rc on rc.oid = t.typrelid where s.nspname = 'public'`);
  const tables = {};
  for (const r of cols.rows) (tables[r.t] ||= { cols: [], types: {} }).cols.push(r.n), tables[r.t].types[r.n] = r.ty;
  const functions = {};
  for (const f of fns.rows) {
    const inArgs = f.an.slice(0, f.na).map((n, i) => ({ name: n, type: f.aty[i] }));
    (functions[f.n] ||= []).push({ retset: f.rs, rettype: f.rt, composite: f.tt === 'c', rel: f.rel, args: inArgs,
      tableReturn: f.am.includes('t') ? f.an.filter((_, i) => f.am[i] === 't') : null });
  }
  CAT = { tables, fks: fks.rows, functions }; return CAT;
}
const ID = /^[A-Za-z_][A-Za-z0-9_]*$/;
const qi = n => { if (!ID.test(n)) throw httpErr(400, 'PGRST100', `Invalid identifier: ${n}`); return `"${n}"`; };
const httpErr = (status, code, message, details = null, hint = null) => Object.assign(new Error(message), { status, code, details, hint, pgrst: true });

// ---------------------------------------------------------------- select parser
function splitTop(s, sep = ',') { const out = []; let d = 0, cur = '', qd = false; for (const ch of s) { if (ch === '"') qd = !qd; if (!qd && ch === '(') d++; if (!qd && ch === ')') d--; if (!qd && d === 0 && ch === sep) { out.push(cur); cur = ''; } else cur += ch; } if (cur !== '') out.push(cur); return out; }
function parseSelect(s) {
  return splitTop(s.replace(/\s+/g, '')).filter(Boolean).map(item => {
    const m = item.match(/^(?:([A-Za-z_][A-Za-z0-9_]*):)?([A-Za-z_][A-Za-z0-9_]*|\*)(?:!([A-Za-z_][A-Za-z0-9_]*))?(?:\((.*)\))?(?:::([a-z]+))?$/s);
    if (!m) throw httpErr(400, 'PGRST100', `Could not parse select item: ${item}`);
    const [, alias, name, hint, children, cast] = m;
    if (children !== undefined) return { type: 'embed', alias: alias || name, name, hint, inner: hint === 'inner', children: parseSelect(children || '*') };
    return { type: 'col', alias: alias || name, name, cast };
  });
}
function relationship(cat, parent, child, hint) {
  const hintOk = fk => !hint || hint === 'inner' || hint === 'left' || hint === fk.col || hint === fk.conname;
  const o2m = cat.fks.filter(f => f.t === child && f.rt === parent && hintOk(f));
  const m2o = cat.fks.filter(f => f.t === parent && f.rt === child && hintOk(f));
  if (o2m.length + m2o.length > 1) throw httpErr(300, 'PGRST201', `Could not embed because more than one relationship was found for '${parent}' and '${child}'`);
  if (o2m.length) return { kind: 'o2m', childCol: o2m[0].col, parentCol: o2m[0].rcol };
  if (m2o.length) return { kind: 'm2o', childCol: m2o[0].rcol, parentCol: m2o[0].col };
  throw httpErr(400, 'PGRST200', `Could not find a relationship between '${parent}' and '${child}'`);
}
let aliasN = 0;
function selectList(cat, table, alias, ast, ctx) {
  const parts = [];
  for (const it of ast) {
    if (it.type === 'col') {
      if (it.name === '*') { const t = cat.tables[table]; if (!t) parts.push(`${alias}.*`); else for (const c of t.cols) parts.push(`${alias}.${qi(c)} as ${qi(c)}`); }
      else parts.push(`${alias}.${qi(it.name)}${it.cast ? '::' + it.cast : ''} as ${qi(it.alias)}`);
    } else parts.push(`${embedExpr(cat, table, alias, it, ctx)} as ${qi(it.alias)}`);
  }
  return parts.length ? parts : [`${alias}.*`];
}
function jsonObj(cat, table, alias, ast, ctx) {
  const pairs = [];
  for (const it of ast) {
    if (it.type === 'col') {
      if (it.name === '*') for (const c of cat.tables[table].cols) pairs.push(`'${c}', ${alias}.${qi(c)}`);
      else pairs.push(`'${it.alias}', ${alias}.${qi(it.name)}`);
    } else pairs.push(`'${it.alias}', ${embedExpr(cat, table, alias, it, ctx)}`);
  }
  return `json_build_object(${pairs.join(', ')})`;
}
function embedExpr(cat, parent, palias, it, ctx) {
  const child = it.name; if (!cat.tables[child]) throw httpErr(400, 'PGRST200', `Unknown embedded resource ${child}`);
  const rel = relationship(cat, parent, child, it.hint), a = `"_e${++aliasN}"`;
  const obj = jsonObj(cat, child, a, it.children, ctx);
  let join = `${a}.${qi(rel.childCol)} = ${palias}.${qi(rel.parentCol)}`;
  for (const [col, op] of (ctx.embedFilters?.[it.alias] || ctx.embedFilters?.[child] || [])) join += ` and ${cond(col, op, a, ctx.params)}`;
  if (it.inner) ctx.inner.push(`exists (select 1 from public.${qi(child)} ${a} where ${join})`);
  return rel.kind === 'o2m' ? `coalesce((select json_agg(${obj}) from public.${qi(child)} ${a} where ${join}), '[]'::json)`
                            : `(select ${obj} from public.${qi(child)} ${a} where ${join})`;
}

// ---------------------------------------------------------------- filters
function parseList(v) { const inner = v.replace(/^\(/, '').replace(/\)$/, ''); return splitTop(inner).map(x => x.replace(/^"(.*)"$/, '$1')); }
function cond(col, opExpr, alias, params) {
  let neg = false; let [op, ...rest] = opExpr.split('.'); let val = rest.join('.');
  if (op === 'not') { neg = true; [op, ...rest] = val.split('.'); val = rest.join('.'); }
  const jp = col.match(/^([A-Za-z_][A-Za-z0-9_]*)->>([A-Za-z_][A-Za-z0-9_]*)$/);
  const c = jp ? `(${alias}.${qi(jp[1])}->>'${jp[2]}')` : `${alias}.${qi(col)}`; const P = v => { params.push(v); return `$${params.length}`; };
  let sql;
  switch (op) {
    case 'eq': sql = `${c} = ${P(val)}`; break; case 'neq': sql = `${c} <> ${P(val)}`; break;
    case 'gt': sql = `${c} > ${P(val)}`; break; case 'gte': sql = `${c} >= ${P(val)}`; break;
    case 'lt': sql = `${c} < ${P(val)}`; break; case 'lte': sql = `${c} <= ${P(val)}`; break;
    case 'like': sql = `${c}::text like ${P(val.replace(/\*/g, '%'))}`; break;
    case 'ilike': sql = `${c}::text ilike ${P(val.replace(/\*/g, '%'))}`; break;
    case 'is': sql = val === 'null' ? `${c} is null` : val === 'true' ? `${c} is true` : val === 'false' ? `${c} is false` : (() => { throw httpErr(400, 'PGRST100', 'bad is'); })(); break;
    case 'in': { const l = parseList(val); sql = l.length ? `${c} in (${l.map(P).join(',')})` : 'false'; break; }
    case 'cs': sql = `${c} @> ${P(val)}`; break; case 'cd': sql = `${c} <@ ${P(val)}`; break; case 'ov': sql = `${c} && ${P(val)}`; break;
    default: throw httpErr(400, 'PGRST100', `Unsupported operator ${op}`);
  }
  return neg ? `not (${sql})` : sql;
}
function logic(expr, joiner, alias, params) {
  const items = splitTop(expr.replace(/^\(/, '').replace(/\)$/, ''));
  return '(' + items.map(it => {
    const m = it.match(/^(not\.)?(and|or)(\(.*\))$/s); if (m) { const s = logic(m[3], m[2] === 'and' ? ' and ' : ' or ', alias, params); return m[1] ? `not ${s}` : s; }
    const i = it.indexOf('.'); return cond(it.slice(0, i), it.slice(i + 1), alias, params);
  }).join(joiner) + ')';
}
const RESERVED = new Set(['select', 'order', 'limit', 'offset', 'on_conflict', 'columns']);
function embedFiltersOf(sp) { const out = {}; for (const [k, v] of sp) { if (RESERVED.has(k) || !k.includes('.') || k.startsWith('not.')) continue; const i = k.indexOf('.'); (out[k.slice(0, i)] ||= []).push([k.slice(i + 1), v]); } return out; }
function whereFrom(sp, alias, params, ctx) {
  const w = [...(ctx?.inner || [])];
  for (const [k, v] of sp) {
    if (RESERVED.has(k)) continue;
    if (k.includes('.')) continue;   // embedded-resource filters are applied inside the embed
    if (k === 'or' || k === 'and') w.push(logic(v, k === 'or' ? ' or ' : ' and ', alias, params));
    else if (k === 'not.or' || k === 'not.and') w.push('not ' + logic(v, k === 'not.or' ? ' or ' : ' and ', alias, params));
    else w.push(cond(k, v, alias, params));
  }
  return w.length ? ' where ' + w.join(' and ') : '';
}
function orderFrom(sp, alias) {
  const o = sp.get('order'); if (!o) return '';
  return ' order by ' + o.split(',').map(p => { const [c, ...m] = p.split('.'); return `${alias}.${qi(c)}${m.includes('desc') ? ' desc' : ' asc'}${m.includes('nullsfirst') ? ' nulls first' : m.includes('nullslast') ? ' nulls last' : ''}`; }).join(', ');
}
function limitFrom(sp) { const l = sp.get('limit'), o = sp.get('offset'); return (l ? ` limit ${parseInt(l, 10)}` : '') + (o ? ` offset ${parseInt(o, 10)}` : ''); }

// ---------------------------------------------------------------- REST handler
function prefer(h) { const p = h['prefer'] || ''; return { count: /count=exact/.test(p), rep: /return=representation/.test(p), merge: /resolution=merge-duplicates/.test(p), ignore: /resolution=ignore-duplicates/.test(p) }; }
const castFor = (ty) => ty;
async function rest(req, res, url, claims, headers, body) {
  const cat = await catalog(); const sp = url.searchParams; const pf = prefer(req.headers);
  const parts = url.pathname.replace(/^\/rest\/v1\/?/, '').split('/');
  const single = /vnd\.pgrst\.object/.test(req.headers.accept || '');
  const reply = (rowsOut, total, status = 200) => {
    const h = { 'Content-Type': 'application/json' };
    if (total !== undefined) { const off = parseInt(sp.get('offset') || '0', 10); const n = Array.isArray(rowsOut) ? rowsOut.length : 0; h['Content-Range'] = n ? `${off}-${off + n - 1}/${total}` : `*/${total}`; }
    if (single) {
      if (!Array.isArray(rowsOut)) return send(res, status, rowsOut, h);
      if (rowsOut.length !== 1) return send(res, 406, { code: 'PGRST116', details: `The result contains ${rowsOut.length} rows`, hint: null, message: 'JSON object requested, multiple (or no) rows returned' });
      return send(res, status, rowsOut[0], h);
    }
    if (req.method === 'HEAD') { res.writeHead(status, h); return res.end(); }
    return send(res, status, rowsOut, h);
  };
  aliasN = 0;
  if (parts[0] === 'rpc') {
    const name = parts[1]; const args = req.method === 'GET' || req.method === 'HEAD' ? Object.fromEntries([...sp].filter(([k]) => !RESERVED.has(k) && !k.includes('.'))) : (body || {});
    const cands = cat.functions[name] || []; const keys = Object.keys(args);
    const fn = cands.find(f => keys.every(k => f.args.some(a => a.name === k))) || cands[0];
    if (!fn) throw httpErr(404, 'PGRST202', `Could not find the function public.${name}`);
    const params = []; const argSql = keys.map(k => { const a = fn.args.find(x => x.name === k); let v = args[k]; if (/json/.test(a.type) && v !== null) v = JSON.stringify(v); params.push(v); return `${qi(k)} := $${params.length}::${a.type}`; }).join(', ');
    const call = `public.${qi(name)}(${argSql})`;
    return withRole(claims, headers, async c => {
      if (!fn.retset) { const r = await c.query(`select ${call} as v`, params); return send(res, 200, r.rows[0].v ?? null); }
      const isRow = fn.composite || fn.tableReturn; const A = '"_t"';
      if (!isRow) { const r = await c.query(`select v from ${call} as v`, params); return send(res, 200, r.rows.map(x => x.v)); }
      const filterSp = new URLSearchParams([...sp].filter(([k]) => req.method !== 'GET' || !keys.includes(k)));
      const ctx = { inner: [], params, embedFilters: embedFiltersOf(sp) }; const table = fn.rel;
      const sel = selectList(cat, table, A, parseSelect(sp.get('select') || '*'), ctx).join(', ');
      const where = whereFrom(filterSp, A, params, ctx); const base = `from ${call} as ${A}${where}`;
      const r = await c.query(`select ${sel} ${base}${orderFrom(sp, A)}${limitFrom(sp)}`, params);
      const total = pf.count ? (await c.query(`select count(*)::int n ${base}`, params)).rows[0].n : undefined;
      return reply(r.rows, total);
    });
  }
  const table = parts[0]; if (!cat.tables[table]) throw httpErr(404, '42P01', `relation "public.${table}" does not exist`);
  const T = `public.${qi(table)}`, A = '"_t"', types = cat.tables[table].types;
  return withRole(claims, headers, async c => {
    const params = [];
    if (req.method === 'GET' || req.method === 'HEAD') {
      const ctx = { inner: [], params, embedFilters: embedFiltersOf(sp) };
      const sel = selectList(cat, table, A, parseSelect(sp.get('select') || '*'), ctx).join(', ');
      const where = whereFrom(sp, A, params, ctx);
      const r = req.method === 'HEAD' ? { rows: [] } : await c.query(`select ${sel} from ${T} ${A}${where}${orderFrom(sp, A)}${limitFrom(sp)}`, params);
      const total = pf.count ? (await c.query(`select count(*)::int n from ${T} ${A}${where}`, params)).rows[0].n : undefined;
      return reply(r.rows, total);
    }
    const ret = async (cte) => {
      const ctx = { inner: [] }; const sel = selectList(cat, table, A, parseSelect(sp.get('select') || '*'), ctx).join(', ');
      const r = await c.query(`with "_w" as (${cte}) select ${sel} from "_w" ${A}`, params);
      return reply(pf.rep ? r.rows : [], undefined, req.method === 'POST' ? 201 : 200);
    };
    if (req.method === 'POST') {
      const rowsIn = Array.isArray(body) ? body : [body]; const colset = sp.get('columns') ? sp.get('columns').split(',').map(c => c.replace(/^"|"$/g, '')) : [...new Set(rowsIn.flatMap(o => Object.keys(o)))];
      for (const k of colset) if (!types[k]) throw httpErr(400, 'PGRST204', `Could not find the '${k}' column of '${table}'`);
      params.push(JSON.stringify(rowsIn));
      const def = colset.map(k => `${qi(k)} ${types[k]}`).join(', ');
      let sql = `insert into ${T} (${colset.map(qi).join(',')}) select ${colset.map(qi).join(',')} from json_to_recordset($1::json) as x(${def})`;
      if (pf.merge || pf.ignore) { const oc = (sp.get('on_conflict') || 'id').split(',').map(qi).join(','); sql += pf.ignore ? ` on conflict (${oc}) do nothing` : ` on conflict (${oc}) do update set ${colset.map(k => `${qi(k)} = excluded.${qi(k)}`).join(', ')}`; }
      return ret(`${sql} returning *`);
    }
    if (req.method === 'PATCH') {
      const sets = Object.entries(body || {}).map(([k, v]) => { if (!types[k]) throw httpErr(400, 'PGRST204', `Could not find the '${k}' column of '${table}'`); params.push(v === null ? null : (typeof v === 'object' && !Array.isArray(v)) || /json/.test(types[k]) ? JSON.stringify(v) : v); return `${qi(k)} = $${params.length}::${types[k]}`; });
      const where = whereFrom(sp, A, params, null);
      return ret(`update ${T} ${A} set ${sets.join(', ')}${where} returning ${A}.*`);
    }
    if (req.method === 'DELETE') { const where = whereFrom(sp, A, params, null); return ret(`delete from ${T} ${A}${where} returning ${A}.*`); }
    throw httpErr(405, 'PGRST000', 'Method not allowed');
  });
}

// ---------------------------------------------------------------- auth (GoTrue subset)
const userJson = u => ({ id: u.id, aud: 'authenticated', role: 'authenticated', email: u.email, email_confirmed_at: u.email_confirmed_at, confirmed_at: u.email_confirmed_at, phone: '',
  last_sign_in_at: u.last_sign_in_at, app_metadata: { provider: 'email', providers: ['email'] }, user_metadata: u.raw_user_meta_data || {}, identities: [], created_at: u.created_at, updated_at: u.updated_at, is_anonymous: false });
const sessionAmr = new Map();
export const mailbox = [];
const otpTokens = new Map();
async function issueSession(u, sid, req, method = null) {
  const now = Math.floor(Date.now() / 1000), exp = now + 3600;
  if (method) sessionAmr.set(sid, [{ method, timestamp: now }]);
  const amr = sessionAmr.get(sid) || [{ method: 'password', timestamp: now }];
  const access = signJwt({ aud: 'authenticated', exp, iat: now, iss: `${BASE}/auth/v1`, sub: u.id, email: u.email, phone: '', app_metadata: { provider: 'email', providers: ['email'] }, user_metadata: u.raw_user_meta_data || {}, role: 'authenticated', aal: 'aal1', amr, session_id: sid, is_anonymous: false });
  const refresh = crypto.randomBytes(24).toString('base64url');
  await q(`insert into auth.refresh_tokens (token, user_id, session_id, revoked, created_at, updated_at) values ($1,$2,$3,false,now(),now())`, [refresh, u.id, sid]);
  return { access_token: access, token_type: 'bearer', expires_in: 3600, expires_at: exp, refresh_token: refresh, user: userJson(u) };
}
const authErr = (res, status, code, msg) => send(res, status, { code: status, error_code: code, msg, error: code, error_description: msg });
async function auth(req, res, url, body, claims) {
  const p = url.pathname.replace('/auth/v1', '');
  const ua = req.headers['user-agent'] || null, ip = (req.headers['x-forwarded-for'] || '127.0.0.1').split(',')[0];
  if (p === '/signup' && req.method === 'POST') {
    const ex = await q(`select id from auth.users where lower(email) = lower($1)`, [body.email]);
    if (ex.rows.length) return send(res, 200, { id: ex.rows[0].id, aud: 'authenticated', role: '', email: body.email, identities: [], user_metadata: {} });
    const r = await q(`insert into auth.users (email, encrypted_password, raw_user_meta_data, email_confirmed_at) values (lower($1), extensions.crypt($2, extensions.gen_salt('bf', 6)), $3, $4) returning *`,
      [body.email, body.password, body.data || {}, process.env.AUTOCONFIRM === '0' ? null : new Date()]);
    return send(res, 200, { ...userJson(r.rows[0]), identities: [{ id: r.rows[0].id, provider: 'email' }] });
  }
  if (p === '/token') {
    const grant = url.searchParams.get('grant_type');
    if (grant === 'password') {
      const r = await q(`select * from auth.users where lower(email) = lower($1) and encrypted_password = extensions.crypt($2, encrypted_password)`, [body.email, body.password]);
      const u = r.rows[0]; if (!u) return authErr(res, 400, 'invalid_credentials', 'Invalid login credentials');
      if (!u.email_confirmed_at) return authErr(res, 400, 'email_not_confirmed', 'Email not confirmed');
      const sid = crypto.randomUUID();
      await q(`insert into auth.sessions (id, user_id, created_at, updated_at, aal, user_agent, ip) values ($1,$2,now(),now(),'aal1',$3,$4)`, [sid, u.id, ua, ip]);
      await q(`update auth.users set last_sign_in_at = now() where id = $1`, [u.id]);
      return send(res, 200, await issueSession({ ...u, last_sign_in_at: new Date() }, sid, req, 'password'));
    }
    if (grant === 'refresh_token') {
      const r = await q(`select rt.*, s.id sid from auth.refresh_tokens rt join auth.sessions s on s.id = rt.session_id where rt.token = $1 and not rt.revoked`, [body.refresh_token]);
      if (!r.rows[0]) return authErr(res, 400, 'refresh_token_not_found', 'Invalid Refresh Token: Refresh Token Not Found');
      await q(`update auth.refresh_tokens set revoked = true where id = $1`, [r.rows[0].id]);
      await q(`update auth.sessions set refreshed_at = now(), updated_at = now() where id = $1`, [r.rows[0].sid]);
      const u = (await q(`select * from auth.users where id = $1`, [r.rows[0].user_id])).rows[0];
      return send(res, 200, await issueSession(u, r.rows[0].sid, req));
    }
    return authErr(res, 400, 'unsupported_grant_type', 'Unsupported grant');
  }
  if (p === '/recover' && req.method === 'POST') return send(res, 200, {});
  if (p === '/otp' && req.method === 'POST') {           // magic link e-mail ("sent" to the local mailbox)
    const u = (await q(`select * from auth.users where lower(email) = lower($1)`, [body.email || ''])).rows[0];
    if (!u) return body.create_user === false ? authErr(res, 422, 'otp_disabled', 'Signups not allowed for otp') : send(res, 200, {});
    const token = crypto.randomBytes(20).toString('hex'), redirect = url.searchParams.get('redirect_to') || BASE;
    otpTokens.set(token, { user: u.id, created: Date.now(), redirect });
    mailbox.push({ to: u.email, kind: 'magiclink', link: `${BASE}/auth/v1/verify?token=${token}&type=magiclink&redirect_to=${encodeURIComponent(redirect)}`, at: new Date().toISOString() });
    return send(res, 200, {});
  }
  if (p === '/verify' && req.method === 'GET') {
    const tok = otpTokens.get(url.searchParams.get('token') || ''); otpTokens.delete(url.searchParams.get('token') || '');
    const redirect = url.searchParams.get('redirect_to') || BASE;
    if (!tok || Date.now() - tok.created > 3600e3) { res.writeHead(303, { Location: redirect + '#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired' }); return res.end(); }
    const u = (await q(`select * from auth.users where id = $1`, [tok.user])).rows[0]; const sid = crypto.randomUUID();
    await q(`insert into auth.sessions (id, user_id, created_at, updated_at, aal, user_agent, ip) values ($1,$2,now(),now(),'aal1',$3,$4)`, [sid, u.id, ua, ip]);
    const s = await issueSession({ ...u, last_sign_in_at: new Date() }, sid, req, 'otp');
    res.writeHead(303, { Location: `${redirect}#access_token=${s.access_token}&expires_at=${s.expires_at}&expires_in=3600&refresh_token=${s.refresh_token}&token_type=bearer&type=magiclink` }); return res.end();
  }
  if (p === '/settings') return send(res, 200, { external: { email: true }, disable_signup: false, mailer_autoconfirm: true });
  // endpoints below need a user session
  if (!claims?.sub) return authErr(res, 401, 'no_authorization', 'This endpoint requires a valid Bearer token');
  if (claims.session_id) { const s = await q(`select 1 from auth.sessions where id = $1`, [claims.session_id]); if (!s.rows.length) return authErr(res, 403, 'session_not_found', 'Session from session_id claim in JWT does not exist'); }
  if (p === '/user' && req.method === 'GET') { const u = (await q(`select * from auth.users where id = $1`, [claims.sub])).rows[0]; return u ? send(res, 200, userJson(u)) : authErr(res, 404, 'user_not_found', 'User not found'); }
  if (p === '/user' && req.method === 'PUT') {
    if (body.password) await q(`update auth.users set encrypted_password = extensions.crypt($2, extensions.gen_salt('bf', 6)), updated_at = now() where id = $1`, [claims.sub, body.password]);
    if (body.data) await q(`update auth.users set raw_user_meta_data = coalesce(raw_user_meta_data,'{}'::jsonb) || $2::jsonb, updated_at = now() where id = $1`, [claims.sub, body.data]);
    const u = (await q(`select * from auth.users where id = $1`, [claims.sub])).rows[0]; return send(res, 200, userJson(u));
  }
  if (p === '/logout' && req.method === 'POST') {
    const scope = url.searchParams.get('scope') || 'global';
    if (scope === 'others') await q(`delete from auth.sessions where user_id = $1 and id <> $2`, [claims.sub, claims.session_id]);
    else if (scope === 'local') await q(`delete from auth.sessions where id = $1`, [claims.session_id]);
    else await q(`delete from auth.sessions where user_id = $1`, [claims.sub]);
    res.writeHead(204, cors()); return res.end();
  }
  return authErr(res, 404, 'not_found', 'Not found');
}

// ---------------------------------------------------------------- storage
export const faults = { copyFail: 0, corruptCopy: 0, removeFail: 0 };
const objFile = (bucket, name) => path.join(DATA_DIR, bucket, ...name.split('/'));
const storageErr = (res, status, error, message) => send(res, status, { statusCode: String(status), error, message });
async function storage(req, res, url, claims, headers, raw) {
  const p = decodeURIComponent(url.pathname.replace('/storage/v1', ''));
  const role = roleOf(claims);
  let m;
  if ((m = p.match(/^\/object\/sign\/([^/]+)\/(.+)$/)) && req.method === 'GET') {    // signed download
    const tok = verifyJwt(url.searchParams.get('token'));
    if (!tok || tok.expired || tok.url !== `${m[1]}/${m[2]}`) return storageErr(res, 400, 'InvalidJWT', tok?.expired ? 'jwt expired' : 'invalid signature');
    return serveObject(res, m[1], m[2], url.searchParams.get('download'));
  }
  if ((m = p.match(/^\/object\/sign\/([^/]+)\/(.+)$/)) && req.method === 'POST') {
    const body = JSON.parse(raw.toString() || '{}');
    const ok = await withRole(claims, headers, c => c.query(`select 1 from storage.objects where bucket_id = $1 and name = $2`, [m[1], m[2]]));
    if (!ok.rows.length) return storageErr(res, 400, 'not_found', 'Object not found');
    const token = signJwt({ url: `${m[1]}/${m[2]}`, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + Number(body.expiresIn || 60) });
    return send(res, 200, { signedURL: `/object/sign/${m[1]}/${m[2]}?token=${token}` });
  }
  if (p === '/object/copy' && req.method === 'POST') {
    const b = JSON.parse(raw.toString());
    try {
      const out = await withRole(claims, headers, async c => {
        const src = await c.query(`select metadata from storage.objects where bucket_id = $1 and name = $2`, [b.bucketId, b.sourceKey]);
        if (!src.rows.length) throw Object.assign(new Error('Object not found'), { st: 404 });
        if (faults.copyFail > 0) { faults.copyFail--; throw Object.assign(new Error('Injected copy failure'), { st: 500 }); }
        const owner = role === 'authenticated' ? claims.sub : null;
        await c.query(`insert into storage.objects (bucket_id, name, owner, owner_id, metadata) values ($1,$2,$3,$4,$5)`, [b.bucketId, b.destinationKey, owner, owner, src.rows[0].metadata]);
        const to = objFile(b.bucketId, b.destinationKey); fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(objFile(b.bucketId, b.sourceKey), to);
        if (faults.corruptCopy > 0) { faults.corruptCopy--; const buf = fs.readFileSync(to); buf[0] ^= 0xff; fs.writeFileSync(to, buf); }
        return { Key: `${b.bucketId}/${b.destinationKey}` };
      });
      return send(res, 200, out);
    } catch (e) {
      if (e.code === '23505') return storageErr(res, 409, 'Duplicate', 'The resource already exists');
      if (e.code === '42501' || /row-level security/.test(e.message)) return storageErr(res, 403, 'Unauthorized', 'new row violates row-level security policy');
      return storageErr(res, e.st || 400, 'Error', e.message);
    }
  }
  if ((m = p.match(/^\/object\/([^/]+)$/)) && req.method === 'DELETE') {
    const b = JSON.parse(raw.toString() || '{}');
    if (faults.removeFail > 0) { faults.removeFail--; return storageErr(res, 500, 'Error', 'Injected remove failure'); }
    const out = await withRole(claims, headers, async c => { await c.query(`select set_config('storage.allow_delete_query','true',true)`);
      return c.query(`delete from storage.objects where bucket_id = $1 and name = any($2) returning name, id, metadata`, [m[1], b.prefixes || []]); });
    for (const r of out.rows) fs.rmSync(objFile(m[1], r.name), { force: true });
    return send(res, 200, out.rows.map(r => ({ name: r.name, id: r.id, bucket_id: m[1], metadata: r.metadata })));
  }
  if ((m = p.match(/^\/object\/(?:authenticated\/)?([^/]+)\/(.+)$/)) && (req.method === 'GET' || req.method === 'HEAD')) {
    const ok = await withRole(claims, headers, c => c.query(`select 1 from storage.objects where bucket_id = $1 and name = $2`, [m[1], m[2]]));
    if (!ok.rows.length) return storageErr(res, 400, 'not_found', 'Object not found');
    return serveObject(res, m[1], m[2], null);
  }
  if ((m = p.match(/^\/object\/([^/]+)\/(.+)$/)) && (req.method === 'POST' || req.method === 'PUT')) {
    const bucket = (await q(`select * from storage.buckets where id = $1`, [m[1]])).rows[0];
    if (!bucket) return storageErr(res, 404, 'Bucket not found', 'Bucket not found');
    let bytes = raw, mime = req.headers['content-type'] || 'application/octet-stream';
    if (/multipart\/form-data/.test(mime)) { const part = parseMultipart(raw, mime); bytes = part.data; mime = part.type || 'application/octet-stream'; }
    if (bucket.file_size_limit && bytes.length > bucket.file_size_limit) return storageErr(res, 413, 'Payload too large', 'The object exceeded the maximum allowed size');
    const owner = role === 'authenticated' ? claims.sub : null;
    try {
      await withRole(claims, headers, c => c.query(`insert into storage.objects (bucket_id, name, owner, owner_id, metadata) values ($1,$2,$3,$4,$5)`,
        [m[1], m[2], owner, owner, { size: bytes.length, mimetype: mime, eTag: `"${crypto.createHash('md5').update(bytes).digest('hex')}"`, contentLength: bytes.length, lastModified: new Date().toISOString() }]));
    } catch (e) {
      if (e.code === '23505') return storageErr(res, 409, 'Duplicate', 'The resource already exists');
      if (e.code === '42501' || /row-level security/.test(e.message)) return storageErr(res, 403, 'Unauthorized', 'new row violates row-level security policy');
      throw e;
    }
    const f = objFile(m[1], m[2]); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, bytes);
    return send(res, 200, { Key: `${m[1]}/${m[2]}`, Id: crypto.randomUUID() });
  }
  return storageErr(res, 404, 'not_found', `Unsupported storage route ${req.method} ${p}`);
}
function parseMultipart(buf, ct) {
  const boundary = '--' + ct.split('boundary=')[1]; const s = buf.toString('latin1'); const parts = s.split(boundary).slice(1, -1);
  for (const part of parts) { const [head, ...rest] = part.split('\r\n\r\n'); if (!/filename=|name=""/.test(head) && /name="cacheControl"/.test(head)) continue;
    const body = rest.join('\r\n\r\n').replace(/\r\n$/, ''); const type = (head.match(/Content-Type:\s*([^\r\n]+)/i) || [])[1]; return { data: Buffer.from(body, 'latin1'), type }; }
  return { data: Buffer.alloc(0) };
}
async function serveObject(res, bucket, name, download) {
  const f = objFile(bucket, name); if (!fs.existsSync(f)) return storageErr(res, 404, 'not_found', 'Object not found');
  const meta = (await q(`select metadata from storage.objects where bucket_id = $1 and name = $2`, [bucket, name])).rows[0]?.metadata || {};
  const h = { ...cors(), 'Content-Type': meta.mimetype || 'application/octet-stream', 'Content-Length': fs.statSync(f).size };
  if (download !== null && download !== undefined) h['Content-Disposition'] = `attachment; filename="${encodeURIComponent(download || name.split('/').pop())}"`;
  res.writeHead(200, h); fs.createReadStream(f).pipe(res);
}

// ---------------------------------------------------------------- edge functions (real shared code)
const { createTransferAcceptHandler } = await import(path.join(APP_DIR, 'supabase/functions/_shared/transfer-accept-core.js'));
const { createShareAccessHandler } = await import(path.join(APP_DIR, 'supabase/functions/_shared/share-access-core.js'));
const svcClient = createClient(BASE, KEY_MODE === 'publishable' ? SECRET_KEY : SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
const keySource = KEY_MODE === 'publishable' ? 'SUPABASE_SECRET_KEYS' : 'SUPABASE_SERVICE_ROLE_KEY';
export const functionLog = [];
const FUNCTIONS = {
  'transfer-accept': createTransferAcceptHandler({ admin: svcClient, log: (...a) => functionLog.push(a.join(' ')), keySource }),
  'share-access': createShareAccessHandler({ admin: svcClient, keySource }),
};
async function functions(req, res, url, raw) {
  const name = url.pathname.split('/')[3]; const h = FUNCTIONS[name];
  if (!h) return send(res, 404, { code: 'NOT_FOUND', message: 'Requested function was not found' });
  // The platform parses any Bearer value as a JWT before the function runs: a publishable or secret key
  // sent as "Authorization: Bearer sb_…" is refused with "Invalid JWT" (Supabase docs, Migrating to new API keys).
  const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (bearer && !/^eyJ/.test(bearer)) return send(res, 401, { code: 401, message: 'Invalid JWT' });
  if (VERIFY_JWT) {
    if (!bearer) return send(res, 401, { code: 401, message: 'Missing authorization header' });
    const c = verifyJwt(bearer); if (!c || c.expired) return send(res, 401, { code: 401, message: 'Invalid JWT' });
  }
  const r = new Request(BASE + url.pathname, { method: req.method, headers: Object.entries(req.headers).filter(([k]) => k !== 'host' && k !== 'content-length'), body: ['GET', 'HEAD', 'OPTIONS'].includes(req.method) ? undefined : raw });
  const out = await h(r); const buf = Buffer.from(await out.arrayBuffer());
  res.writeHead(out.status, { ...cors(), ...Object.fromEntries(out.headers) }); res.end(buf);
}

// ---------------------------------------------------------------- static app (+ local config)
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png', '.woff2': 'font/woff2' };
function serveStatic(req, res, url) {
  let p = path.normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, ''); if (p === '/') p = '/index.html';
  const f = path.join(APP_DIR, p); if (!f.startsWith(APP_DIR) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('Not found'); }
  let body = fs.readFileSync(f);
  if (p === '/js/config.js') body = Buffer.from(body.toString().replace(/export const SUPABASE_URL = '[^']*'/, `export const SUPABASE_URL = '${BASE}'`).replace(/export const SUPABASE_ANON_KEY = '[^']*'/, `export const SUPABASE_ANON_KEY = '${KEY_MODE === 'publishable' ? PUBLISHABLE_KEY : ANON_KEY}'`));
  res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-store' }); res.end(body);
}

// ---------------------------------------------------------------- server
const cors = () => ({ 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, prefer, range, accept-profile, content-profile, x-upsert, accept', 'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD', 'Access-Control-Expose-Headers': 'content-range, x-total-count' });
function send(res, status, body, h = {}) { if (res.headersSent) return; res.writeHead(status, { ...cors(), 'Content-Type': 'application/json', ...h }); res.end(body === undefined ? '' : JSON.stringify(body)); }
const pgStatus = (e, claims) => e.code === '42501' ? (roleOf(claims) === 'anon' ? 401 : 403) : e.code === '23505' || e.code === '23503' ? 409 : ['42P01', '42883'].includes(e.code) ? 404 : 400;
export const requestLog = [];
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, BASE);
  if (req.method === 'OPTIONS') { res.writeHead(204, cors()); return res.end(); }
  const chunks = []; for await (const ch of req) chunks.push(ch); const raw = Buffer.concat(chunks);
  let bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || req.headers.apikey || '';
  if (req.headers.apikey && !API_KEYS[req.headers.apikey] && !verifyJwt(req.headers.apikey) && !url.pathname.startsWith('/storage/v1/object/sign') && /^\/(rest|auth|storage|functions)\/v1/.test(url.pathname))
    return send(res, 401, { message: 'Invalid API key', hint: 'Double check your Supabase `anon` or `service_role` API key.' });
  // The API gateway turns a publishable/secret key (in apikey, or repeated as the Bearer) into that role.
  const claims = API_KEYS[bearer] ? { ...API_KEYS[bearer] } : bearer ? verifyJwt(bearer) : { role: 'anon' };
  const api = /^\/(rest|auth|storage|functions)\/v1/.test(url.pathname);
  if (api) requestLog.push({ m: req.method, p: url.pathname, t: Date.now() });
  try {
    if (url.pathname.startsWith('/__test/')) {
      if (url.pathname === '/__test/faults') { Object.assign(faults, JSON.parse(raw.toString() || '{}')); return send(res, 200, faults); }
      if (url.pathname === '/__test/sql') { const b = JSON.parse(raw.toString()); return send(res, 200, (await q(b.sql, b.params || [])).rows); }
      if (url.pathname === '/__test/log') return send(res, 200, { functionLog, requests: requestLog.length });
      if (url.pathname === '/__test/mail') return send(res, 200, mailbox.filter(m => !url.searchParams.get('to') || m.to === url.searchParams.get('to')));
      if (url.pathname === '/__test/reset-catalog') { CAT = null; return send(res, 200, {}); }
    }
    if (api && claims?.expired) return send(res, 401, { code: 'PGRST301', message: 'JWT expired', details: null, hint: null });
    if (api && bearer && !claims && !url.pathname.startsWith('/storage/v1/object/sign')) return send(res, 401, { code: 'PGRST301', message: 'JWT invalid', details: null, hint: null });
    const headers = { 'user-agent': req.headers['user-agent'] || null, 'x-forwarded-for': req.headers['x-forwarded-for'] || '127.0.0.1' };
    if (url.pathname.startsWith('/rest/v1')) { const body = raw.length ? JSON.parse(raw.toString()) : null; return await rest(req, res, url, claims, headers, body); }
    if (url.pathname.startsWith('/auth/v1')) return await auth(req, res, url, raw.length ? JSON.parse(raw.toString()) : {}, claims);
    if (url.pathname.startsWith('/storage/v1')) return await storage(req, res, url, claims, headers, raw);
    if (url.pathname.startsWith('/functions/v1')) return await functions(req, res, url, raw);
    return serveStatic(req, res, url);
  } catch (e) {
    if (e.pgrst) return send(res, e.status, { code: e.code, message: e.message, details: e.details, hint: e.hint });
    if (e.code) return send(res, pgStatus(e, claims), { code: e.code, message: e.message, details: e.detail ?? null, hint: e.hint ?? null });
    console.error('gateway error', req.method, url.pathname, e); return send(res, 500, { message: e.message });
  }
});

// Minimal Realtime: acknowledges joins (echoing postgres_changes bindings) and pushes notification/audit inserts.
const wss = new WebSocketServer({ noServer: true }); const subs = new Set();
server.on('upgrade', (req, sock, head) => { if (!req.url.startsWith('/realtime/v1')) return sock.destroy(); wss.handleUpgrade(req, sock, head, ws => wss.emit('connection', ws)); });
wss.on('connection', ws => {
  ws.on('message', m => {
    let msg; try { msg = JSON.parse(m); } catch { return; }
    if (msg.event === 'heartbeat') return ws.send(JSON.stringify({ topic: 'phoenix', event: 'phx_reply', payload: { status: 'ok', response: {} }, ref: msg.ref }));
    if (msg.event === 'phx_join') {
      const pcs = (msg.payload?.config?.postgres_changes || []).map((b, i) => ({ ...b, id: 1000 + i }));
      ws.send(JSON.stringify({ topic: msg.topic, event: 'phx_reply', payload: { status: 'ok', response: { postgres_changes: pcs } }, ref: msg.ref, join_ref: msg.join_ref }));
      const claims = verifyJwt(msg.payload?.access_token); subs.add({ ws, topic: msg.topic, pcs, uid: claims?.sub });
      return;
    }
    if (msg.event === 'phx_leave') { for (const s of subs) if (s.ws === ws && s.topic === msg.topic) subs.delete(s); ws.send(JSON.stringify({ topic: msg.topic, event: 'phx_reply', payload: { status: 'ok', response: {} }, ref: msg.ref })); }
  });
  ws.on('close', () => { for (const s of subs) if (s.ws === ws) subs.delete(s); });
});
const listener = new pg.Client({ host: '127.0.0.1', port: 54322, user: 'supabase_admin', database: DB });
await listener.connect();
await listener.query(`create or replace function public.__test_notify_change() returns trigger language plpgsql as $$ begin perform pg_notify('lockleaf_rt', json_build_object('table', tg_table_name, 'record', row_to_json(new))::text); return new; end $$;
  drop trigger if exists __test_rt on public.notifications; create trigger __test_rt after insert on public.notifications for each row execute function public.__test_notify_change();
  drop trigger if exists __test_rt on public.audit_logs; create trigger __test_rt after insert on public.audit_logs for each row execute function public.__test_notify_change();
  revoke all on function public.__test_notify_change() from public, anon, authenticated;`);
await listener.query('listen lockleaf_rt');
listener.on('notification', n => {
  const { table, record } = JSON.parse(n.payload);
  for (const s of subs) for (const b of s.pcs) if (b.table === table && record.user_id === s.uid && s.ws.readyState === 1)
    s.ws.send(JSON.stringify({ topic: s.topic, event: 'postgres_changes', payload: { ids: [b.id], data: { type: 'INSERT', schema: 'public', table, commit_timestamp: new Date().toISOString(), record, columns: [], errors: null } }, ref: null }));
});

server.listen(PORT, '127.0.0.1', () => console.log(`LockLeaf local stack on ${BASE} (db ${DB})`));
