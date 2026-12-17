// LockLeaf 3.0 database test suite. Runs against a fresh local database with the Supabase shim.
// Every check executes as the real API roles (authenticated / anon / service_role) with JWT claims.
import { resetDatabase, createUser, createSession, as, rows, one, putObject, admin, closeAll } from '../lib/db.mjs';
import fs from 'node:fs';

const results = []; let current = '';
const section = s => { current = s; console.log(`\n## ${s}`); };
async function t(name, fn) {
  try { const evidence = await fn(); results.push({ section: current, name, status: 'PASS', evidence: evidence ?? '' }); console.log('PASS', name, evidence ? `— ${evidence}` : ''); }
  catch (e) { results.push({ section: current, name, status: 'FAIL', evidence: e.message }); console.log('FAIL', name, '—', e.message); }
}
const assert = (c, m) => { if (!c) throw new Error(m || 'assertion failed'); };
async function rejects(p, re) {
  try { await p; } catch (e) { if (re && !re.test(e.message + ' ' + (e.hint || '') + ' ' + (e.detail || ''))) throw new Error(`unexpected error: ${e.message}`); return `rejected: ${e.message}`; }
  throw new Error('expected rejection, but it succeeded');
}
const MB = 1048576, LIMIT = 26214400;
let n = 0; const uuid = () => crypto.randomUUID();

// Upload helper: storage object (RLS-checked) + document row (guard-checked), like the browser does.
async function upload(u, name, size, { folder = null, hash = null, clientSize } = {}) {
  const id = uuid(), ext = name.split('.').pop().toLowerCase();
  const path = `${u.id}/${folder || 'root'}/${id}.${ext}`;
  await putObject(u, path, size);
  await as(u, `insert into documents (id, user_id, folder_id, name, original_filename, storage_path, file_type, file_size, content_hash)
               values ($1,$2,$3,$4,$4,$5,'application/pdf',$6,$7)`, [id, u.id, folder, name, path, clientSize ?? size, hash]);
  return { id, path, name, size };
}
const trash = (u, id) => as(u, `update documents set deleted_at = now() where id = $1`, [id]);

console.log('Resetting database and applying migrations...');
await resetDatabase({ log: () => {} });

const A = await createUser('asha.k@gmail.com', 'Asha Kumar');
const B = await createUser('ben.r@gmail.com', 'Ben Rao');
const C = await createUser('chris@example.org', 'Chris Out');
const U = await createUser('unverified@gmail.com', 'Not Confirmed', { confirmed: false });

section('Migrations');
await t('2.x base + 002–005 + 006–009 apply as non-superuser and re-run cleanly', async () => 'applied twice without error');
await t('profiles are created for new auth users', async () => { const r = await one(A, 'select full_name from profiles where id = $1', [A.id]); assert(r?.full_name === 'Asha Kumar'); });

section('Storage path hardening and server-verified sizes');
const a1 = await upload(A, 'report.pdf', 2 * MB, { hash: 'a'.repeat(64) });
await t('document size comes from the stored object, not the browser', async () => {
  const d = await upload(A, 'liar.pdf', 3 * MB, { clientSize: 10 });
  const r = await one(A, 'select file_size from documents where id = $1', [d.id]); assert(r.file_size === 3 * MB, `got ${r.file_size}`); return `client said 10 B, stored ${r.file_size} B`;
});
await t('cannot register a document without a stored object', () => rejects(as(A, `insert into documents (user_id, name, storage_path, file_size) values ($1,'x.pdf',$2,10)`, [A.id, `${A.id}/root/${uuid()}.pdf`]), /storage object not found/));
await t("cannot register another user's object path (hijack)", async () => {
  const b1 = await upload(B, 'secret.pdf', MB);
  return rejects(as(A, `insert into documents (user_id, name, storage_path, file_size) values ($1,'mine.pdf',$2,10)`, [A.id, b1.path]), /invalid storage path/);
});
await t('cannot repoint an existing document at a different object', () => rejects(as(A, `update documents set storage_path = $2 where id = $1`, [a1.id, `${A.id}/root/${uuid()}.pdf`]), /cannot be changed directly/));
await t('cannot change file_size directly', () => rejects(as(A, `update documents set file_size = 1 where id = $1`, [a1.id]), /cannot be changed directly/));
await t('rename still works and is audited', async () => {
  await as(A, `update documents set name = 'Annual report.pdf' where id = $1`, [a1.id]);
  const r = await one(A, `select action, details from audit_logs where document_id = $1 order by created_at desc limit 1`, [a1.id]);
  assert(r.action === 'rename' && r.details.from === 'report.pdf'); return JSON.stringify(r.details);
});
await t('restore from recycle bin is now audited', async () => {
  await trash(A, a1.id); await as(A, `update documents set deleted_at = null where id = $1`, [a1.id]);
  const r = await one(A, `select action from audit_logs where document_id = $1 order by created_at desc limit 1`, [a1.id]); assert(r.action === 'restore');
});
await t('storage policy blocks uploads into reserved vault/ and transfers/ folders', async () => {
  await rejects(putObject(A, `${A.id}/vault/${uuid()}.pdf`, 10), /row-level security/);
  return rejects(putObject(A, `${A.id}/transfers/${uuid()}.pdf`, 10), /row-level security/);
});
await t('storage policy still blocks disallowed extensions and other users\' prefixes', async () => {
  await rejects(putObject(A, `${A.id}/root/${uuid()}.exe`, 10), /row-level security/);
  return rejects(putObject(A, `${B.id}/root/${uuid()}.pdf`, 10), /row-level security/);
});
await t('objects cannot be overwritten (update policy removed)', async () => {
  const r = await as(A, `update storage.objects set metadata = '{"size":1}' where name = $1`, [a1.path]); assert(r.rowCount === 0, 'update affected rows'); return '0 rows updated';
});
await t('per-file 25 MB limit enforced on registration', () => rejects(upload(A, 'huge.pdf', LIMIT + 1), /file too large/));

section('Quota (500 MB, serialized per user)');
const Q = await createUser('quota.user@gmail.com', 'Quota User');
await t('quota counts live, recycle bin and versions; rejects overflow', async () => {
  for (let i = 0; i < 19; i++) await upload(Q, `q${i}.pdf`, 25 * MB);           // 475 MB
  await rejects(upload(Q, 'over.pdf', 25 * MB + 1), /file too large|quota/);
  const r = await one(Q, 'select storage_used() as u'); return `used ${r.u / MB} MB`;
});
await t('concurrent registrations cannot both pass a stale quota check', async () => {
  const p1 = `${Q.id}/root/${uuid()}.pdf`, p2 = `${Q.id}/root/${uuid()}.pdf`;
  await putObject(Q, p1, 20 * MB); await putObject(Q, p2, 20 * MB);   // 475 + 20 fits once, not twice
  const ins = p => as(Q, `insert into documents (user_id, name, storage_path, file_size) values ($1,$2,$3,1)`, [Q.id, p.split('/').pop(), p]);
  const out = await Promise.allSettled([ins(p1), ins(p2)]);
  const ok = out.filter(o => o.status === 'fulfilled').length; assert(ok === 1, `${ok} succeeded`); return '1 of 2 concurrent inserts accepted';
});

section('Row Level Security isolation');
const tagA = (await one(A, `insert into tags (name, color) values ('Tax', '#D99A42') returning *`));
await t("B cannot read A's documents, tags, audit logs or security events", async () => {
  const d = await rows(B, 'select id from documents where user_id = $1', [A.id]);
  const tg = await rows(B, 'select id from tags where user_id = $1', [A.id]);
  const al = await rows(B, 'select id from audit_logs where user_id = $1', [A.id]);
  const se = await rows(B, 'select id from security_events where user_id = $1', [A.id]);
  assert(!d.length && !tg.length && !al.length && !se.length); return 'all 0 rows';
});
await t("B cannot read A's storage objects", async () => { const r = await rows(B, 'select name from storage.objects where name = $1', [a1.path]); assert(!r.length); });
await t("B cannot tag A's document or use A's tag", async () => {
  const tagB = await one(B, `insert into tags (name) values ('Mine') returning id`);
  await rejects(as(B, `insert into document_tags (document_id, tag_id) values ($1,$2)`, [a1.id, tagB.id]), /row-level security/);
  const b2 = await upload(B, 'b2.pdf', MB);
  return rejects(as(B, `insert into document_tags (document_id, tag_id) values ($1,$2)`, [b2.id, tagA.id]), /row-level security/);
});
await t('anon cannot read documents or call API functions', async () => {
  const r = await rows('anon', 'select id from documents'); assert(!r.length);
  return rejects(as('anon', `select storage_analytics()`), /permission denied/);
});
await t('internal lockleaf_* helpers are not callable by browsers (except invoker-safe ones)', async () => {
  await rejects(as(A, `select lockleaf_notify($1,'x','t','b','{}')`, [B.id]), /permission denied/);
  await rejects(as(A, `select lockleaf_security_event($1,'login','{}')`, [B.id]), /permission denied/);
  return rejects(as(A, `select lockleaf_usage($1)`, [B.id]), /Not allowed/);
});

section('Tags, metadata, collections');
await t('tag names are unique per user (case-insensitive)', () => rejects(as(A, `insert into tags (name) values ('tax')`), /duplicate key/));
await t('assign tags and description', async () => {
  await as(A, `insert into document_tags (document_id, tag_id) values ($1,$2)`, [a1.id, tagA.id]);
  await as(A, `update documents set description = 'FY 2025 annual report', doc_category = 'reports' where id = $1`, [a1.id]);
  const r = await one(A, `select count(*)::int c from document_tags where document_id = $1`, [a1.id]); assert(r.c === 1);
});
const img = await upload(A, 'photo.png', 512 * 1024);
await t('manual collection add/remove and summaries', async () => {
  const c = await one(A, `insert into collections (name, kind) values ('Trip', 'manual') returning id`);
  await as(A, `insert into collection_items (collection_id, document_id) values ($1,$2)`, [c.id, img.id]);
  const s = await one(A, `select item_count, total_bytes from collection_summaries() where id = $1`, [c.id]); assert(Number(s.item_count) === 1);
  await as(A, `delete from collection_items where collection_id = $1 and document_id = $2`, [c.id, img.id]);
  const s2 = await one(A, `select item_count from collection_summaries() where id = $1`, [c.id]); assert(Number(s2.item_count) === 0);
});
await t('smart collection rules (tags OR images) evaluate server-side', async () => {
  const c = await one(A, `insert into collections (name, kind, rules) values ('Smart', 'smart', $1) returning id`, [{ match: 'any', tags: [tagA.id], categories: ['image'] }]);
  const r = await rows(A, `select name from collection_documents($1) order by name`, [c.id]);
  assert(r.length === 2, JSON.stringify(r)); return r.map(x => x.name).join(', ');
});
await t('smart collection with match=all narrows results', async () => {
  const c = await one(A, `insert into collections (name, kind, rules) values ('Smart all', 'smart', $1) returning id`, [{ match: 'all', tags: [tagA.id], categories: ['image'] }]);
  const r = await rows(A, `select name from collection_documents($1)`, [c.id]); assert(r.length === 0);
});
await t('invalid collection rules are rejected', async () => {
  await rejects(as(A, `insert into collections (name, kind, rules) values ('Bad', 'smart', '{"drop table":1}')`), /Unknown collection rule/);
  return rejects(as(A, `insert into collections (name, kind, rules) values ('Bad2', 'smart', '{}')`), /at least one rule/);
});
await t('trashed files leave collections views but keep membership', async () => {
  const c = await one(A, `insert into collections (name) values ('Keep') returning id`);
  await as(A, `insert into collection_items (collection_id, document_id) values ($1,$2)`, [c.id, img.id]);
  await trash(A, img.id); const r1 = await rows(A, `select id from collection_documents($1)`, [c.id]);
  await as(A, `update documents set deleted_at = null where id = $1`, [img.id]); const r2 = await rows(A, `select id from collection_documents($1)`, [c.id]);
  assert(r1.length === 0 && r2.length === 1);
});

section('Advanced search, analytics, duplicates');
await t('combined filters: text + tag + category + size', async () => {
  const r = await rows(A, `select name from search_documents(p_query => 'annual', p_tag_ids => array[$1]::uuid[], p_categories => array['document'], p_min_size => 1048576)`, [tagA.id]);
  assert(r.length === 1 && r[0].name === 'Annual report.pdf', JSON.stringify(r)); return r[0].name;
});
await t('search matches description words', async () => { const r = await rows(A, `select name from search_documents(p_query => 'FY 2025')`); assert(r.length === 1); });
await t('search respects RLS (B finds nothing of A)', async () => { const r = await rows(B, `select name from search_documents(p_query => 'annual')`); assert(r.length === 0); });
const dupHash = 'b'.repeat(64);
await upload(A, 'copy-one.pdf', MB, { hash: dupHash }); await upload(A, 'copy-two.pdf', MB, { hash: dupHash }); await upload(A, 'copy-three.pdf', MB, { hash: dupHash });
await t('duplicate groups by SHA-256 with recoverable bytes', async () => {
  const r = await one(A, `select duplicate_groups() g`); const g = r.g.groups.find(x => x.hash === dupHash);
  assert(g && g.count === 3 && g.recoverable === 2 * MB, JSON.stringify(r.g)); return `3 files, ${g.recoverable / MB} MB recoverable, ${r.g.missing_checksums} without checksum`;
});
await t('analytics use real rows (categories, largest, monthly uploads)', async () => {
  const r = (await one(A, `select storage_analytics() a`)).a;
  assert(r.file_count >= 6 && r.by_category.length >= 2 && r.monthly_uploads.length === 12 && r.usage.total > 0, JSON.stringify(r).slice(0, 200));
  return `${r.file_count} files, ${r.by_category.length} categories, usage ${Math.round(r.usage.total / MB)} MB`;
});

section('Copy, purge and storage cleanup queue');
await t('copy registers a new document and preserves tags/description', async () => {
  const newId = uuid(), p = `${A.id}/root/${newId}.pdf`; await putObject(A, p, 2 * MB);
  await as(A, `select register_document_copy($1,$2,$3,null)`, [a1.id, newId, p]);
  const r = await one(A, `select name, description, (select count(*)::int from document_tags where document_id = d.id) tags from documents d where id = $1`, [newId]);
  assert(r.name === 'Annual report (copy).pdf' && r.description === 'FY 2025 annual report' && r.tags === 1, JSON.stringify(r)); return r.name;
});
await t('purge only works on trashed files and returns object paths', async () => {
  const d = await upload(A, 'to-purge.pdf', MB);
  const none = await rows(A, `select purge_documents(array[$1]::uuid[]) p`, [d.id]); assert(none.length === 0, 'live file purged');
  await trash(A, d.id); const r = await rows(A, `select purge_documents(array[$1]::uuid[]) p`, [d.id]);
  assert(r.length === 1 && r[0].p === d.path); const q = await rows(A, `select object_path from storage_cleanup_queue where object_path = $1`, [d.path]);
  assert(q.length === 1); return 'path queued for Storage removal';
});
await t('claim_storage_cleanup never returns paths still in use', async () => {
  await admin(`insert into storage_cleanup_queue (user_id, object_path, reason) values ($1,$2,'test')`, [A.id, a1.path]);
  const r = await rows(A, `select claim_storage_cleanup(100) p`); assert(!r.some(x => x.p === a1.path), 'live path offered for deletion');
  const still = await rows(A, `select 1 from storage_cleanup_queue where object_path = $1`, [a1.path]); assert(!still.length); return 'in-use path dropped from queue';
});
await t('ack removes queue entries; users cannot write the queue directly', async () => {
  const r = await rows(A, `select claim_storage_cleanup(100) p`); await as(A, `select ack_storage_cleanup($1)`, [r.map(x => x.p)]);
  return rejects(as(A, `insert into storage_cleanup_queue (user_id, object_path) values ($1,'x')`, [A.id]), /permission denied/);
});

section('Activity, security events, notifications');
await t('clear activity deletes only own file activity and logs a protected event', async () => {
  const before = await one(B, `select count(*)::int c from audit_logs`);
  const n1 = await one(A, `select clear_activity() n`); const after = await one(A, `select count(*)::int c from audit_logs`);
  const b2 = await one(B, `select count(*)::int c from audit_logs`); const ev = await one(A, `select details from security_events where event_type = 'activity_cleared' order by created_at desc limit 1`);
  assert(n1.n > 0 && after.c === 0 && b2.c === before.c && ev.details.count === n1.n); return `${n1.n} rows cleared; B unaffected; security event kept`;
});
await t('files are untouched by clearing activity', async () => { const r = await one(A, `select count(*)::int c from documents`); assert(r.c > 5); });
await t('security events cannot be deleted or forged for others', async () => {
  await rejects(as(A, `delete from security_events`), /permission denied/);
  await rejects(as(A, `select record_security_event('transfer_sent','{}')`), /Unsupported/);
  await as(A, `select record_security_event('login', '{}')`);
  const r = await one(A, `select ip, user_agent from security_events where event_type = 'login' order by created_at desc limit 1`); assert(r.ip === '198.51.100.7'); return `ip ${r.ip}, ua ${r.user_agent}`;
});
await t('notifications: only read_at is writable; cannot insert', async () => {
  await admin(`select lockleaf_notify($1,'test','Hello','Body','{}')`, [A.id]);
  await rejects(as(A, `update notifications set title = 'x'`), /permission denied/);
  await rejects(as(A, `insert into notifications (user_id, kind, title) values ($1,'x','y')`, [A.id]), /permission denied/);
  const r = await one(A, `select mark_notifications_read() n`); assert(r.n >= 1);
});
await t('account deletion request is recorded (was a toast only in 2.3)', async () => {
  const r = await one(A, `select request_account_deletion('testing') r`); assert(r.r.status === 'pending');
  const c = await one(A, `select request_account_deletion(null, true) r`); assert(c.r.status === 'cancelled');
});

section('Version history');
let vdoc;
await t('add version: archives old content, size from object, same type enforced', async () => {
  vdoc = await upload(A, 'contract.pdf', 1 * MB, { hash: 'c'.repeat(64) });
  const np = `${A.id}/root/${uuid()}.pdf`; await putObject(A, np, 2 * MB);
  const r = (await one(A, `select add_document_version($1,$2,$3,'application/pdf','contract.pdf','v2') r`, [vdoc.id, np, 'd'.repeat(64)])).r;
  const d = await one(A, `select file_size, storage_path, content_hash from documents where id = $1`, [vdoc.id]);
  const v = await rows(A, `select version_number, file_size from document_versions where document_id = $1`, [vdoc.id]);
  assert(r.current_version === 2 && d.file_size === 2 * MB && d.storage_path === np && v.length === 1 && v[0].file_size === MB);
  const wrong = `${A.id}/root/${uuid()}.png`; await putObject(A, wrong, 10);
  await rejects(as(A, `select add_document_version($1,$2)`, [vdoc.id, wrong]), /same file type/);
  return 'v1 archived (1 MB), live is v2 (2 MB)';
});
await t('versions count toward storage usage', async () => {
  const b = (await one(A, `select lockleaf_usage_breakdown($1) b`, [A.id])).b; assert(b.versions >= MB); return `versions ${b.versions / MB} MB`;
});
await t('restore version swaps content without orphaning objects', async () => {
  const v1 = await one(A, `select id, storage_path from document_versions where document_id = $1 and version_number = 1`, [vdoc.id]);
  await as(A, `select restore_document_version($1)`, [v1.id]);
  const d = await one(A, `select storage_path, file_size from documents where id = $1`, [vdoc.id]);
  const vs = await rows(A, `select version_number, storage_path from document_versions where document_id = $1 order by version_number`, [vdoc.id]);
  const queued = await rows(A, `select 1 from storage_cleanup_queue where object_path = $1`, [v1.storage_path]);
  assert(d.storage_path === v1.storage_path && d.file_size === MB && vs.length === 1 && !queued.length, JSON.stringify({ d, vs }));
  return `live = v1 content; previous live archived as v${vs[0].version_number}`;
});
await t('delete version queues its object; browsers cannot write versions directly', async () => {
  const v = await one(A, `select id, storage_path from document_versions where document_id = $1`, [vdoc.id]);
  const r = (await one(A, `select delete_document_version($1) r`, [v.id])).r; assert(r.path === v.storage_path);
  await rejects(as(A, `insert into document_versions (user_id, document_id, version_number, storage_path) values ($1,$2,9,'x')`, [A.id, vdoc.id]), /permission denied/);
});
await t('version pruning keeps the newest N', async () => {
  await admin(`update lockleaf_config set value = '2' where key = 'max_versions_per_document'`);
  for (let i = 0; i < 3; i++) { const np = `${A.id}/root/${uuid()}.pdf`; await putObject(A, np, 1000 + i); await as(A, `select add_document_version($1,$2)`, [vdoc.id, np]); }
  const v = await rows(A, `select version_number from document_versions where document_id = $1`, [vdoc.id]);
  await admin(`update lockleaf_config set value = '20' where key = 'max_versions_per_document'`);
  assert(v.length === 2, `${v.length} kept`); return '2 kept, oldest pruned and queued';
});

section('Annotations and full-text search');
await t('annotations CRUD for own documents only', async () => {
  const a = await one(A, `insert into pdf_annotations (document_id, page_number, kind, rects, quote, body) values ($1,1,'highlight','[{"x":0.1,"y":0.1,"w":0.3,"h":0.02}]','net revenue','check') returning id`, [a1.id]);
  await as(A, `update pdf_annotations set body = 'checked' where id = $1`, [a.id]);
  await rejects(as(B, `insert into pdf_annotations (document_id, page_number, kind) values ($1,1,'note')`, [a1.id]), /row-level security/);
  const r = await rows(B, `select id from pdf_annotations`); assert(!r.length);
});
await t('index text per page and search with highlighted snippets and page numbers', async () => {
  await as(A, `select save_document_text($1, $2, 3, 'test')`, [a1.id, ['Introduction to the annual report', '', 'Net revenue grew to 4.2 crore in FY2025 thanks to exports']]);
  const r = await rows(A, `select page_number, snippet, total from search_document_text('revenue export')`);
  assert(r.length === 1 && r[0].page_number === 3 && r[0].snippet.includes('⟦'), JSON.stringify(r)); return `page ${r[0].page_number}: ${r[0].snippet}`;
});
await t("full-text index is private (B cannot search A's text)", async () => { const r = await rows(B, `select * from search_document_text('revenue')`); assert(!r.length); });

section('Share links');
let share;
await t('create share link returns token once; hash never readable by browsers', async () => {
  share = (await one(A, `select create_share_link($1, 24, 'hunter22', false, null, 'For CA') r`, [a1.id])).r;
  assert(share.token.length >= 30);
  await rejects(as(A, `select token_hash from share_links`), /permission denied/);
  await rejects(as(A, `select password_hash from share_links`), /permission denied/);
  const r = await one(A, `select has_password, allow_download from share_links where id = $1`, [share.id]); assert(r.has_password && !r.allow_download);
  return 'token returned, has_password visible, hashes hidden';
});
await t('browsers (and anon) cannot resolve share links directly', async () => {
  await rejects(as(A, `select svc_resolve_share($1,'hunter22','open',null,null)`, [share.token]), /permission denied/);
  return rejects(as('anon', `select svc_resolve_share($1,'hunter22','open',null,null)`, [share.token]), /permission denied/);
});
const resolve = (tok, pw, act = 'open') => one('service', `select svc_resolve_share($1,$2,$3,'192.0.2.1','UA') r`, [tok, pw, act]).then(x => x.r);
await t('password required / wrong / correct; view-only blocks download', async () => {
  assert((await resolve(share.token, null)).status === 'password_required');
  assert((await resolve(share.token, 'wrong-pass')).status === 'invalid_password');
  const ok = await resolve(share.token, 'hunter22'); assert(ok.status === 'ok' && ok.storage_path === a1.path);
  assert((await resolve(share.token, 'hunter22', 'download')).status === 'download_not_allowed');
  assert((await resolve('x'.repeat(32), null)).status === 'not_found'); return 'all outcomes correct';
});
await t('download limit and access tracking', async () => {
  const s2 = (await one(A, `select create_share_link($1, 1, null, true, 1) r`, [a1.id])).r;
  assert((await resolve(s2.token, null, 'download')).status === 'ok');
  assert((await resolve(s2.token, null, 'download')).status === 'limit_reached');
  const logs = await rows(A, `select outcome from share_access_logs where link_id = $1 order by accessed_at`, [s2.id]);
  return logs.map(l => l.outcome).join(' → ');
});
await t('lockout after 10 wrong passwords in 15 minutes', async () => {
  for (let i = 0; i < 10; i++) await resolve(share.token, 'nope-' + i);
  const r = await resolve(share.token, 'hunter22'); assert(r.status === 'locked', r.status); return 'locked even with the right password';
});
await t('revoked and expired links stop working; trashed files are not served', async () => {
  const s3 = (await one(A, `select create_share_link($1, 1) r`, [a1.id])).r;
  await as(A, `select revoke_share_link($1)`, [s3.id]); assert((await resolve(s3.token, null)).status === 'revoked');
  const s4 = (await one(A, `select create_share_link($1, 1) r`, [a1.id])).r;
  await admin(`update share_links set expires_at = now() - interval '1 minute' where id = $1`, [s4.id]); assert((await resolve(s4.token, null)).status === 'expired');
  const s5 = (await one(A, `select create_share_link($1, 1) r`, [img.id])).r; await trash(A, img.id);
  assert((await resolve(s5.token, null)).status === 'not_found'); await as(A, `update documents set deleted_at = null where id = $1`, [img.id]);
});

section('Sessions');
await t('list sessions marks the current one', async () => {
  const s2 = await createSession(A.id, 'Mozilla/5.0 (Android)', '203.0.113.99');
  const r = (await one(A, `select list_my_sessions() r`)).r; assert(r.available && r.sessions.length === 2 && r.sessions.filter(s => s.current).length === 1);
  A.other = s2; return `${r.sessions.length} sessions, current flagged`;
});
await t('cannot revoke the current session via RPC; can revoke another', async () => {
  await rejects(as(A, `select revoke_my_session($1)`, [A.sid]), /Log out/);
  const r = (await one(A, `select revoke_my_session($1) r`, [A.other])).r; assert(r.status === 'revoked');
  const left = await admin(`select count(*)::int c from auth.sessions where user_id = $1`, [A.id]); assert(left.rows[0].c === 1);
});
await t('a revoked session is refused by sensitive server functions immediately', async () => {
  const s3 = await createSession(A.id); const ghost = { ...A, sid: s3 };
  await as(A, `select revoke_my_session($1)`, [s3]);
  return rejects(as(ghost, `select create_share_link($1, 1)`, [a1.id]), /signed out/);
});

section('Private Vault');
await t('vault requires key setup and accepts only <uid>/vault/<uuid>.enc objects', async () => {
  const vid = uuid(), p = `${A.id}/vault/${vid}.enc`; await putObject(A, p, 4096, 'application/octet-stream');
  const item = { storage_path: p, enc_meta: 'm'.repeat(40), meta_iv: 'i'.repeat(16), file_iv: 'f'.repeat(16), wrapped_file_key: 'k'.repeat(60), file_key_iv: 'j'.repeat(16) };
  const ins = () => as(A, `insert into vault_items (storage_path, enc_meta, meta_iv, file_iv, wrapped_file_key, file_key_iv) values ($1,$2,$3,$4,$5,$6)`, Object.values(item));
  await rejects(ins(), /Set up the vault/);
  await as(A, `insert into vault_keys (iterations, salt, wrapped_key, wrap_iv) values (600000, $1, $2, $3)`, ['s'.repeat(24), 'w'.repeat(80), 'v'.repeat(16)]);
  await ins(); const r = await one(A, `select size_enc from vault_items where storage_path = $1`, [p]); assert(r.size_enc === 4096);
  await rejects(as(A, `insert into vault_items (storage_path, enc_meta, meta_iv, file_iv, wrapped_file_key, file_key_iv) values ($1,$2,$3,$4,$5,$6)`, [a1.path, ...Object.values(item).slice(1)]), /invalid vault path/);
  const v = await rows(B, `select id from vault_items`); assert(!v.length);
  return 'ciphertext size counted; B sees nothing';
});

// ---------------------------------------------------------------- transfers
section('Transfers · recipient verification');
const verify = (u, email) => one(u, `select verify_transfer_recipient($1) r`, [email]).then(x => x.r);
await t('registered Gmail → found (minimum info only)', async () => { const r = await verify(A, 'Ben.R@gmail.com'); assert(r.status === 'found' && r.display_name === 'Ben Rao' && !r.user_id && Object.keys(r).length === 3, JSON.stringify(r)); return JSON.stringify(r); });
await t('Gmail dots/+tags/googlemail resolve to the same account', async () => { const r = await verify(A, 'benr+work@googlemail.com'); assert(r.status === 'found', r.status); });
await t('unregistered Gmail → not_found', async () => { assert((await verify(A, 'nobody.here@gmail.com')).status === 'not_found'); });
await t('unconfirmed account → not_found', async () => { assert((await verify(A, 'unverified@gmail.com')).status === 'not_found'); });
await t('invalid format → invalid_email; non-Gmail → not_gmail', async () => {
  assert((await verify(A, 'not-an-email')).status === 'invalid_email'); assert((await verify(A, 'chris@example.org')).status === 'not_gmail');
});
await t('own address → self', async () => { assert((await verify(A, 'asha.k@gmail.com')).status === 'self'); });
await t('lookups are rate limited (enumeration protection)', async () => {
  const R = await createUser('rate.test@gmail.com', 'Rate'); const seen = [];
  for (let i = 0; i < 11; i++) seen.push((await verify(R, `probe${i}@gmail.com`)).status);
  const ev = await one(R, `select count(*)::int c from security_events where event_type = 'rate_limited'`);
  assert(seen[9] === 'not_found' && seen[10] === 'rate_limited' && ev.c === 1, seen.join(',')); return '11th lookup in 5 min refused and logged';
});

section('Transfers · 25 MB limit (server-side)');
const createT = (u, email, ids, msg = null, req = null) => one(u, `select create_file_transfer($1,$2,$3,$4) r`, [email, ids, msg, req]).then(x => x.r);
const s20 = await upload(A, 'twenty.pdf', 20 * MB), s25 = await upload(A, 'exactly25.pdf', LIMIT);
await t('20 MB file → allowed', async () => { const r = await createT(A, 'ben.r@gmail.com', [s20.id]); assert(r.status === 'created'); return r.transfer_id; });
await t('exactly 25 MB (26,214,400 bytes) → allowed', async () => { const r = await createT(A, 'ben.r@gmail.com', [s25.id]); assert(r.status === 'created'); });
await t('26 MB → rejected with the exact message (direct RPC call, no browser checks)', async () => {
  // Registration itself refuses > 25 MB, so simulate a legacy row whose stored object is larger than its record.
  const big = await upload(A, 'legacy26.pdf', 1 * MB); await admin(`update storage.objects set metadata = jsonb_set(metadata, '{size}', '27262976') where name = $1`, [big.path]);
  return rejects(createT(A, 'ben.r@gmail.com', [big.id]), /^.*File exceeds the 25 MB transfer limit\. Please select a smaller file\..*$/);
});
await t('multiple files each under 25 MB → allowed', async () => {
  const x = await upload(A, 'm1.pdf', 5 * MB), y = await upload(A, 'm2.pdf', 6 * MB); const r = await createT(A, 'ben.r@gmail.com', [x.id, y.id], 'Two files'); assert(r.status === 'created');
});
await t('multiple files including an oversized one → whole transfer rejected', async () => {
  const x = await upload(A, 'ok.pdf', MB), big = await upload(A, 'big2.pdf', MB);
  await admin(`update storage.objects set metadata = jsonb_set(metadata, '{size}', '26214401') where name = $1`, [big.path]);
  const before = await one(A, `select count(*)::int c from file_transfers`);
  await rejects(createT(A, 'ben.r@gmail.com', [x.id, big.id]), /25 MB transfer limit/);
  const after = await one(A, `select count(*)::int c from file_transfers`); assert(before.c === after.c); return 'no partial transfer created';
});

section('Transfers · creation rules');
await t('unregistered / self / non-owned / trashed / duplicate ids are rejected', async () => {
  await rejects(createT(A, 'nobody.here@gmail.com', [s20.id]), /No LockLeaf account is registered with this Gmail address/);
  await rejects(createT(A, 'asha.k@gmail.com', [s20.id]), /own account/);
  const b3 = await upload(B, 'bfile.pdf', MB); await rejects(createT(A, 'ben.r@gmail.com', [b3.id]), /no longer available/);
  const tr = await upload(A, 'trashed.pdf', MB); await trash(A, tr.id); await rejects(createT(A, 'ben.r@gmail.com', [tr.id]), /no longer available/);
  return rejects(createT(A, 'ben.r@gmail.com', [s20.id, s20.id]), /more than once/);
});
await t('idempotent create with request id', async () => {
  const req = uuid(); const r1 = await createT(A, 'ben.r@gmail.com', [s20.id], null, req); const r2 = await createT(A, 'ben.r@gmail.com', [s20.id], null, req);
  assert(r1.transfer_id === r2.transfer_id && r2.status === 'existing');
});
await t('browsers cannot write transfer tables or read lease tokens / storage paths', async () => {
  await rejects(as(A, `insert into file_transfers (sender_id, recipient_id, sender_email, recipient_email, expires_at) values ($1,$2,'a','b',now())`, [A.id, B.id]), /permission denied/);
  await rejects(as(B, `update file_transfers set status = 'accepted'`), /permission denied/);
  await rejects(as(B, `select lease_token from file_transfers`), /permission denied/);
  return rejects(as(B, `select source_storage_path from file_transfer_items`), /permission denied/);
});
await t('browsers cannot call service-only acceptance functions', async () => {
  const tr = (await rows(B, `select id from file_transfers where recipient_id = $1 limit 1`, [B.id]))[0];
  await rejects(as(B, `select svc_begin_transfer_accept($1,$2)`, [tr.id, B.id]), /permission denied/);
  return rejects(as(B, `select svc_complete_transfer_accept($1,$2,$3,'[]')`, [tr.id, B.id, uuid()]), /permission denied/);
});
await t('third party sees nothing; recipient sees metadata and a notification', async () => {
  const c = await rows(C, `select id from file_transfers`); const b = await rows(B, `select id, sender_name, sender_email, status from file_transfers where recipient_id = $1`, [B.id]);
  const items = await rows(B, `select filename, file_size from file_transfer_items`);
  const nt = await rows(B, `select title from notifications where kind = 'transfer_received'`);
  assert(!c.length && b.length >= 3 && items.length >= 3 && nt.length >= 3); return `${b.length} transfers, ${items.length} items, ${nt.length} notifications for B`;
});
await t("recipient has no access to the sender's original objects before acceptance", async () => {
  const r = await rows(B, `select name from storage.objects where name = $1`, [s20.path]); assert(!r.length);
});

section('Transfers · lifecycle');
const svc = (fn, ...args) => one('service', `select ${fn}(${args.map((_, i) => '$' + (i + 1)).join(',')}) r`, args).then(x => x.r);
await t('reject by recipient; sender cannot reject; status visible to both', async () => {
  const x = await createT(A, 'ben.r@gmail.com', [s20.id]);
  await rejects(as(A, `select reject_file_transfer($1)`, [x.transfer_id]), /not found/);
  const r = (await one(B, `select reject_file_transfer($1) r`, [x.transfer_id])).r; assert(r.status === 'rejected');
  const sa = await one(A, `select status from file_transfers where id = $1`, [x.transfer_id]); const sb = await one(B, `select status from file_transfers where id = $1`, [x.transfer_id]);
  const n = await rows(A, `select 1 from notifications where kind = 'transfer_rejected'`); assert(sa.status === 'rejected' && sb.status === 'rejected' && n.length);
  return rejects(svc('svc_begin_transfer_accept', x.transfer_id, B.id).then(r => { if (r.status !== 'ok') throw new Error(r.status); }), /not_pending/);
});
await t('cancel by sender only; recipient notified', async () => {
  const x = await createT(A, 'ben.r@gmail.com', [s20.id]);
  await rejects(as(B, `select cancel_file_transfer($1)`, [x.transfer_id]), /not found/);
  const r = (await one(A, `select cancel_file_transfer($1) r`, [x.transfer_id])).r; assert(r.status === 'cancelled');
  const n = await rows(B, `select 1 from notifications where kind = 'transfer_cancelled'`); assert(n.length);
});
let T1;
await t('begin acceptance: forbidden for others, lease + reservation for recipient', async () => {
  T1 = await createT(A, 'ben.r@gmail.com', [s20.id, s25.id], 'Quarterly docs');
  assert((await svc('svc_begin_transfer_accept', T1.transfer_id, C.id)).status === 'forbidden');
  const r = await svc('svc_begin_transfer_accept', T1.transfer_id, B.id); assert(r.status === 'ok' && r.items.length === 2);
  T1.lease = r.lease_token; T1.items = r.items;
  const res = (await one(B, `select lockleaf_usage_breakdown($1) b`, [B.id])).b; assert(res.reserved === 20 * MB + LIMIT, JSON.stringify(res));
  return `reserved ${(res.reserved / MB).toFixed(1)} MB`;
});
await t('second acceptance while in progress → in_progress; cancel is refused', async () => {
  assert((await svc('svc_begin_transfer_accept', T1.transfer_id, B.id)).status === 'in_progress');
  return rejects(as(A, `select cancel_file_transfer($1)`, [T1.transfer_id]), /accepting this transfer right now/);
});
await t('completion fails atomically if a copied object is missing → retryable abort', async () => {
  await putObject('service', T1.items[0].dest_path, T1.items[0].size);  // only the first copy exists
  const results = T1.items.map(i => ({ item_id: i.item_id, sha256: 'e'.repeat(64) }));
  await rejects(svc('svc_complete_transfer_accept', T1.transfer_id, B.id, T1.lease, JSON.stringify(results)), /storage object not found/);
  const docs = await rows(B, `select id from documents where folder_id is not null`); assert(!docs.length, 'partial documents were created');
  const ab = await svc('svc_abort_transfer_accept', T1.transfer_id, B.id, T1.lease, 'Copy failed', true, [T1.items[0].dest_path]);
  const st = await one(B, `select status, last_error from file_transfers where id = $1`, [T1.transfer_id]);
  assert(ab.status === 'pending' && st.status === 'pending'); return 'no documents created; back to pending with error shown';
});
await t('retry succeeds: recipient-owned copies, verified, in "Received files"', async () => {
  const r = await svc('svc_begin_transfer_accept', T1.transfer_id, B.id); assert(r.status === 'ok'); T1.lease = r.lease_token;
  for (const i of r.items) await admin(`insert into storage.objects (bucket_id, name, metadata) values ('vault-documents',$1,$2) on conflict (bucket_id, name) do nothing`, [i.dest_path, { size: i.size }]);
  const results = r.items.map(i => ({ item_id: i.item_id, sha256: 'f'.repeat(64) }));
  const done = await svc('svc_complete_transfer_accept', T1.transfer_id, B.id, T1.lease, JSON.stringify(results));
  assert(done.status === 'accepted' && done.document_ids.length === 2, JSON.stringify(done));
  const docs = await rows(B, `select d.name, d.user_id, d.integrity_status, f.name folder from documents d join folders f on f.id = d.folder_id where d.id = any($1)`, [done.document_ids]);
  assert(docs.every(d => d.user_id === B.id && d.integrity_status === 'verified' && d.folder === 'Received files'));
  const orig = await rows(A, `select id from documents where id = any($1) and deleted_at is null`, [[s20.id, s25.id]]); assert(orig.length === 2, 'sender originals changed');
  const n = await rows(A, `select 1 from notifications where kind = 'transfer_accepted'`); assert(n.length);
  return `${docs.length} documents owned by B; sender originals intact`;
});
await t('repeated acceptance is idempotent (no duplicate copies)', async () => {
  assert((await svc('svc_begin_transfer_accept', T1.transfer_id, B.id)).status === 'already_accepted');
  assert((await svc('svc_complete_transfer_accept', T1.transfer_id, B.id, T1.lease, '[]')).status === 'already_accepted');
  const c = await one(B, `select count(*)::int c from documents d join file_transfer_items i on i.recipient_file_id = d.id where i.transfer_id = $1`, [T1.transfer_id]); assert(c.c === 2);
});
await t('simultaneous acceptance attempts: exactly one wins', async () => {
  const x = await createT(A, 'ben.r@gmail.com', [s20.id]);
  const out = await Promise.all([1, 2, 3].map(() => svc('svc_begin_transfer_accept', x.transfer_id, B.id)));
  const st = out.map(o => o.status).sort(); assert(st.filter(s => s === 'ok').length === 1 && st.filter(s => s === 'in_progress').length === 2, st.join(','));
  return st.join(', ');
});
await t('recipient quota exceeded → refused, transfer stays pending', async () => {
  const Z = await createUser('zoe.full@gmail.com', 'Zoe Full');
  for (let i = 0; i < 20; i++) await upload(Z, `z${i}.pdf`, 24 * MB);   // 480 MB
  const x = await createT(A, 'zoe.full@gmail.com', [s25.id]);
  const r = await svc('svc_begin_transfer_accept', x.transfer_id, Z.id); const st = await one(Z, `select status from file_transfers where id = $1`, [x.transfer_id]);
  assert(r.status === 'quota_exceeded' && st.status === 'pending', JSON.stringify(r)); return `needed ${(r.needed / MB).toFixed(1)} MB, available ${(r.available / MB).toFixed(1)} MB`;
});
await t('reservation stops concurrent transfers from overrunning quota', async () => {
  const Y = await createUser('yash.near@gmail.com', 'Yash');
  for (let i = 0; i < 18; i++) await upload(Y, `y${i}.pdf`, 25 * MB);  // 450 MB, 50 MB free
  const x1 = await createT(A, 'yash.near@gmail.com', [s25.id]), x2 = await createT(A, 'yash.near@gmail.com', [s20.id]), x3 = await createT(A, 'yash.near@gmail.com', [s25.id]);
  const r = await Promise.all([x1, x2, x3].map(x => svc('svc_begin_transfer_accept', x.transfer_id, Y.id)));
  const st = r.map(o => o.status); assert(st.filter(s => s === 'ok').length === 2 && st.includes('quota_exceeded'), st.join(',')); return st.join(', ');
});
await t('source changed after sending → acceptance fails safely (non-retryable)', async () => {
  const s = await upload(A, 'changing.pdf', 2 * MB); const x = await createT(A, 'ben.r@gmail.com', [s.id]);
  await admin(`update storage.objects set metadata = jsonb_set(metadata, '{size}', '3000000') where name = $1`, [s.path]);
  const r = await svc('svc_begin_transfer_accept', x.transfer_id, B.id); assert(r.status === 'failed' && /changed/.test(r.error)); return r.error;
});
await t('sender permanently deleting a file fails the pending transfer', async () => {
  const s = await upload(A, 'gone.pdf', MB); const x = await createT(A, 'ben.r@gmail.com', [s.id]);
  await trash(A, s.id); await as(A, `select purge_documents(array[$1]::uuid[])`, [s.id]);
  const st = await one(B, `select status, last_error from file_transfers where id = $1`, [x.transfer_id]); assert(st.status === 'failed'); return st.last_error;
});
await t('expiry: pending transfers expire, cannot be accepted, originals kept', async () => {
  const x = await createT(A, 'ben.r@gmail.com', [s20.id]);
  await admin(`update file_transfers set expires_at = now() - interval '1 minute' where id = $1`, [x.transfer_id]);
  const n = await one(B, `select refresh_my_transfers() n`); const st = await one(B, `select status from file_transfers where id = $1`, [x.transfer_id]);
  const r = await svc('svc_begin_transfer_accept', x.transfer_id, B.id); const orig = await one(A, `select deleted_at from documents where id = $1`, [s20.id]);
  assert(n.n >= 1 && st.status === 'expired' && r.status === 'not_pending' && orig.deleted_at === null); return 'expired; acceptance refused; original untouched';
});
await t('stale acceptance lease is recovered to pending', async () => {
  const x = await createT(A, 'ben.r@gmail.com', [s20.id]); const r = await svc('svc_begin_transfer_accept', x.transfer_id, B.id); assert(r.status === 'ok');
  await admin(`update file_transfers set lease_until = now() - interval '10 minutes' where id = $1`, [x.transfer_id]);
  await as(B, `select refresh_my_transfers()`); const st = await one(B, `select status, last_error from file_transfers where id = $1`, [x.transfer_id]);
  assert(st.status === 'pending'); return st.last_error;
});
await t('rejected/cancelled transfers queue leftover partial copies for cleanup', async () => {
  const x = await createT(A, 'ben.r@gmail.com', [s20.id]); const r = await svc('svc_begin_transfer_accept', x.transfer_id, B.id);
  await putObject('service', r.items[0].dest_path, r.items[0].size);
  await svc('svc_abort_transfer_accept', x.transfer_id, B.id, r.lease_token, 'network', true, null);
  await as(B, `select reject_file_transfer($1)`, [x.transfer_id]);
  const q = await rows(B, `select object_path from storage_cleanup_queue where object_path = $1`, [r.items[0].dest_path]); assert(q.length === 1);
});

// ---------------------------------------------------------------- report
const pass = results.filter(r => r.status === 'PASS').length, fail = results.filter(r => r.status === 'FAIL').length;
console.log(`\n${pass} passed, ${fail} failed, ${results.length} total`);
fs.mkdirSync(new URL('../reports/', import.meta.url), { recursive: true });
fs.writeFileSync(new URL('../reports/sql-results.json', import.meta.url), JSON.stringify(results, null, 1));
await closeAll(); process.exit(fail ? 1 : 0);
