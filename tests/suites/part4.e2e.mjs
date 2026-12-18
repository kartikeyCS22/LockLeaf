// LockLeaf Part 4 end-to-end tests through the real interface (headless Chrome, separate browser contexts
// for each person and for "another device"). Run on a freshly seeded database with the gateway running;
// KEY_MODE=publishable imitates a project on Supabase's publishable/secret API keys.
import { STACK } from '../lib/paths.mjs';
import { launch, preparePage, login, BASE, sql, sleep } from '../lib/browser.mjs';
import fs from 'node:fs';
const F = STACK + '/fixtures/'; const SHOTS = STACK + '/shots/part4/'; fs.mkdirSync(SHOTS, { recursive: true });
const results = []; let section = ''; let PAGE = null;
async function t(name, fn) {
  try { const ev = await fn(); results.push({ section, name, status: 'PASS', evidence: ev ?? '' }); console.log('PASS', name, ev ? '— ' + ev : ''); }
  catch (e) { results.push({ section, name, status: 'FAIL', evidence: e.message.split('\n')[0] }); console.log('FAIL', name, '—', e.message.split('\n')[0]); console.log('   console:', (PAGE?.warns || []).slice(-3).join(' || ')); console.log('   http:', (PAGE?.badResponses || []).slice(-3).join(' || ')); try { await PAGE?.screenshot({ path: SHOTS + 'fail-' + name.replace(/\W+/g, '_').slice(0, 60) + '.png' }); } catch { } }
}
const ok = (c, m) => { if (!c) throw new Error(m || 'assertion failed'); };
const vis = (p, sel, timeout = 15000) => p.waitForSelector(sel, { visible: true, timeout });
async function route(p, hash) { await p.bringToFront(); await p.evaluate(h => { location.hash = h; }, hash); await sleep(150); await p.waitForFunction(() => !document.querySelector('#main .page-skel') && !document.querySelector('#main > .skeleton-list'), { timeout: 20000 }); await sleep(300); }
const toast = (p, re, timeout = 30000) => p.waitForFunction(r => [...document.querySelectorAll('.toast')].some(x => new RegExp(r, 'i').test(x.textContent)), { timeout }, re.source);
const modalOk = async p => { await vis(p, 'dialog[open] [data-ok]'); await p.click('dialog[open] [data-ok]'); };
const dialogClosed = p => p.waitForFunction(() => !document.querySelector('dialog.modal[open]'), { timeout: 30000 });
const until = async (fn, timeout = 30000, step = 400) => { const end = Date.now() + timeout; let v; while (Date.now() < end) { v = await fn(); if (v) return v; await sleep(step); } throw new Error('timed out waiting'); };
const noOverflow = p => p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
async function upload(p, files) {
  await route(p, '#/files'); await p.click('[data-go=upload]'); await vis(p, '#uploadDialog');
  await (await p.$('#pickFiles')).uploadFile(...files.map(f => F + f));
  await p.waitForFunction(n => document.querySelectorAll('#uploadList li.q-done').length >= n, { timeout: 90000 }, files.length);
  await p.click('#uploadDialog [data-close]'); await dialogClosed(p);
}
async function rowMenu(p, name, act) {
  await p.waitForFunction(n => [...document.querySelectorAll('[data-id] .fn, [data-id] .card-name')].some(e => e.textContent.trim() === n), { timeout: 15000 }, name);
  await p.evaluate(n => [...document.querySelectorAll('[data-id]')].find(r => r.querySelector('.fn, .card-name')?.textContent.trim() === n).querySelector('[data-row-act=more]').click(), name);
  await vis(p, `.popover-menu [data-pick="${act}"]`); await p.click(`.popover-menu [data-pick="${act}"]`);
}

const browser = await launch();
const ctxA = await browser.createBrowserContext(), ctxB = await browser.createBrowserContext();
const A = await preparePage(await ctxA.newPage()); const B = await preparePage(await ctxB.newPage()); PAGE = A;
const KEY_MODE = (await (await fetch(BASE + '/js/config.js')).text()).includes('sb_publishable_') ? 'publishable key' : 'legacy anon key';
console.log('Project key mode:', KEY_MODE);

// ---------------------------------------------------------------- account-to-account sharing
section = 'Sharing between LockLeaf accounts';
await login(A, 'asha.k@gmail.com'); await login(B, 'ben.r@gmail.com');
await upload(A, ['invoice.pdf', 'report-v1.pdf', 'ids.txt']);
let transferId;
await t('sender sends two files to a registered account', async () => {
  const ids = (await sql(`select d.id from documents d join auth.users u on u.id = d.user_id where u.email = 'asha.k@gmail.com' and d.name in ('invoice.pdf','report-v1.pdf')`)).map(r => r.id);
  await route(A, '#/send/' + ids.join(',')); await A.type('#rcpt', 'ben.r@gmail.com'); await A.click('#verifyBtn');
  await A.waitForFunction(() => /account found/i.test(document.querySelector('#rcptMsg')?.textContent || ''), { timeout: 15000 });
  await A.waitForFunction(() => !document.querySelector('#sendBtn').disabled); await A.click('#sendBtn'); await toast(A, /Transfer sent/);
  transferId = (await sql(`select id from file_transfers order by created_at desc limit 1`))[0].id; return transferId;
});
await t('recipient sees the incoming transfer with a badge and accepts it', async () => {
  PAGE = B; await route(B, '#/overview');
  await B.waitForFunction(() => { const b = document.querySelector('[data-badge=incoming]'); return b && !b.hidden && b.textContent === '1'; }, { timeout: 40000 });
  await route(B, '#/incoming'); await vis(B, `[data-tid="${transferId}"] [data-t=accept]`);
  await B.click(`[data-tid="${transferId}"] [data-t=accept]`); await modalOk(B);
  // a second click while copying must not start a second acceptance
  await B.evaluate(id => document.querySelector(`[data-tid="${id}"] [data-t=accept]`)?.click(), transferId);
  await toast(B, /Saved 2 files to Received files/, 60000);
  return 'accepted';
});
await t('after accepting, the transfer is shown in History with links to the files', async () => {
  await B.waitForFunction(id => location.hash.includes(id) && document.querySelector(`[data-tid="${id}"].focus .s-accepted`), { timeout: 20000 }, transferId);
  const sel = await B.$eval('[data-value=history]', b => b.getAttribute('aria-selected')); ok(sel === 'true', 'History tab not selected');
  const links = await B.$$eval(`[data-tid="${transferId}"] [data-open-doc]`, a => a.length); ok(links === 2, links + ' open links'); return 'History tab, 2 "Open" links';
});
await t('received files appear once in the recipient\'s "Received files" folder', async () => {
  const docs = await sql(`select d.name, f.name folder from documents d join folders f on f.id = d.folder_id join auth.users u on u.id = d.user_id where u.email = 'ben.r@gmail.com' and d.deleted_at is null order by d.name`);
  ok(docs.length === 2 && docs.every(d => d.folder === 'Received files'), JSON.stringify(docs));
  await B.click(`[data-tid="${transferId}"] [data-t=folder]`); await B.waitForFunction(() => /#\/files\//.test(location.hash)); await sleep(800);
  const names = await B.$$eval('[data-id] .fn, [data-id] .card-name', e => e.map(x => x.textContent.trim())); ok(names.includes('invoice.pdf') && names.includes('report-v1.pdf'), names.join());
  return docs.map(d => d.name).join(', ');
});
await t('the recipient opens a received PDF and it fits the screen', async () => {
  await B.setViewport({ width: 390, height: 844, deviceScaleFactor: 1 }); await sleep(300);
  await B.evaluate(() => [...document.querySelectorAll('[data-id]')].find(r => r.querySelector('.fn, .card-name')?.textContent.trim() === 'invoice.pdf').querySelector('.fn, .card-name').click());
  await vis(B, '#viewer .v-page canvas', 20000); await sleep(500);
  const m = await B.evaluate(() => ({ page: document.querySelector('.v-page').getBoundingClientRect().width, stage: document.querySelector('#vStage').clientWidth }));
  ok(m.page <= m.stage, JSON.stringify(m)); await B.screenshot({ path: SHOTS + 'viewer-390.png' });
  await B.click('[data-v=close]'); await B.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 }); return `page ${Math.round(m.page)}px in a ${m.stage}px stage`;
});
await t('accepting the same transfer again does not create another copy', async () => {
  const r = await B.evaluate(async id => { const { callFunction } = await import('/js/edge.js'); return (await callFunction('transfer-accept', { transfer_id: id }, { user: true })).data; }, transferId);
  const n = (await sql(`select count(*)::int c from documents d join auth.users u on u.id = d.user_id where u.email = 'ben.r@gmail.com'`))[0].c;
  ok(r.status === 'accepted' && r.already && n === 2, JSON.stringify(r) + ' n=' + n); return 'already accepted, still 2 files';
});
await t('a third account cannot accept someone else\'s transfer', async () => {
  const C = await preparePage(await (await browser.createBrowserContext()).newPage()); await login(C, 'chris.m@gmail.com');
  const r = await C.evaluate(async id => { const { callFunction } = await import('/js/edge.js'); return (await callFunction('transfer-accept', { transfer_id: id }, { user: true })).data; }, transferId);
  await C.close(); ok(r.status === 'forbidden', JSON.stringify(r)); return r.status;
});

// ---------------------------------------------------------------- share links
section = 'Share links';
PAGE = A; let link;
await t('owner creates a share link (no password) and copies it', async () => {
  await route(A, '#/files'); await rowMenu(A, 'report-v1.pdf', 'share'); await modalOk(A); await vis(A, '#shareUrl');
  link = await A.$eval('#shareUrl', e => e.value); await A.click('dialog[open] [data-close]'); await dialogClosed(A); ok(/share\.html#t=[\w-]{20,}/.test(link)); return link.replace(/#t=.*/, '#t=…');
});
await t('a visitor on a phone in another browser opens the link and views the PDF, fitted to the screen', async () => {
  const p = await preparePage(await (await browser.createBrowserContext()).newPage(), { width: 375, height: 760 }); PAGE = p;
  await p.goto(link, { waitUntil: 'networkidle0' }); await vis(p, '[data-a=open]'); await p.click('[data-a=open]');
  await p.waitForFunction(() => document.querySelectorAll('.pdfv-page canvas').length >= 1 && document.querySelector('.pdfv-page canvas').width > 0, { timeout: 20000 });
  const m = await p.evaluate(() => ({ page: document.querySelector('.pdfv-page').getBoundingClientRect().width, vw: innerWidth, pages: document.querySelectorAll('.pdfv-page').length }));
  ok(m.page <= m.vw && await noOverflow(p), JSON.stringify(m)); await p.screenshot({ path: SHOTS + 'share-375.png', fullPage: true });
  const logs = await sql(`select outcome from share_access_logs order by accessed_at`); ok(logs.some(l => l.outcome === 'opened')); await p.close(); PAGE = A;
  return `${m.pages} pages, ${Math.round(m.page)}px wide on a ${m.vw}px screen`;
});
await t('an expired link is refused with a clear message', async () => {
  await sql(`update share_links set expires_at = now() - interval '1 minute' where revoked_at is null`);
  const p = await preparePage(await (await browser.createBrowserContext()).newPage()); await p.goto(link, { waitUntil: 'networkidle0' });
  await p.waitForFunction(() => /link has expired/i.test(document.body.textContent), { timeout: 10000 }); await p.close();
  await sql(`update share_links set expires_at = now() + interval '1 day' where revoked_at is null`); return 'This link has expired';
});
await t('a damaged link shows "Link not found"', async () => {
  const p = await preparePage(await (await browser.createBrowserContext()).newPage()); await p.goto(link.replace(/#t=.*/, '#t=' + 'A'.repeat(32)), { waitUntil: 'networkidle0' });
  await p.waitForFunction(() => /Link not found/.test(document.body.textContent), { timeout: 10000 }); await p.close(); return 'Link not found';
});

// ---------------------------------------------------------------- settings: password, services
section = 'Account password';
const C = await preparePage(await (await browser.createBrowserContext()).newPage()); PAGE = C;
await login(C, 'chris.m@gmail.com');
await t('password form asks for the current password, new password and confirmation, with show/hide', async () => {
  await route(C, '#/settings/password'); for (const id of ['#cpw', '#npw', '#npw2']) await vis(C, id);
  await C.type('#cpw', 'abc'); await C.click('[data-toggle-pw="cpw"]'); ok(await C.$eval('#cpw', e => e.type) === 'text', 'not shown'); await C.click('[data-toggle-pw="cpw"]'); ok(await C.$eval('#cpw', e => e.type) === 'password');
  await C.$eval('#cpw', e => { e.value = ''; }); return 'three fields; toggle works';
});
await t('validation: mismatch and weak passwords are explained inline', async () => {
  await C.type('#cpw', 'Passw0rd!x'); await C.type('#npw', 'short'); await C.type('#npw2', 'other'); await C.click('#pwBtn');
  await C.waitForFunction(() => /at least 8 characters/i.test(document.querySelector('#npw-msg').textContent) && /do not match/i.test(document.querySelector('#npw2-msg').textContent));
  return 'rules + mismatch shown';
});
await t('a wrong current password is refused and nothing changes', async () => {
  await C.$eval('#pw', f => f.reset()); await C.type('#cpw', 'Wrong-pass-1'); await C.type('#npw', 'NewPassw0rd9'); await C.type('#npw2', 'NewPassw0rd9'); await C.click('#pwBtn');
  await C.waitForFunction(() => /current password is incorrect/i.test(document.querySelector('#cpw-msg').textContent), { timeout: 15000 });
  const r = await fetch(BASE + '/auth/v1/token?grant_type=password', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'chris.m@gmail.com', password: 'Passw0rd!x' }) }); ok(r.ok, 'old password stopped working'); return 'refused; old password still works';
});
await t('with the right current password the password changes and this device stays signed in', async () => {
  await C.$eval('#pw', f => f.reset()); await C.type('#cpw', 'Passw0rd!x'); await C.type('#npw', 'NewPassw0rd9'); await C.type('#npw2', 'NewPassw0rd9'); await C.click('#pwBtn');
  await toast(C, /Password changed/); ok(/dashboard\.html/.test(C.url()), C.url());
  const oldPw = await fetch(BASE + '/auth/v1/token?grant_type=password', { method: 'POST', body: JSON.stringify({ email: 'chris.m@gmail.com', password: 'Passw0rd!x' }) });
  const newPw = await fetch(BASE + '/auth/v1/token?grant_type=password', { method: 'POST', body: JSON.stringify({ email: 'chris.m@gmail.com', password: 'NewPassw0rd9' }) });
  ok(!oldPw.ok && newPw.ok, `old ${oldPw.status}, new ${newPw.status}`); await route(C, '#/overview'); ok(await C.$('#nav a'), 'signed out');
  const ev = await sql(`select count(*)::int c from security_events e join auth.users u on u.id = e.user_id where u.email = 'chris.m@gmail.com' and event_type = 'password_changed'`); ok(ev[0].c === 1);
  return 'old refused, new accepted, still signed in, event logged';
});
await t('the e-mail reset link option is still there and still works', async () => {
  await route(C, '#/settings/password'); await C.click('[data-s=reset]'); await toast(C, /Reset link sent/); return 'Reset link sent to your email.';
});
await t('Sharing services check reports both Edge Functions as working', async () => {
  await route(C, '#/settings'); await C.click('[data-s=svc]'); await C.waitForFunction(() => document.querySelectorAll('#svcList li.ok').length === 2, { timeout: 20000 });
  return await C.$$eval('#svcList li', l => l.map(x => x.textContent.replace(/\s+/g, ' ').trim().slice(0, 60)).join(' | '));
});

// ---------------------------------------------------------------- vault recovery
section = 'Private Vault recovery';
PAGE = A; let recoveryKey;
await t('creating a vault shows a recovery key that must be confirmed', async () => {
  await route(A, '#/vault'); await vis(A, '#vp1'); await A.type('#vp1', 'river-lamp-42-sky'); await A.type('#vp2', 'river-lamp-42-sky'); await A.click('#vok'); await A.click('#vsetup button.primary');
  await vis(A, '#rkText', 30000); recoveryKey = await A.$eval('#rkText', e => e.textContent.trim());
  await A.click('dialog[open] [data-ok]'); await A.waitForFunction(() => /Tick the box/.test(document.querySelector('dialog[open] .form-error')?.textContent || ''));
  await A.click('dialog[open] [name=saved]'); await A.click('dialog[open] [data-ok]'); await dialogClosed(A); await vis(A, '[data-v=add]', 20000);
  const row = await sql(`select key_hint from vault_recovery_keys k join auth.users u on u.id = k.user_id where u.email = 'asha.k@gmail.com'`); ok(row[0]?.key_hint === recoveryKey.slice(-4), JSON.stringify(row));
  ok(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){7}$/.test(recoveryKey)); return recoveryKey.replace(/^(.{4}).*(.{4})$/, '$1-…-$2');
});
await t('a file is added to the vault (encrypted in the browser)', async () => {
  await (await A.$('#vpick')).uploadFile(F + 'ids.txt'); await toast(A, /Encrypted and stored 1 file/, 30000); return 'ids.txt';
});
await t('"Forgot Private Vault password?" sends a time-limited link to the registered e-mail', async () => {
  await A.click('[data-v=lock]'); await vis(A, '[data-v=forgot]'); await A.click('[data-v=forgot]'); await modalOk(A);
  await vis(A, 'dialog[open]'); await A.waitForFunction(() => /Check your e-mail/.test(document.querySelector('dialog[open]')?.textContent || ''), { timeout: 15000 });
  await A.click('dialog[open] [data-close]'); await dialogClosed(A);
  const mail = await until(async () => (await (await fetch(BASE + '/__test/mail?to=asha.k@gmail.com')).json()).at(-1));
  ok(/vault_recovery=/.test(decodeURIComponent(mail.link)), mail.link); return 'magic link e-mailed';
});
let mailLink;
await t('opening the link on another device without the recovery key changes nothing', async () => {
  mailLink = (await (await fetch(BASE + '/__test/mail?to=asha.k@gmail.com')).json()).at(-1).link;
  const D = await preparePage(await (await browser.createBrowserContext()).newPage(), { width: 390, height: 844 }); PAGE = D;
  await D.goto(mailLink, { waitUntil: 'networkidle0' }); await vis(D, '#vrKey', 20000);
  ok(/#\/vault-recovery$/.test(D.url()) && !/access_token|vault_recovery=/.test(D.url()), 'tokens left in the address bar: ' + D.url());
  await D.type('#vrKey', '0000-1111-2222-3333-4444-5555-6666-7777'); await D.type('#vrNew', 'brand-new-pass-77'); await D.type('#vrNew2', 'brand-new-pass-77'); await D.click('#vrForm button.primary');
  await D.waitForFunction(() => /does not match/i.test(document.querySelector('#vrErr')?.textContent || ''), { timeout: 30000 });
  const v = await sql(`select key_version from vault_keys k join auth.users u on u.id = k.user_id where u.email = 'asha.k@gmail.com'`); ok(v[0].key_version === 1);
  await D.screenshot({ path: SHOTS + 'vault-recovery-390.png' }); global.D = D; return 'wrong key refused; vault unchanged; address bar cleaned';
});
let newKey;
await t('with the recovery key a new passphrase is set; files stay readable; a new recovery key is issued', async () => {
  const D = global.D; await D.$eval('#vrKey', e => { e.value = ''; }); await D.type('#vrKey', recoveryKey.toLowerCase().replace(/-/g, ' ')); await D.click('#vrForm button.primary');
  await vis(D, '#rkText', 30000); newKey = await D.$eval('#rkText', e => e.textContent.trim()); ok(newKey !== recoveryKey);
  await D.click('dialog[open] [name=saved]'); await D.click('dialog[open] [data-ok]'); await dialogClosed(D);
  await D.waitForFunction(() => location.hash === '#/vault' && document.querySelector('.vault-list'), { timeout: 30000 });
  await D.evaluate(() => document.querySelector('.vault-list [data-v=open]').click()); await D.waitForFunction(() => /PAN ABCPE1234F/.test(document.querySelector('dialog[open] .v-code')?.textContent || ''), { timeout: 20000 });
  await D.click('dialog[open] [data-close]');
  const r = await sql(`select v.key_version, q.status from vault_keys v join auth.users u on u.id = v.user_id join vault_recovery_requests q on q.user_id = u.id where u.email = 'asha.k@gmail.com' order by q.created_at desc limit 1`);
  ok(r[0].key_version === 2 && r[0].status === 'used', JSON.stringify(r)); return 'decrypted the old file after recovery; request used';
});
await t('the new passphrase unlocks the vault and the old one does not', async () => {
  PAGE = A; await route(A, '#/overview'); await route(A, '#/vault'); await vis(A, '#vp');
  await A.type('#vp', 'river-lamp-42-sky'); await A.click('#vunlock button.primary'); await A.waitForFunction(() => /does not unlock/.test(document.querySelector('#verr')?.textContent || ''), { timeout: 20000 });
  await A.$eval('#vp', e => { e.value = ''; }); await A.type('#vp', 'brand-new-pass-77'); await A.click('#vunlock button.primary'); await vis(A, '.vault-list', 20000); return 'old refused, new accepted';
});
await t('the e-mail link cannot be used a second time', async () => {
  const E = await preparePage(await (await browser.createBrowserContext()).newPage()); await E.goto(mailLink, { waitUntil: 'networkidle0' });
  await E.waitForFunction(() => /invalid or has expired/i.test(document.querySelector('#msg')?.textContent || ''), { timeout: 15000 }); ok(/login\.html/.test(E.url())); await E.close(); return 'redirected to sign-in with an explanation';
});
await t('Settings → Private Vault shows the recovery key status and the "Forgot" option', async () => {
  await route(A, '#/settings/vault'); await A.waitForFunction(() => /Recovery key/.test(document.querySelector('#vaultPanel')?.textContent || '') && document.querySelector('[data-s=v-forgot]'), { timeout: 15000 });
  const txt = await A.$eval('#vaultPanel', e => e.textContent.replace(/\s+/g, ' ')); ok(txt.includes(newKey.slice(-4)), txt); return 'ends in ' + newKey.slice(-4);
});

// ---------------------------------------------------------------- layout
section = 'Responsive layout and motion';
await t('no horizontal overflow at phone, tablet and desktop widths on the new and changed pages', async () => {
  const views = ['settings', 'vault', 'incoming', 'shared', 'files', 'overview']; const bad = [];
  for (const w of [375, 768, 1024, 1440]) { await A.setViewport({ width: w, height: 900 }); for (const v of views) { await route(A, '#/' + v); if (!(await noOverflow(A))) bad.push(`${v}@${w}`); } }
  await A.setViewport({ width: 1440, height: 900 }); ok(!bad.length, bad.join(', ')); return `${views.length} views × 4 widths`;
});
await t('inputs are 16 px on phones (no automatic zoom on focus in iOS Safari)', async () => {
  await A.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true }); await route(A, '#/settings');
  const sizes = await A.$$eval('input:not([type=checkbox]), select, textarea', els => [...new Set(els.filter(e => e.offsetParent).map(e => getComputedStyle(e).fontSize))]);
  await A.setViewport({ width: 1440, height: 900 }); ok(sizes.every(s => parseFloat(s) >= 16), sizes.join()); return sizes.join();
});
await t('reduced motion turns page animations off', async () => {
  await A.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]); await route(A, '#/files');
  const anim = await A.evaluate(() => getComputedStyle(document.querySelector('#main > *')).animationName); await A.emulateMediaFeatures([]); ok(anim === 'none', anim); return 'animation: none';
});
await t('no console errors on the pages used above', async () => {
  const errs = [A, B, C].flatMap(p => p.errors).filter(e => !/realtime|websocket|favicon|Failed to load resource/i.test(e)); ok(!errs.length, errs.slice(0, 3).join(' | ')); return 'clean';
});

const pass = results.filter(r => r.status === 'PASS').length;
console.log(`\n${pass}/${results.length} passed (${KEY_MODE})`);
fs.writeFileSync(new URL(`../reports/part4-e2e-${KEY_MODE.startsWith('pub') ? 'publishable' : 'legacy'}.json`, import.meta.url), JSON.stringify(results, null, 1));
await browser.close(); process.exit(pass === results.length ? 0 : 1);
