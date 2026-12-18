import { createClient } from '@supabase/supabase-js';
import crypto from 'node:crypto';
const BASE = 'http://127.0.0.1:54321';
const cfg = await (await fetch(BASE + '/js/config.js')).text(); const ANON = cfg.match(/SUPABASE_ANON_KEY = '([^']+)'/)[1];
const mk = () => createClient(BASE, ANON, { auth: { persistSession: false, autoRefreshToken: false } });
const ok = (label, cond, extra = '') => { console.log(cond ? 'PASS' : 'FAIL', label, extra); if (!cond) process.exitCode = 1; };
const A = mk(), B = mk();
const sa = await A.auth.signInWithPassword({ email: 'asha.k@gmail.com', password: 'Passw0rd!x' }); ok('A signs in', !sa.error, sa.error?.message);
const sb = await B.auth.signInWithPassword({ email: 'ben.r@gmail.com', password: 'Passw0rd!x' }); ok('B signs in', !sb.error);
const bad = await mk().auth.signInWithPassword({ email: 'asha.k@gmail.com', password: 'nope' }); ok('wrong password refused', !!bad.error, bad.error?.message);
const uid = sa.data.user.id, token = sa.data.session.access_token;
async function upload(client, tok, name, bytes, type = 'application/pdf') {
  const id = crypto.randomUUID(), ext = name.split('.').pop(), path = `${(await client.auth.getUser()).data.user.id}/root/${id}.${ext}`;
  const r = await fetch(`${BASE}/storage/v1/object/vault-documents/${path}`, { method: 'POST', headers: { Authorization: 'Bearer ' + tok, apikey: ANON, 'x-upsert': 'false', 'Content-Type': type }, body: bytes });
  if (!r.ok) throw new Error('upload ' + r.status + ' ' + await r.text());
  const hash = crypto.createHash('sha256').update(bytes).digest('hex');
  const ins = await client.from('documents').insert({ id, user_id: (await client.auth.getUser()).data.user.id, name, original_filename: name, storage_path: path, file_type: type, file_extension: ext, file_size: bytes.length, content_hash: hash });
  if (ins.error) throw new Error(ins.error.message); return { id, path, hash };
}
const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), crypto.randomBytes(5000)]);
const d1 = await upload(A, token, 'Smoke test.pdf', pdf); ok('upload + register document', !!d1.id);
const list = await A.from('documents').select('*, favorites(id)', { count: 'exact' }).is('deleted_at', null).order('created_at', { ascending: false }).range(0, 49);
ok('select with embed + count', !list.error && list.count === 1 && Array.isArray(list.data[0].favorites), list.error?.message);
const fav = await A.from('favorites').insert({ user_id: uid, document_id: d1.id }); ok('insert favourite', !fav.error, fav.error?.message);
const favs = await A.from('documents').select('*, favorites!inner(id)').is('deleted_at', null); ok('inner embed filter', favs.data?.length === 1, favs.error?.message);
const head = await A.from('documents').select('id', { count: 'exact', head: true }).is('deleted_at', null); ok('head count', head.count === 1, JSON.stringify(head.error));
const orq = await A.from('documents').select('id').or(`name.ilike.%smoke%,file_extension.ilike.zip`); ok('or() filter', orq.data?.length === 1, orq.error?.message);
const used = await A.rpc('storage_used'); ok('rpc scalar', used.data === pdf.length, String(used.data));
const sr = await A.rpc('search_documents', { p_query: 'smoke' }).select('*, favorites(id)').order('name'); ok('rpc setof documents with embed', sr.data?.length === 1 && sr.data[0].favorites.length === 1, sr.error?.message);
const su = await A.storage.from('vault-documents').createSignedUrl(d1.path, 60); ok('signed URL', !!su.data?.signedUrl, su.error?.message);
const got = Buffer.from(await (await fetch(su.data.signedUrl)).arrayBuffer()); ok('signed download bytes match', got.equals(pdf));
const dl = await A.storage.from('vault-documents').download(d1.path); ok('authenticated download', dl.data && (await dl.data.arrayBuffer()).byteLength === pdf.length);
const bsu = await B.storage.from('vault-documents').createSignedUrl(d1.path, 60); ok("B cannot sign A's object", !!bsu.error);
const single = await A.from('documents').select('id,name').eq('id', d1.id).single(); ok('single()', single.data?.name === 'Smoke test.pdf');
const maybe = await A.from('documents').select('id').eq('id', crypto.randomUUID()).maybeSingle(); ok('maybeSingle() none', maybe.data === null && !maybe.error, JSON.stringify(maybe.error));
const upd = await A.from('documents').update({ name: 'Smoke renamed.pdf' }).eq('id', d1.id).select().single(); ok('update + return', upd.data?.name === 'Smoke renamed.pdf', upd.error?.message);
const hij = await A.from('documents').update({ storage_path: 'x/y.pdf' }).eq('id', d1.id); ok('storage_path update refused via REST', !!hij.error, hij.error?.message);
// transfer through the real Edge Function code
const v = await A.rpc('verify_transfer_recipient', { p_email: 'ben.r@gmail.com' }); ok('verify recipient', v.data?.status === 'found', JSON.stringify(v.data));
const t = await A.rpc('create_file_transfer', { p_recipient_email: 'ben.r@gmail.com', p_document_ids: [d1.id], p_message: 'Hello Ben', p_request_id: crypto.randomUUID() });
ok('create transfer', t.data?.status === 'created', t.error?.message);
const inc = await B.from('file_transfers').select('id,status,sender_name,sender_email,message,file_transfer_items(id,filename,file_size)').eq('recipient_id', sb.data.user.id);
ok('recipient lists incoming with items', inc.data?.[0]?.file_transfer_items?.length === 1, inc.error?.message);
const star = await B.from('file_transfers').select('*'); ok('select * on column-restricted table is refused (like PostgREST)', !!star.error, star.error?.message);
const acc = await B.functions.invoke('transfer-accept', { body: { transfer_id: t.data.transfer_id } }); ok('accept via Edge Function', acc.data?.status === 'accepted', JSON.stringify(acc.data || acc.error));
const bdocs = await B.from('documents').select('id,name,content_hash,integrity_status,folder_id').is('deleted_at', null);
ok('recipient owns verified copy with same SHA-256', bdocs.data?.[0]?.content_hash === d1.hash && bdocs.data[0].integrity_status === 'verified', JSON.stringify(bdocs.data));
const again = await B.functions.invoke('transfer-accept', { body: { transfer_id: t.data.transfer_id } }); ok('repeat accept idempotent', again.data?.status === 'accepted' && again.data.already);
const an = await mk().functions.invoke('transfer-accept', { body: { transfer_id: t.data.transfer_id } }); ok('anonymous accept refused', an.error || an.data?.status === 'unauthorized');
// share link via Edge Function
const sl = await A.rpc('create_share_link', { p_document_id: d1.id, p_expires_in_hours: 2, p_password: 'secret12', p_allow_download: true });
const anon = mk();
// Visitors call share-access the way share.html does (js/edge.js): the project key on "apikey", and as a Bearer
// token only when it is a legacy JWT key. supabase-js would send a publishable key as Bearer, which the platform refuses.
const visitor = body => fetch(`${BASE}/functions/v1/share-access`, { method: 'POST', headers: { 'Content-Type': 'application/json', apikey: ANON, ...(ANON.startsWith('eyJ') ? { Authorization: 'Bearer ' + ANON } : {}) }, body: JSON.stringify(body) }).then(async r => ({ data: await r.json() }));
const m1 = await visitor({ token: sl.data.token, action: 'meta' }); ok('share needs password', m1.data?.status === 'password_required');
const m2 = await visitor({ token: sl.data.token, password: 'secret12', action: 'download' });
ok('share download URL works', m2.data?.status === 'ok' && (await fetch(m2.data.url)).ok, JSON.stringify(m2.data));
const so = await A.auth.signOut({ scope: 'others' }); ok('signOut others', !so.error);
const bOut = await B.auth.signOut(); const after = await B.from('documents').select('id'); ok('signed-out client sees nothing', (after.data || []).length === 0);
