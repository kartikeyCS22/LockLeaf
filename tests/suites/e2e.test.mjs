// End-to-end tests through the real LockLeaf UI in headless Chrome, with two (and three) accounts.
import { STACK, APP } from '../lib/paths.mjs';
import { launch, preparePage, login, BASE, sql, sleep } from '../lib/browser.mjs';
import fs from 'node:fs';
const F = STACK + '/fixtures/'; const SHOTS = STACK + '/shots/e2e/'; fs.mkdirSync(SHOTS, { recursive: true });
const results = []; let section = '';
const only = process.argv[2] ? new Set(process.argv[2].split(',')) : null;
async function t(name, fn) {
  try { const ev = await fn(); results.push({ section, name, status: 'PASS', evidence: ev ?? '' }); console.log('PASS', name, ev ? '— ' + ev : ''); }
  catch (e) { results.push({ section, name, status: 'FAIL', evidence: e.message.split('\n')[0] }); console.log('FAIL', name, '—', e.message.split('\n')[0]); console.log('   recent console:', (PAGE?.warns || []).slice(-3).join(' || ')); console.log('   http:', (PAGE?.badResponses || []).slice(-3).join(' || ')); try { await PAGE?.screenshot({ path: SHOTS + 'fail-' + name.replace(/\W+/g, '_').slice(0, 60) + '.png' }); } catch { } }
}
const ok = (c, m) => { if (!c) throw new Error(m || 'assertion failed'); };
let PAGE = null;
const vis = (p, sel, timeout = 15000) => p.waitForSelector(sel, { visible: true, timeout });
async function route(p, hash) { await p.bringToFront(); await p.evaluate(h => { location.hash = h; }, hash); await sleep(150); await p.waitForFunction(() => !document.querySelector('#main .page-skel') && !document.querySelector('#main > .skeleton-list'), { timeout: 20000 }); await sleep(250); }
async function clickText(p, sel, text, timeout = 15000) {
  await p.waitForFunction((s, t) => [...document.querySelectorAll(s)].some(e => e.textContent.replace(/\s+/g, ' ').trim().includes(t) && e.offsetParent !== null && !e.disabled), { timeout }, sel, text);
  await p.evaluate((s, t) => [...document.querySelectorAll(s)].find(e => e.textContent.replace(/\s+/g, ' ').trim().includes(t) && e.offsetParent !== null && !e.disabled).click(), sel, text);
}
// The app scrolls results into view smoothly; wait until scrolling stops so a click lands where it was aimed.
const settled = p => p.waitForFunction(() => new Promise(r => { const y = scrollY; setTimeout(() => r(scrollY === y), 120); }), { timeout: 5000 }).catch(() => {});
const modalOk = async p => { await vis(p, 'dialog[open] [data-ok]'); await p.click('dialog[open] [data-ok]'); };
const dialogClosed = p => p.waitForFunction(() => !document.querySelector('dialog.modal[open]'), { timeout: 30000 });
const toast = (p, re, timeout = 30000) => p.waitForFunction(r => [...document.querySelectorAll('.toast')].some(x => new RegExp(r, 'i').test(x.textContent)), { timeout }, re.source);
const text = (p, sel) => p.$eval(sel, e => e.textContent.replace(/\s+/g, ' ').trim());
async function rowMenu(p, name, act) {
  await p.waitForFunction(n => [...document.querySelectorAll('[data-id] .fn, [data-id] .card-name')].some(e => e.textContent.trim() === n), { timeout: 15000 }, name);
  await p.evaluate(n => [...document.querySelectorAll('[data-id]')].find(r => r.querySelector('.fn, .card-name')?.textContent.trim() === n).querySelector('[data-row-act=more]').click(), name);
  await vis(p, `.popover-menu [data-pick="${act}"]`); await p.click(`.popover-menu [data-pick="${act}"]`);
}
async function pickInPicker(p, names) {
  await vis(p, 'dialog[open] .picker'); await p.waitForSelector('dialog[open] .pick-row', { timeout: 15000 });
  for (const n of names) { await p.evaluate(n => { const r = [...document.querySelectorAll('dialog[open] .pick-row')].find(x => x.querySelector('strong').textContent.trim() === n); if (!r) throw new Error('not in picker: ' + n); const i = r.querySelector('input'); if (!i.checked) i.click(); }, n); }
  await modalOk(p); await dialogClosed(p);
}
const uid = async email => (await sql(`select id from auth.users where email = $1`, [email]))[0].id;
const docId = async (email, name) => (await sql(`select d.id from documents d join auth.users u on u.id = d.user_id where u.email = $1 and d.name = $2 and d.deleted_at is null order by d.created_at limit 1`, [email, name]))[0]?.id;
const until = async (fn, timeout = 30000, step = 400) => { const end = Date.now() + timeout; let v; while (Date.now() < end) { v = await fn(); if (v) return v; await sleep(step); } throw new Error('timed out waiting'); };

const browser = await launch();
const A = await preparePage(await browser.newPage()); PAGE = A;
const ctxB = await browser.createBrowserContext(); const B = await preparePage(await ctxB.newPage());
const A_EMAIL = 'asha.k@gmail.com', B_EMAIL = 'ben.r@gmail.com';

// ---------------------------------------------------------------- authentication
section = 'Authentication';
await t('wrong password shows a generic error', async () => {
  await A.goto(BASE + '/login.html', { waitUntil: 'networkidle0' }); await A.type('#email', A_EMAIL); await A.type('#password', 'wrong-pass');
  await A.click('#authForm button[type=submit]'); await A.waitForFunction(() => /Incorrect email or password/.test(document.querySelector('#msg')?.textContent || ''), { timeout: 10000 });
});
await t('protected dashboard redirects to sign-in when signed out', async () => { const p = await preparePage(await (await browser.createBrowserContext()).newPage()); await p.goto(BASE + '/dashboard.html', { waitUntil: 'networkidle0' }); ok(/login\.html/.test(p.url()), p.url()); await p.close(); });
await t('sign in and load the shell with grouped navigation', async () => {
  await login(A, A_EMAIL); const groups = await A.$$eval('.nav-label', els => els.map(e => e.textContent)); ok(groups.length === 5, groups.join());
  const ev = await sql(`select count(*)::int c from security_events e join auth.users u on u.id = e.user_id where u.email = $1 and event_type = 'login'`, [A_EMAIL]); ok(ev[0].c >= 1, 'login not recorded');
  return groups.join(' / ');
});

// ---------------------------------------------------------------- uploads
section = 'Uploads and integrity';
await t('upload 8 files; oversize and disallowed types are refused in the queue', async () => {
  await route(A, '#/files'); await A.click('[data-go=upload]'); await vis(A, '#uploadDialog');
  const input = await A.$('#pickFiles');
  await input.uploadFile(...['invoice.pdf', 'report-v1.pdf', 'report-v2.pdf', 'minutes.docx', 'photo.png', 'big20.pdf', 'exact25.pdf', 'over25.pdf', 'tool.exe', 'ids.txt'].map(f => F + f));
  await A.waitForFunction(() => document.querySelectorAll('#uploadList li.q-done').length >= 8 && !document.querySelector('#uploadList li.q-uploading, #uploadList li.q-queued, #uploadList li.q-hashing, #uploadList li.q-saving'), { timeout: 120000 });
  const errs = await A.$$eval('#uploadList li.q-error', els => els.map(e => e.textContent.replace(/\s+/g, ' ')));
  ok(errs.length === 2 && errs.some(e => /over25.*larger than the 25 MB limit/.test(e)) && errs.some(e => /tool\.exe.*not allowed/.test(e)), errs.join(' | '));
  await A.click('#uploadDialog [data-close]'); return '8 uploaded; over25.pdf and tool.exe refused';
});
await t('every upload has a SHA-256 checksum, verified after upload', async () => {
  const r = await until(async () => { const x = await sql(`select name, content_hash, integrity_status from documents d join auth.users u on u.id = d.user_id where u.email = $1`, [A_EMAIL]); return x.length === 8 && x.every(d => d.integrity_status === 'verified') && x; }, 60000);
  ok(r.every(d => /^[0-9a-f]{64}$/.test(d.content_hash))); return `${r.length} verified`;
});
await t('document text indexed for search (PDF and DOCX)', async () => {
  const r = await until(async () => { const x = await sql(`select name, text_status, page_count from documents d join auth.users u on u.id = d.user_id where u.email = $1 and name in ('report-v1.pdf','minutes.docx','invoice.pdf')`, [A_EMAIL]); return x.every(d => d.text_status === 'indexed') && x; }, 60000);
  return r.map(d => `${d.name}: ${d.page_count}p`).join(', ');
});
await t('classification suggestions created locally (never auto-applied)', async () => {
  const r = await until(async () => { const x = await sql(`select name, classification->>'category' c, classification->>'status' s, doc_category, folder_id from documents d join auth.users u on u.id = d.user_id where u.email = $1 and name = 'invoice.pdf'`, [A_EMAIL]); return x[0]?.c && x[0]; }, 60000);
  ok(r.c === 'invoices' && r.s === 'pending' && r.doc_category === null && r.folder_id === null, JSON.stringify(r)); return JSON.stringify(r);
});
await t('Smart Classification badge reflects pending suggestions', async () => { await route(A, '#/overview'); await A.waitForFunction(() => { const b = document.querySelector('[data-badge=review]'); return b && !b.hidden && +b.textContent > 0; }, { timeout: 40000 }); return await text(A, '[data-badge=review]'); });

// ---------------------------------------------------------------- organisation
section = 'Tags, details, collections, search';
await t('bulk select two files and add a new tag', async () => {
  await route(A, '#/files');
  for (const n of ['invoice.pdf', 'report-v1.pdf']) await A.evaluate(n => [...document.querySelectorAll('tr[data-id]')].find(r => r.querySelector('.fn').textContent.trim() === n).querySelector('[data-select]').click(), n);
  ok((await text(A, '.bulk-count')).startsWith('2 selected'), await text(A, '.bulk-count'));
  await A.click('[data-bulk=tag]'); await vis(A, 'dialog[open] [name=newtag]'); await A.type('dialog[open] [name=newtag]', 'Tax 2025'); await modalOk(A); await dialogClosed(A);
  const r = await until(async () => { const x = await sql(`select count(*)::int c from document_tags dt join tags t on t.id = dt.tag_id where t.name = 'Tax 2025'`); return x[0].c === 2 && x; });
  return '2 tagged';
});
await t('details panel: set category and description', async () => {
  await rowMenu(A, 'invoice.pdf', 'details'); await vis(A, '.side-drawer');
  await A.select('.side-drawer [data-d-field=doc_category]', 'finance'); await toast(A, /Category saved/);
  await A.type('.side-drawer [data-d-field=description]', 'GST invoice for March'); await A.click('.side-drawer [data-d=save-desc]'); await toast(A, /Description saved/);
  const r = await sql(`select doc_category, description from documents where name = 'invoice.pdf'`); ok(r[0].doc_category === 'finance' && r[0].description === 'GST invoice for March', JSON.stringify(r));
  await A.keyboard.press('Escape');
});
await t('review and apply a classification suggestion', async () => {
  await route(A, '#/classify'); await vis(A, '.suggestion-card');
  const name = await A.$eval('.suggestion-card .file-name-btn strong', e => e.textContent.trim());
  await A.click('.suggestion-card [data-k=apply]'); await toast(A, /Classification applied/);
  const r = await until(async () => { const x = await sql(`select classification->>'status' s, doc_category from documents where name = $1`, [name]); return x[0].s === 'applied' && x[0]; });
  return `${name} → ${r.doc_category}`;
});
let tagId;
await t('create a smart collection from rules and see matching files', async () => {
  tagId = (await sql(`select id from tags where name = 'Tax 2025'`))[0].id;
  await route(A, '#/collections'); await clickText(A, '#main [data-c=new]', 'New collection');
  await vis(A, 'dialog[open] [name=name]'); await A.type('dialog[open] [name=name]', 'Tax docs'); await A.click('dialog[open] [name=kind][value=smart]');
  await A.evaluate(id => document.querySelector(`dialog[open] [name=tags][value="${id}"]`).click(), tagId); await modalOk(A); await dialogClosed(A);
  await A.waitForFunction(() => location.hash.startsWith('#/collections/'), { timeout: 10000 }); await A.waitForSelector('tr[data-id]', { timeout: 15000 });
  const n = await A.$$eval('tr[data-id]', r => r.length); ok(n === 2, `${n} files`); return `${n} files matched the tag rule`;
});
await t('advanced search by tag preset', async () => {
  await route(A, '#/search/@tag=' + tagId); await A.waitForFunction(() => /2 files found/.test(document.querySelector('#rcount')?.textContent || ''), { timeout: 15000 });
});
await t('full-text search finds words inside a PDF and opens the page', async () => {
  await route(A, '#/search'); await A.click('[data-seg=mode][data-value=text]'); await A.type('#sq', 'revenue exports');
  await vis(A, '.text-hit'); const hit = await text(A, '.text-hit'); ok(/report-v1\.pdf/.test(hit) && /Page 2/.test(hit), hit);
  ok(await A.$eval('.text-hit mark', m => m.textContent.toLowerCase()) === 'revenue');
  await A.click('.text-hit'); await vis(A, '#viewer .v-page canvas', 20000); await A.waitForFunction(() => document.querySelector('#vPage')?.value === '2', { timeout: 10000 });
  return hit.slice(0, 90);
});
await t('PDF annotations: highlight selected text and bookmark, saved and reloaded', async () => {
  await A.waitForFunction(() => document.querySelectorAll('#viewer .textLayer span').length > 0, { timeout: 15000 });
  await A.evaluate(() => { const span = [...document.querySelectorAll('#viewer .textLayer span')].find(s => /revenue/.test(s.textContent)); const r = document.createRange(); r.selectNodeContents(span); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r); document.dispatchEvent(new Event('selectionchange')); });
  await vis(A, '#selTools [data-v=hl]'); await A.click('#selTools [data-v=hl]'); await toast(A, /Highlight saved/);
  await A.click('[data-v=bookmark]'); await modalOk(A); await toast(A, /Bookmark saved/);
  await A.click('[data-v=close]');
  const id = await docId(A_EMAIL, 'report-v1.pdf'); const rows = await sql(`select kind, page_number, quote from pdf_annotations where document_id = $1 order by kind`, [id]);
  ok(rows.length === 2 && rows.some(r => r.kind === 'highlight' && /revenue/i.test(r.quote)), JSON.stringify(rows));
  await route(A, '#/files'); await rowMenu(A, 'report-v1.pdf', 'open'); await A.waitForFunction(() => document.querySelectorAll('#vList .anno-item').length === 2, { timeout: 20000 }).catch(async () => { await A.click('[data-v=side]'); await A.waitForFunction(() => document.querySelectorAll('#vList .anno-item').length === 2, { timeout: 10000 }); });
  await A.click('[data-v=close]'); return 'highlight + bookmark persisted';
});

// ---------------------------------------------------------------- transfers
section = 'Account-to-account transfers (UI)';
const verifyMsg = async email => { await A.$eval('#rcpt', e => { e.value = ''; }); await A.type('#rcpt', email); await A.click('#verifyBtn'); await A.waitForFunction(() => { const m = document.querySelector('#rcptMsg')?.textContent || ''; return m && !/Checking/.test(m); }, { timeout: 10000 }); return text(A, '#rcptMsg'); };
await t('recipient verification messages (exact wording)', async () => {
  await route(A, '#/send');
  const nf = await verifyMsg('nobody.here@gmail.com'); ok(nf === 'No LockLeaf account is registered with this Gmail address.', nf);
  const inv = await verifyMsg('not-an-email'); ok(/valid Gmail address/.test(inv), inv);
  const self = await verifyMsg(A_EMAIL); ok(/own account/.test(self), self);
  const found = await verifyMsg(B_EMAIL); ok(found === 'LockLeaf account found. You can send files to this user.', found);
  ok(/Ben Rao/.test(await text(A, '.person-card')));
  return 'not found / invalid / self / found';
});
let T1;
await t('send two files (including exactly 25 MB) with a message', async () => {
  await A.click('#addFiles'); await pickInPicker(A, ['invoice.pdf', 'exact25.pdf']);
  ok((await text(A, '.send-total')).includes('2 files'));
  await A.type('#msg', 'Here are the invoice and the scan.'); await A.click('#sendBtn');
  await A.waitForFunction(() => location.hash.startsWith('#/outgoing/'), { timeout: 15000 }); T1 = (await A.evaluate(() => location.hash)).split('/')[2];
  await vis(A, `#t-${T1}`); ok(/Pending/.test(await text(A, `#t-${T1} .status`))); return T1;
});
await t('recipient is notified and sees the transfer details before accepting', async () => {
  await B.bringToFront(); await login(B, B_EMAIL);
  await B.waitForFunction(() => !document.querySelector('#bellBadge').hidden, { timeout: 15000 });
  await B.click('#bell'); await vis(B, '.bell-panel .note'); const nt = await text(B, '.bell-panel .note');
  ok(/Asha Kumar sent you 2 files/.test(nt), nt); await B.click('.bell-panel .note .note-main');
  await B.waitForFunction(id => location.hash === '#/incoming/' + id, { timeout: 10000 }, T1); await vis(B, `#t-${T1}`);
  const card = await text(B, `#t-${T1}`); ok(/asha\.k@gmail\.com/.test(card) && /invoice\.pdf/.test(card) && /exact25\.pdf/.test(card) && /Here are the invoice/.test(card), card.slice(0, 200));
  const bdocs = await sql(`select count(*)::int c from documents where user_id = $1`, [await uid(B_EMAIL)]); ok(bdocs[0].c === 0, 'files appeared before acceptance');
  return 'notification → transfer card; no files before acceptance';
});
await t('accept: independent, verified copies in Received files', async () => {
  await B.click(`#t-${T1} [data-t=accept]`); await modalOk(B); await toast(B, /Saved 2 files to Received files/, 60000);
  const r = await sql(`select d.name, d.content_hash, d.integrity_status, f.name folder from documents d join folders f on f.id = d.folder_id where d.user_id = $1 order by d.name`, [await uid(B_EMAIL)]);
  const a = await sql(`select name, content_hash from documents where user_id = $1 and name in ('invoice.pdf','exact25.pdf') order by name`, [await uid(A_EMAIL)]);
  ok(r.length === 2 && r.every(d => d.integrity_status === 'verified' && d.folder === 'Received files'), JSON.stringify(r));
  ok(r[0].content_hash === a[0].content_hash && r[1].content_hash === a[1].content_hash, 'hash mismatch');
  return 'SHA-256 of copies equal originals';
});
await t('sender sees Accepted and gets a notification', async () => {
  await route(A, '#/outgoing'); await A.click('[data-seg=tab][data-value=history]'); await vis(A, `#t-${T1}`); ok(/Accepted/.test(await text(A, `#t-${T1} .status`)));
  const n = await sql(`select title from notifications where user_id = $1 and kind = 'transfer_accepted'`, [await uid(A_EMAIL)]); ok(n.length >= 1); return n[0].title;
});
await t('reject flow updates both accounts', async () => {
  await route(A, '#/send'); await A.type('#rcpt', B_EMAIL); await A.click('#verifyBtn'); await A.waitForFunction(() => /found/.test(document.querySelector('#rcptMsg').textContent), { timeout: 10000 });
  await A.click('#addFiles'); await pickInPicker(A, ['report-v1.pdf']); await A.click('#sendBtn'); await A.waitForFunction(() => location.hash.startsWith('#/outgoing/'), { timeout: 15000 });
  const id = (await A.evaluate(() => location.hash)).split('/')[2];
  await route(B, '#/incoming'); await vis(B, `#t-${id}`); await B.click(`#t-${id} [data-t=reject]`); await modalOk(B); await toast(B, /Transfer rejected/);
  const s = await sql(`select status from file_transfers where id = $1`, [id]); ok(s[0].status === 'rejected');
  await route(A, '#/outgoing/' + id); await vis(A, `#t-${id}`); ok(/Rejected/.test(await text(A, `#t-${id} .status`)));
});
await t('cancel flow: sender cancels, recipient sees Cancelled', async () => {
  await route(A, '#/files'); await rowMenu(A, 'minutes.docx', 'send'); await A.waitForFunction(() => location.hash.startsWith('#/send/'), { timeout: 5000 }); await sleep(500);
  ok(/minutes\.docx/.test(await text(A, '#fileBox')), 'prefill failed');
  await A.type('#rcpt', B_EMAIL); await A.click('#verifyBtn'); await A.waitForFunction(() => /found/.test(document.querySelector('#rcptMsg').textContent), { timeout: 10000 });
  await A.click('#sendBtn'); await A.waitForFunction(() => location.hash.startsWith('#/outgoing/'), { timeout: 15000 }); const id = (await A.evaluate(() => location.hash)).split('/')[2];
  await vis(A, `#t-${id} [data-t=cancel]`); await A.click(`#t-${id} [data-t=cancel]`); await modalOk(A); await toast(A, /Transfer cancelled/);
  await route(B, '#/incoming/' + id); await vis(B, `#t-${id}`); ok(/Cancelled/.test(await text(B, `#t-${id} .status`)));
});

// ---------------------------------------------------------------- document workspace
section = 'Document workspace';
await t('PDF tools: merge two library PDFs and save to My Files', async () => {
  await route(A, '#/pdf-tools'); await A.click('[data-p=library]'); await pickInPicker(A, ['invoice.pdf', 'report-v1.pdf']);
  await A.waitForFunction(() => document.querySelectorAll('.source-list li').length === 2, { timeout: 20000 });
  await A.click('[data-run]'); await vis(A, '#results [data-r=save]', 20000); await settled(A); await A.click('#results [data-r=save]'); await toast(A, /Saved 1 file to My Files/, 30000);
  const r = await until(async () => { const x = await sql(`select name, file_size from documents where name like '% (merged).pdf'`); return x.length === 1 && x; }); return `${r[0].name}, ${r[0].file_size} bytes`;
});
await t('PDF tools: rotate a page and save as a new version', async () => {
  await A.click('[data-tool=rotate]'); await A.click('[data-p=library]'); await pickInPicker(A, ['report-v1.pdf']);
  await A.waitForFunction(() => document.querySelectorAll('.page-grid li').length === 3, { timeout: 20000 });
  await A.click('.page-grid li [data-rot="90"]'); await A.click('[data-run]'); await vis(A, '#results [data-r=version]', 20000); await settled(A);
  await A.click('#results [data-r=version]'); await modalOk(A); await toast(A, /Saved as version 2/, 30000);
  const v = await sql(`select count(*)::int c from document_versions where document_id = $1`, [await docId(A_EMAIL, 'report-v1.pdf')]); ok(v[0].c === 1); return 'version 1 archived';
});
await t('version history: restore the original version', async () => {
  const id = await docId(A_EMAIL, 'report-v1.pdf'); const before = (await sql(`select storage_path from document_versions where document_id = $1`, [id]))[0].storage_path;
  await route(A, '#/versions/' + id); await vis(A, '.timeline [data-v=restore]'); ok(/Version 2/.test(await text(A, '.timeline li.current')));
  await A.click('.timeline [data-v=restore]'); await modalOk(A); await toast(A, /Version 1 restored/);
  const now = (await sql(`select storage_path from documents where id = $1`, [id]))[0].storage_path; ok(now === before, 'not restored'); return 'live content is version 1 again';
});
await t('compare two documents: added, removed and changed lines', async () => {
  await route(A, '#/compare');
  await A.click('[data-slot=a] [data-c=lib]'); await pickInPicker(A, ['report-v1.pdf']); await A.click('[data-slot=b] [data-c=lib]'); await pickInPicker(A, ['report-v2.pdf']);
  await A.waitForFunction(() => !document.querySelector('[data-c=run]').disabled, { timeout: 20000 }); await A.click('[data-c=run]'); await vis(A, '.cmp-stats', 30000);
  const s = await A.$$eval('.cmp-stats strong', e => e.map(x => x.textContent)); ok(+s[3] >= 1 && +s[1] >= 1 && +s[2] >= 1, s.join(','));
  ok(await A.$('.diff-row.changed ins') !== null); ok(/Added/.test(await text(A, '.page-cmp'))); return `similar ${s[0]}, +${s[1]} −${s[2]} ~${s[3]}`;
});

// ---------------------------------------------------------------- security
section = 'Security';
let shareUrl;
await t('create a password-protected share link', async () => {
  await route(A, '#/files'); await rowMenu(A, 'invoice.pdf', 'share'); await vis(A, 'dialog[open] [name=pw]'); await A.type('dialog[open] [name=pw]', 'secret-123'); await modalOk(A);
  await vis(A, '#shareUrl'); shareUrl = await A.$eval('#shareUrl', e => e.value); ok(/share\.html#t=/.test(shareUrl)); await A.click('dialog[open] [data-close]'); return shareUrl.replace(/#t=.*/, '#t=…');
});
await t('anonymous visitor: password required, wrong password refused, download works and is logged', async () => {
  const p = await preparePage(await (await browser.createBrowserContext()).newPage()); await p.goto(shareUrl, { waitUntil: 'networkidle0' });
  await vis(p, '#pw'); await p.type('#pw', 'nope-nope'); await p.click('#pwf .btn.primary'); await p.waitForFunction(() => /not correct/.test(document.body.textContent), { timeout: 10000 });
  await p.$eval('#pw', e => { e.value = ''; }); await p.type('#pw', 'secret-123'); await p.click('#pwf .btn.primary'); await vis(p, '[data-a=download]');
  ok(/invoice\.pdf/.test(await text(p, '.share-title'))); await p.click('[data-a=download]');
  const logs = await until(async () => { const x = await sql(`select outcome from share_access_logs order by accessed_at`); return x.some(l => l.outcome === 'downloaded') && x; });
  await p.close(); return logs.map(l => l.outcome).join(' → ');
});
await t('revoking the link blocks the visitor', async () => {
  await route(A, '#/shared'); await vis(A, '.share-list [data-s=revoke]'); await A.click('.share-list [data-s=revoke]'); await modalOk(A); await toast(A, /Link revoked/);
  const p = await preparePage(await (await browser.createBrowserContext()).newPage()); await p.goto(shareUrl, { waitUntil: 'networkidle0' });
  await p.waitForFunction(() => /turned off/.test(document.body.textContent), { timeout: 10000 }); await p.close();
});
await t('Private Vault: set up, encrypt a file, lock, wrong passphrase, unlock, preview', async () => {
  await route(A, '#/vault'); await vis(A, '#vp1'); await A.type('#vp1', 'river-lamp-42-sky'); await A.type('#vp2', 'river-lamp-42-sky'); await A.click('#vok'); await A.click('#vsetup button.primary');
  // Part 4: a new vault shows its recovery key once and must be confirmed
  await vis(A, '#rkText', 30000); await A.click('dialog[open] [name=saved]'); await A.click('dialog[open] [data-ok]'); await dialogClosed(A);
  await vis(A, '#vpick', 30000).catch(() => {}); await A.waitForSelector('#vpick', { timeout: 30000 });
  await (await A.$('#vpick')).uploadFile(F + 'ids.txt'); await toast(A, /Encrypted and stored 1 file/, 30000); await vis(A, '.vault-list li');
  ok(/ids\.txt/.test(await text(A, '.vault-list'))); const item = (await sql(`select storage_path, enc_meta, size_enc from vault_items`))[0];
  const raw = fs.readFileSync(STACK + '/storage-data/vault-documents/' + item.storage_path); ok(!raw.includes(Buffer.from('ABCPE1234F')) && !item.enc_meta.includes('ids'), 'plaintext reached the server');
  await A.click('[data-v=lock]'); await vis(A, '#vp'); await A.type('#vp', 'wrong passphrase'); await A.click('#vunlock button.primary'); await A.waitForFunction(() => /does not unlock/.test(document.querySelector('#verr')?.textContent || ''), { timeout: 20000 });
  await A.$eval('#vp', e => { e.value = ''; }); await A.type('#vp', 'river-lamp-42-sky'); await A.click('#vunlock button.primary'); await vis(A, '.vault-list [data-v=open]', 30000);
  await A.click('.vault-list [data-v=open]'); await vis(A, 'dialog[open] pre.v-code'); ok(/ABCPE1234F/.test(await text(A, 'dialog[open] pre.v-code'))); await A.click('dialog[open] [data-close]');
  const ev = await sql(`select event_type from security_events e join auth.users u on u.id = e.user_id where u.email = $1 and event_type like 'vault%' order by e.created_at`, [A_EMAIL]);
  return `server stores ${item.size_enc} bytes of ciphertext; events: ${[...new Set(ev.map(e => e.event_type))].join(', ')}`;
});
await t('vault locks when you leave the page', async () => { await route(A, '#/overview'); await route(A, '#/vault'); await vis(A, '#vp'); });
await t('Security Centre lists sessions and sign-ins; sign out other sessions', async () => {
  const p2 = await preparePage(await (await browser.createBrowserContext()).newPage()); await login(p2, A_EMAIL);
  await route(A, '#/security'); await vis(A, '#sessions .row-list li'); const n = await A.$$eval('#sessions .row-list li', l => l.length); ok(n >= 2, `${n} sessions`);
  ok(await A.$('#sessions .status.s-current') !== null, 'current session not marked');
  await A.click('#sessions [data-s=others]'); await modalOk(A); await toast(A, /other sessions were signed out/);
  await p2.evaluate(() => { location.hash = '#/files'; }); await p2.reload({ waitUntil: 'networkidle0' }); await sleep(1500);
  ok(/login\.html/.test(p2.url()), 'other session still signed in: ' + p2.url()); await p2.close(); return `${n} sessions before; other device signed out`;
});

// ---------------------------------------------------------------- housekeeping
section = 'Activity, recycle bin, duplicates, settings';
await t('activity shows events; clearing keeps files and the security log', async () => {
  await route(A, '#/activity'); await vis(A, '.act-item'); const before = await A.$$eval('.act-item', l => l.length);
  const docs = (await sql(`select count(*)::int c from documents where user_id = $1`, [await uid(A_EMAIL)]))[0].c;
  await A.click('[data-a=clear]'); await modalOk(A); await toast(A, /Cleared/); await vis(A, '#actList .empty');
  const after = (await sql(`select count(*)::int c from documents where user_id = $1`, [await uid(A_EMAIL)]))[0].c; ok(after === docs, 'files changed');
  const ev = await sql(`select count(*)::int c from security_events where event_type = 'activity_cleared'`); ok(ev[0].c >= 1); return `${before} entries cleared, ${docs} files untouched`;
});
await t('delete → recycle bin → restore → delete forever removes the stored object', async () => {
  await route(A, '#/files'); await rowMenu(A, 'report-v2.pdf', 'delete'); await modalOk(A); await toast(A, /recycle bin/);
  await route(A, '#/trash'); await vis(A, 'tr[data-id]'); ok(/report-v2\.pdf/.test(await text(A, '#fileList')));
  await A.click('tr[data-id] [data-row-act=restore]'); await toast(A, /File restored/); ok((await sql(`select deleted_at from documents where name = 'report-v2.pdf'`))[0].deleted_at === null);
  const path = (await sql(`select storage_path from documents where name = 'report-v2.pdf'`))[0].storage_path;
  await route(A, '#/files'); await rowMenu(A, 'report-v2.pdf', 'delete'); await modalOk(A); await toast(A, /recycle bin/);
  await route(A, '#/trash'); await vis(A, 'tr[data-id] [data-row-act=purge]'); await A.click('tr[data-id] [data-row-act=purge]'); await modalOk(A); await toast(A, /Deleted permanently/);
  const gone = await until(async () => { const d = await sql(`select 1 from documents where storage_path = $1`, [path]); const o = await sql(`select 1 from storage.objects where name = $1`, [path]); const q = await sql(`select 1 from storage_cleanup_queue where object_path = $1`, [path]); return !d.length && !o.length && !q.length; });
  return 'row, object and queue entry all gone';
});
await t('make a copy, then find it as a SHA-256 duplicate and move it to the bin', async () => {
  await route(A, '#/files'); await rowMenu(A, 'photo.png', 'copy'); await modalOk(A); await toast(A, /Copied to/);
  await route(A, '#/insights/duplicates'); await vis(A, '.dup-group'); ok(/photo/.test(await text(A, '.dup-group')));
  await A.click('.dup-group [data-dup=keep-oldest]'); await A.click('[data-dup=delete]'); await modalOk(A); await toast(A, /Moved 1 file/);
  const r = await sql(`select name, deleted_at is not null trashed from documents where name like 'photo%' order by created_at`); ok(r.length === 2 && !r[0].trashed && r[1].trashed, JSON.stringify(r)); return r.map(x => x.name + (x.trashed ? ' (bin)' : '')).join(', ');
});
await t('storage insights show real usage and charts', async () => { await route(A, '#/insights'); await vis(A, '.usage-figures'); const t1 = await text(A, '.usage-figures'); ok(/Used/.test(t1) && await A.$$eval('.mc-col', c => c.length) === 12); return t1.slice(0, 80); });
await t('settings: preferences saved; account deletion request recorded and cancelled', async () => {
  await route(A, '#/settings'); await A.click('[data-pref=autoClassify]'); await toast(A, /Setting saved/);
  ok((await sql(`select preferences->>'autoClassify' v from profiles p join auth.users u on u.id = p.id where u.email = $1`, [A_EMAIL]))[0].v === 'false');
  await A.click('[data-pref=autoClassify]'); await toast(A, /Setting saved/);
  await A.click('[data-s=delreq]'); await modalOk(A); await toast(A, /Deletion request recorded/); await vis(A, '[data-s=cancel-del]');
  await A.click('[data-s=cancel-del]'); await modalOk(A); await toast(A, /cancelled/);
  const r = await sql(`select status from account_deletion_requests`); ok(r[0].status === 'cancelled');
});
await t('notifications page lists transfer updates', async () => { await route(A, '#/notifications'); await vis(A, '.note'); const n = await A.$$eval('.note', l => l.length); ok(n >= 2); return `${n} notifications`; });

// ---------------------------------------------------------------- audit of every view
section = 'Interface audit (all views, 3 widths)';
const VIEWS = ['overview', 'files', 'recent', 'favourites', 'collections', 'send', 'incoming', 'outgoing', 'trash', 'classify', 'tags', 'insights', 'insights/duplicates', 'activity', 'search', 'pdf-tools', 'compare', 'versions', 'security', 'vault', 'shared', 'notifications', 'settings'];
const audit = [];
for (const w of [375, 768, 1440]) {
  await A.setViewport({ width: w, height: 900 });
  for (const v of VIEWS) {
    const errsBefore = A.errors.length;
    await route(A, '#/' + v);
    if (!(await A.$('#main'))) throw new Error(`#main missing on ${v} @${w}: ${A.url()} :: ${A.errors.slice(-5).join(' | ')}`);
    const r = await A.evaluate(() => {
      const overflow = document.documentElement.scrollWidth - window.innerWidth;
      const unnamed = [...document.querySelectorAll('#main button, #main a, .topbar button')].filter(b => b.offsetParent !== null && !(b.textContent.trim() || b.getAttribute('aria-label') || b.title)).map(b => b.outerHTML.slice(0, 80));
      const errorBox = !!document.querySelector('#main .error-state');
      const undef = /\bundefined\b|\bNaN\b|\[object Object\]/.test(document.querySelector('#main').innerText);
      return { overflow, unnamed, errorBox, undef, h1: document.querySelector('#main h1')?.textContent };
    });
    const newErrs = A.errors.slice(errsBefore).filter(e => !/WebSocket|realtime|favicon|net::ERR_FAILED/i.test(e));
    audit.push({ w, v, ...r, errors: newErrs });
    if (w !== 768 || ['overview', 'files', 'send', 'vault', 'insights', 'security'].includes(v)) await A.screenshot({ path: `${SHOTS}${v.replace('/', '_')}-${w}.png`, fullPage: w !== 1440 });
  }
}
const bad = audit.filter(a => a.overflow > 1 || a.unnamed.length || a.errorBox || a.undef || a.errors.length || !a.h1);
await t('no horizontal overflow, unnamed controls, error states or console errors on any view', async () => {
  ok(!bad.length, JSON.stringify(bad.slice(0, 4))); return `${audit.length} view/width combinations checked`;
});
await t('dark theme renders every view without errors', async () => {
  await A.setViewport({ width: 1440, height: 900 }); await A.evaluate(() => localStorage.setItem('ll-theme', 'dark')); await A.reload({ waitUntil: 'networkidle0' });
  const errs = []; for (const v of ['overview', 'files', 'send', 'security', 'insights']) { const before = A.errors.length; await route(A, '#/' + v); errs.push(...A.errors.slice(before)); await A.screenshot({ path: `${SHOTS}${v}-dark.png` }); }
  await A.evaluate(() => localStorage.setItem('ll-theme', 'light')); ok(!errs.filter(e => !/WebSocket|realtime/i.test(e)).length, errs.join(' | '));
});
await t('keyboard: Ctrl+K focuses search; Escape closes dialogs', async () => {
  await route(A, '#/files'); await A.keyboard.down('Control'); await A.keyboard.press('KeyK'); await A.keyboard.up('Control');
  ok(await A.evaluate(() => document.activeElement?.id === 'search'));
  await A.click('#main'); await A.click('[data-go=newfolder]'); await vis(A, 'dialog[open]'); await A.keyboard.press('Escape'); await dialogClosed(A);
});

const pass = results.filter(r => r.status === 'PASS').length;
console.log(`\n${pass}/${results.length} passed`);
fs.writeFileSync(STACK + '/reports/e2e-results.json', JSON.stringify({ results, audit }, null, 1));
await browser.close(); process.exit(pass === results.length ? 0 : 1);
