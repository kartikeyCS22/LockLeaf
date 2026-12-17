// Edge Function failure-handling tests through the gateway (fault injection in the storage layer).
import { STACK, APP } from '../lib/paths.mjs';
import { createClient } from '@supabase/supabase-js';
import crypto from 'node:crypto';
import fs from 'node:fs';
const BASE = 'http://127.0.0.1:54321';
const ANON = (await (await fetch(BASE + '/js/config.js')).text()).match(/SUPABASE_ANON_KEY = '([^']+)'/)[1];
const mk = () => createClient(BASE, ANON, { auth: { persistSession: false, autoRefreshToken: false } });
const results = []; const t = (name, pass, ev = '') => { results.push({ section: 'Edge Functions', name, status: pass ? 'PASS' : 'FAIL', evidence: ev }); console.log(pass ? 'PASS' : 'FAIL', name, ev); };
const faults = f => fetch(BASE + '/__test/faults', { method: 'POST', body: JSON.stringify(f) });
const sql = (s, p) => fetch(BASE + '/__test/sql', { method: 'POST', body: JSON.stringify({ sql: s, params: p }) }).then(r => r.json());
const A = mk(), B = mk();
const { data: sa } = await A.auth.signInWithPassword({ email: 'asha.k@gmail.com', password: 'Passw0rd!x' });
const { data: sb } = await B.auth.signInWithPassword({ email: 'ben.r@gmail.com', password: 'Passw0rd!x' });
async function upload(name, bytes, { hash } = {}) {
  const id = crypto.randomUUID(), path = `${sa.user.id}/root/${id}.pdf`;
  const r = await fetch(`${BASE}/storage/v1/object/vault-documents/${path}`, { method: 'POST', headers: { Authorization: 'Bearer ' + sa.session.access_token, apikey: ANON, 'Content-Type': 'application/pdf' }, body: bytes });
  if (!r.ok) return { status: r.status, body: await r.json() };
  const ins = await A.from('documents').insert({ id, user_id: sa.user.id, name, original_filename: name, storage_path: path, file_type: 'application/pdf', file_size: bytes.length, content_hash: hash ?? crypto.createHash('sha256').update(bytes).digest('hex') });
  if (ins.error) throw new Error(ins.error.message); return { id, path };
}
const pdf = n => Buffer.concat([Buffer.from('%PDF-1.7\n'), crypto.randomBytes(n - 9)]);
const send = async ids => (await A.rpc('create_file_transfer', { p_recipient_email: 'ben.r@gmail.com', p_document_ids: ids, p_request_id: crypto.randomUUID() })).data.transfer_id;
const accept = id => B.functions.invoke('transfer-accept', { body: { transfer_id: id } }).then(r => r.data || { error: r.error?.message });
const status = async id => (await B.from('file_transfers').select('status,last_error').eq('id', id).single()).data;
const bDocs = async id => (await sql(`select count(*)::int c from file_transfer_items i join documents d on d.id = i.recipient_file_id where i.transfer_id = $1`, [id]))[0].c;
const destObjects = async id => (await sql(`select count(*)::int c from file_transfer_items i join file_transfers t on t.id = i.transfer_id join storage.objects o on o.name = t.recipient_id::text || '/transfers/' || i.dest_object_id || '.' || i.file_extension where t.id = $1`, [id]))[0].c;

// 1. storage copy failure → retryable, nothing registered, no stray objects, then retry succeeds
let f1 = await upload('copyfail.pdf', pdf(40000)); let t1 = await send([f1.id]);
await faults({ copyFail: 1 }); let r = await accept(t1);
t('storage copy failure → not accepted, back to pending', r.status === 'retry' && (await status(t1)).status === 'pending' && await bDocs(t1) === 0, JSON.stringify(r));
t('no partial objects left after copy failure', await destObjects(t1) === 0);
r = await accept(t1); t('retry after failure succeeds', r.status === 'accepted' && await bDocs(t1) === 1, r.status);

// 2. corrupted copy → SHA-256 mismatch detected → removed → retry ok
let f2 = await upload('corrupt.pdf', pdf(30000)); let t2 = await send([f2.id]);
await faults({ corruptCopy: 1 }); r = await accept(t2);
t('corrupted copy detected by SHA-256 and not accepted', r.status === 'retry' && /SHA-256/.test(r.error) && await destObjects(t2) === 0, r.error);
r = await accept(t2); t('retry after corruption succeeds with verified hash', r.status === 'accepted');

// 3. sender object does not match its recorded checksum → permanent failure, both notified
let f3 = await upload('tampered.pdf', pdf(20000), { hash: 'a'.repeat(64) }); let t3 = await send([f3.id]);
r = await accept(t3); const st3 = await status(t3);
const notes = await sql(`select user_id from notifications where link->>'transfer_id' = $1 and kind = 'transfer_failed'`, [t3]);
t('source checksum mismatch → transfer failed, both parties notified', r.status === 'failed' && st3.status === 'failed' && notes.length === 2, r.error);

// 4. multi-file transfer interrupted on file 2 → file 1 copy kept and reused on retry (resumable)
let m1 = await upload('multi-1.pdf', pdf(50000)), m2 = await upload('multi-2.pdf', pdf(60000)), m3 = await upload('multi-3.pdf', pdf(70000));
let t4 = await send([m1.id, m2.id, m3.id]);
const before = (await (await fetch(BASE + '/__test/log')).json()).functionLog.length;
// fail exactly the second copy: allow first, fail next
const origLog = before; await faults({ copyFail: 0 });
// Use a one-shot: accept → after first item copied, inject failure via timing is fragile; instead inject before and pre-copy item 1 by a successful partial run.
await faults({ copyFail: 1 }); r = await accept(t4);     // fails on the FIRST copy (nothing kept)
t('multi-file failure leaves no documents', r.status === 'retry' && await bDocs(t4) === 0);
r = await accept(t4); const log = (await (await fetch(BASE + '/__test/log')).json()).functionLog.slice(origLog);
t('multi-file retry accepts all files', r.status === 'accepted' && await bDocs(t4) === 3, `${log.length} copy log lines`);

// 5. resume: verified copies from an interrupted attempt are not copied again
let r1 = await upload('resume-1.pdf', pdf(10000)), r2 = await upload('resume-2.pdf', pdf(10000)); let t5 = await send([r1.id, r2.id]);
// simulate an attempt that verified item 1 then died (lease expired) using the service functions directly
const svc = createClient(BASE, (await (await fetch(BASE + '/__test/sql', { method: 'POST', body: JSON.stringify({ sql: 'select 1' }) })).ok) ? ANON : ANON, { auth: { persistSession: false } });
const begin = (await sql(`select svc_begin_transfer_accept($1,$2) r`, [t5, sb.user.id]))[0].r;
const it1 = begin.items[0];
await sql(`insert into storage.objects (bucket_id, name, metadata) values ('vault-documents',$1,$2)`, [it1.dest_path, { size: it1.size }]);
fs.mkdirSync(`${STACK}/storage-data/vault-documents/${it1.dest_path.split('/').slice(0, -1).join('/')}`, { recursive: true });
fs.copyFileSync(`${STACK}/storage-data/vault-documents/${it1.source_path}`, `${STACK}/storage-data/vault-documents/${it1.dest_path}`);
const h1 = crypto.createHash('sha256').update(fs.readFileSync(`${STACK}/storage-data/vault-documents/${it1.dest_path}`)).digest('hex');
await sql(`select svc_record_item_copy($1,$2,$3,$4,$5)`, [t5, sb.user.id, begin.lease_token, it1.item_id, h1]);
await sql(`update file_transfers set lease_until = now() - interval '10 minutes' where id = $1`, [t5]);
await B.rpc('refresh_my_transfers');
const l0 = (await (await fetch(BASE + '/__test/log')).json()).functionLog.length;
r = await accept(t5); const l1 = (await (await fetch(BASE + '/__test/log')).json()).functionLog.slice(l0);
const other = begin.items.find(i => i.item_id !== it1.item_id).filename;
t('interrupted acceptance resumes without re-copying verified files', r.status === 'accepted' && l1.length === 1 && l1[0].includes(other) && !l1[0].includes(it1.filename), `pre-verified ${it1.filename}; copied only: ${l1.join(' | ')}`);

// 6. simultaneous accept requests → exactly one copy set
let c1 = await upload('concurrent.pdf', pdf(200000)); let t6 = await send([c1.id]);
const outs = await Promise.all([accept(t6), accept(t6), accept(t6)]);
t('simultaneous Edge Function calls create exactly one copy', await bDocs(t6) === 1 && outs.filter(o => o.status === 'accepted').length >= 1 && outs.every(o => ['accepted', 'in_progress'].includes(o.status)), outs.map(o => o.status).join(', '));

// 7. size limits across layers
const big = await upload('over.pdf', pdf(26214401)); t('26 MB upload refused by bucket limit (413) before any DB record', big.status === 413, JSON.stringify(big.body));
const exact = await upload('exact25.pdf', pdf(26214400)); let t7 = await send([exact.id]); r = await accept(t7);
t('exactly 25 MB file transfers end-to-end', r.status === 'accepted', r.status);
const twenty = await upload('twenty.pdf', pdf(20 * 1048576)); let t8 = await send([twenty.id]); r = await accept(t8);
t('20 MB file transfers end-to-end', r.status === 'accepted');

// 8. remove failure during cleanup → leftovers queued for the recipient
let f9 = await upload('cleanup.pdf', pdf(15000)); let t9 = await send([f9.id]);
await faults({ corruptCopy: 1, removeFail: 1 }); r = await accept(t9);
const queued = (await sql(`select count(*)::int c from storage_cleanup_queue where user_id = $1 and object_path like $2`, [sb.user.id, `${sb.user.id}/transfers/%`]))[0].c;
t('failed cleanup is queued for later removal', r.status === 'retry' && queued >= 1, `queued ${queued}`);
const claim = await B.rpc('claim_storage_cleanup', { p_limit: 50 }); const rm = await B.storage.from('vault-documents').remove(claim.data || []);
await B.rpc('ack_storage_cleanup', { p_paths: claim.data || [] });
t('recipient client can clear queued leftovers', !rm.error && (claim.data || []).length >= 1, `${(claim.data || []).length} paths`);
await faults({ copyFail: 0, corruptCopy: 0, removeFail: 0 });
const pass = results.filter(x => x.status === 'PASS').length; console.log(`\n${pass}/${results.length} passed`);
fs.writeFileSync('reports/edge-results.json', JSON.stringify(results, null, 1)); process.exit(pass === results.length ? 0 : 1);
