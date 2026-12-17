// Unit tests for LockLeaf 3.0 browser modules, run in Node with the same pinned libraries.
import { STACK, APP } from '../lib/paths.mjs';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const PDFLib = require('pdf-lib'); const JSZip = require('jszip');
const pdfjs = require('pdfjs-dist/legacy/build/pdf.js');
const JS = APP + '/js';
const { classify, detectSensitive, verhoeffValid, luhnValid } = await import(JS + '/lib/classify.js');
const { diffArrays, diffText, hunks, comparePages, similarity } = await import(JS + '/lib/diff.js');
const { extractText, canExtract, docxXmlToPages } = await import(JS + '/lib/extract.js');
const ops = await import(JS + '/lib/pdfops.js');
const vc = await import(JS + '/lib/vaultcrypto.js');
const { sha256Hex, validateFile } = await import(JS + '/files.js');
const results = []; let section = '';
const t = async (name, fn) => { try { const ev = await fn(); results.push({ section, name, status: 'PASS', evidence: ev || '' }); console.log('PASS', name, ev ? '— ' + ev : ''); } catch (e) { results.push({ section, name, status: 'FAIL', evidence: e.message }); console.log('FAIL', name, '—', e.message); } };
const ok = (c, m) => { if (!c) throw new Error(m || 'assertion failed'); };

async function makePdf(pages) {
  const d = await PDFLib.PDFDocument.create(); const f = await d.embedFont(PDFLib.StandardFonts.Helvetica);
  for (const text of pages) { const p = d.addPage([400, 500]); text.split('\n').forEach((line, i) => p.drawText(line, { x: 40, y: 450 - i * 20, size: 12, font: f })); }
  return d.save();
}
const pagesText = async bytes => (await extractText(bytes, 'pdf', { pdfjs })).pages;

section = 'Classification engine';
await t('invoice text → Invoices with tags and high confidence', async () => {
  const r = classify({ name: 'inv-2045.pdf', ext: 'pdf', text: 'TAX INVOICE\nInvoice No: 2045  Invoice Date: 12 March 2025\nBill To: Asha Kumar\nGSTIN 29ABCDE1234F1Z5\nHSN 9983  Qty 2  Unit price 1,500\nSubtotal 3,000 CGST 270 SGST 270\nGrand Total 3,540  Amount due' });
  ok(r.category === 'invoices' && r.confidence >= 0.6 && r.tags.includes('2025'), JSON.stringify(r)); return `${r.category} ${Math.round(r.confidence * 100)}% tags=${r.tags.join('|')}`;
});
await t('resume → Career', async () => { const r = classify({ name: 'Ben Rao CV.docx', ext: 'docx', text: 'Curriculum Vitae\nCareer objective\nWork experience: Software intern at ...\nSkills: Python, SQL\nReferences available' }); ok(r.category === 'career', r.category); return `${Math.round(r.confidence * 100)}%`; });
await t('rental agreement → Legal', async () => { const r = classify({ name: 'flat.pdf', ext: 'pdf', text: 'RENT AGREEMENT\nThis agreement is made between the parties... WHEREAS the landlord ... The parties hereby agree ... governing law and jurisdiction ... witness' }); ok(r.category === 'legal', r.category); });
await t('semester notes → Education', async () => { const r = classify({ name: 'sem3 notes.pdf', ext: 'pdf', text: 'Semester 3 syllabus. Chapter 4 lecture notes for the examination. Assignment due. University of Mumbai.' }); ok(r.category === 'education', r.category); });
await t('certificate → Certificates', async () => { const r = classify({ name: 'award.pdf', ext: 'pdf', text: 'Certificate of Completion. This is to certify that Asha Kumar has successfully completed the course.' }); ok(r.category === 'certificates', r.category); });
await t('bank statement → Finance', async () => { const r = classify({ name: 'statement_jan.pdf', ext: 'pdf', text: 'Statement of account. Account number XXXX1234 IFSC HDFC0001234. Opening balance 10,000. Closing balance 12,500. Transaction list debit credit.' }); ok(r.category === 'finance', r.category); });
await t('no text and no filename clues → unclassified (never random)', async () => { const r = classify({ name: 'IMG_0001.jpg', ext: 'jpg', text: '' }); ok(r.status === 'unclassified' && r.category === null, JSON.stringify(r)); });
await t('weak evidence → Other with low confidence', async () => { const r = classify({ name: 'misc.txt', ext: 'txt', text: 'The quick brown fox jumps over the lazy dog.' }); ok(r.category === 'other' && r.confidence <= 0.3); });
await t('deterministic: same input gives the same suggestion', async () => { const a = classify({ name: 'invoice.pdf', text: 'invoice bill to' }), b = classify({ name: 'invoice.pdf', text: 'invoice bill to' }); ok(a.category === b.category && a.confidence === b.confidence); });
await t('folder suggestion reuses a matching existing folder', async () => { const r = classify({ name: 'invoice.pdf', text: 'tax invoice bill to gstin subtotal', folders: [{ id: 'f1', name: 'Bills and receipts' }, { id: 'f2', name: 'Photos' }] }); ok(r.folder?.id === 'f1', JSON.stringify(r.folder)); return r.folder.name; });
await t('folder suggestion proposes a new folder when none matches', async () => { const r = classify({ name: 'invoice.pdf', text: 'tax invoice bill to gstin subtotal', folders: [{ id: 'f2', name: 'Photos' }] }); ok(r.folder?.new === 'Invoices'); });
await t('sensitive IDs detected with checksums (Aadhaar Verhoeff, card Luhn, PAN)', async () => {
  ok(verhoeffValid('499118665246') && !verhoeffValid('499118665247'), 'verhoeff'); ok(luhnValid('4111111111111111') && !luhnValid('4111111111111112'), 'luhn');
  const s = detectSensitive('PAN: ABCPE1234F  Aadhaar 4991 1866 5246  Card 4111 1111 1111 1111');
  ok(s.includes('PAN') && s.includes('Aadhaar') && s.includes('Card number'), s.join()); const none = detectSensitive('Phone 9876543210, invoice 123456789012'); ok(!none.includes('Aadhaar') || verhoeffValid('123456789012'));
  return s.join(', ');
});

section = 'Text comparison';
await t('Myers diff produces a minimal edit script', async () => { const ops = diffArrays(['a', 'b', 'c', 'd'], ['a', 'x', 'c', 'd', 'e']); const s = ops.map(o => o.op).join(''); ok(s === '=-+==+' || s === '=+-==+', s); return s; });
await t('identical texts → no changes', async () => { const d = diffText('one\ntwo', 'one\ntwo'); ok(d.stats.added + d.stats.removed + d.stats.changed === 0); });
await t('changed line paired with word-level detail', async () => {
  const d = diffText('Rent is 15000 per month\nDeposit 2 months', 'Rent is 18000 per month\nDeposit 2 months\nPets allowed');
  ok(d.stats.changed === 1 && d.stats.added === 1, JSON.stringify(d.stats)); const ch = d.rows.find(r => r.type === 'changed');
  ok(ch.words.some(w => w.op === '-' && w.a === '15000') && ch.words.some(w => w.op === '+' && w.b === '18000')); return JSON.stringify(d.stats);
});
await t('hunks collapse unchanged runs', async () => { const a = Array.from({ length: 50 }, (_, i) => 'line ' + i).join('\n'), b = a.replace('line 25', 'LINE 25!'); const h = hunks(diffText(a, b).rows, 2); ok(h.some(r => r.type === 'skip') && h.length < 12, String(h.length)); });
await t('very different large texts fall back safely (no hang)', async () => { const A = Array.from({ length: 6000 }, (_, i) => 'a' + i).join('\n'), B = Array.from({ length: 6000 }, (_, i) => 'b' + i).join('\n'); const t0 = Date.now(); const d = diffText(A, B, { maxEdits: 3000 }); ok(Date.now() - t0 < 8000 && d.stats.removed + d.stats.added >= 6000); return `${Date.now() - t0} ms`; });
await t('page comparison flags changed/added pages', async () => { const r = comparePages(['p1', 'p2 old'], ['p1', 'p2 new', 'p3']); ok(r[0].status === 'same' && r[1].status === 'changed' && r[2].status === 'added'); });

section = 'Text extraction';
const pdfBytes = await makePdf(['Introduction to the annual report', 'Net revenue grew to 4.2 crore\nthanks to exports']);
await t('PDF text per page via PDF.js', async () => { const p = await pagesText(pdfBytes); ok(p.length === 2 && /Net revenue/.test(p[1]), JSON.stringify(p)); return JSON.stringify(p[1]); });
await t('DOCX text and explicit page breaks', async () => {
  const z = new JSZip(); z.file('word/document.xml', '<w:document><w:body><w:p><w:r><w:t>Hello</w:t></w:r><w:r><w:t xml:space="preserve"> world &amp; co</w:t></w:r></w:p><w:p><w:r><w:br w:type="page"/><w:t>Second page</w:t></w:r></w:p></w:body></w:document>');
  const r = await extractText(await z.generateAsync({ type: 'uint8array' }), 'docx', { JSZip }); ok(r.pages.length === 2 && r.pages[0] === 'Hello world & co' && r.pages[1] === 'Second page', JSON.stringify(r.pages));
});
await t('PPTX text per slide in slide order', async () => {
  const z = new JSZip(); z.file('ppt/slides/slide2.xml', '<p:sld><a:p><a:r><a:t>Two</a:t></a:r></a:p></p:sld>'); z.file('ppt/slides/slide10.xml', '<p:sld><a:p><a:r><a:t>Ten</a:t></a:r></a:p></p:sld>'); z.file('ppt/slides/slide1.xml', '<p:sld><a:p><a:r><a:t>One</a:t></a:r><a:r><a:t>!</a:t></a:r></a:p></p:sld>');
  const r = await extractText(await z.generateAsync({ type: 'uint8array' }), 'pptx', { JSZip }); ok(JSON.stringify(r.pages) === '["One!","Two","Ten"]', JSON.stringify(r.pages));
});
await t('plain text and unsupported types', async () => {
  const r = await extractText(new TextEncoder().encode('a,b\n1,2'), 'csv'); ok(r.pages[0] === 'a,b\n1,2');
  ok(canExtract('pdf') && !canExtract('xlsx') && !canExtract('png'));
  try { await extractText(new Uint8Array([1]), 'xlsx'); throw new Error('should fail'); } catch (e) { ok(e.unsupported, e.message); }
});
await t('scanned PDF (no text) reported as empty, not guessed', async () => { const d = await PDFLib.PDFDocument.create(); d.addPage([300, 300]); const r = await extractText(await d.save(), 'pdf', { pdfjs }); ok(r.empty === true); });

section = 'PDF operations (pdf-lib)';
const three = await makePdf(['Page one', 'Page two', 'Page three']);
await t('merge two PDFs → page count adds up', async () => { const m = await ops.mergePdfs(PDFLib, [three, pdfBytes]); ok(await ops.pageCount(PDFLib, m) === 5); const p = await pagesText(m); ok(p[3].includes('annual report')); return '3 + 2 = 5 pages'; });
await t('split by ranges and every page', async () => { const parts = await ops.splitPdf(PDFLib, three, ops.parseRanges('1-2, 3', 3)); ok(parts.length === 2 && await ops.pageCount(PDFLib, parts[0]) === 2); const p = await pagesText(parts[1]); ok(p[0] === 'Page three', p[0]); });
await t('extract selected pages in chosen order', async () => { const e = await ops.extractPages(PDFLib, three, [3, 1]); const p = await pagesText(e); ok(JSON.stringify(p) === '["Page three","Page one"]', JSON.stringify(p)); });
await t('delete pages; refusing to delete all', async () => { const d = await ops.deletePages(PDFLib, three, [2]); ok(JSON.stringify(await pagesText(d)) === '["Page one","Page three"]'); try { await ops.deletePages(PDFLib, three, [1, 2, 3]); throw new Error('allowed'); } catch (e) { ok(/every page/.test(e.message), e.message); } });
await t('rotate pages (rotation stored in the output file)', async () => { const r = await ops.rotatePages(PDFLib, three, { 1: 90, 3: -90 }); const d = await PDFLib.PDFDocument.load(r); ok(d.getPage(0).getRotation().angle === 90 && d.getPage(2).getRotation().angle === 270 && d.getPage(1).getRotation().angle === 0); });
await t('visual editor edits: reorder + rotate + delete in one pass', async () => { const r = await ops.applyPageEdits(PDFLib, three, [{ page: 3, rotate: 180 }, { page: 1 }]); const d = await PDFLib.PDFDocument.load(r); ok(d.getPageCount() === 2 && d.getPage(0).getRotation().angle === 180); ok(JSON.stringify(await pagesText(r)) === '["Page three","Page one"]'); });
await t('range parser validates input', async () => { ok(JSON.stringify(ops.parseRanges('1-2, 4-', 5)) === '[[1,2],[4,5]]'); for (const bad of ['0', '6', '3-1', 'x']) { try { ops.parseRanges(bad, 5); throw new Error('accepted ' + bad); } catch (e) { ok(!/accepted/.test(e.message), e.message); } } });
await t('encrypted/invalid PDFs give a readable error', async () => { try { await ops.pageCount(PDFLib, new TextEncoder().encode('not a pdf')); throw new Error('accepted'); } catch (e) { ok(/could not be read as a PDF/.test(e.message), e.message); } });

section = 'Private Vault cryptography';
await t('create, lock and unlock with the passphrase; wrong passphrase rejected', async () => {
  const { record, master } = await vc.createVault('correct horse battery', 100000);
  ok(record.salt && record.wrapped_key && !JSON.stringify(record).includes('correct horse'));
  await vc.unlockVault('correct horse battery', record);
  try { await vc.unlockVault('wrong passphrase!!', record); throw new Error('unlocked with wrong passphrase'); } catch (e) { ok(e instanceof vc.WrongPassphraseError, e.message); }
  const raw = await crypto.subtle.exportKey('raw', master).then(() => 'exported', () => 'not-extractable'); ok(raw === 'not-extractable', 'master key should not be extractable');
  return 'non-extractable master key';
});
await t('file encrypt/decrypt round trip; ciphertext differs; tamper detected', async () => {
  const { record } = await vc.createVault('another passphrase', 100000); const master = await vc.unlockVault('another passphrase', record);
  const plain = new TextEncoder().encode('PAN ABCPE1234F, Aadhaar 4991 1866 5246'); const { cipher, item } = await vc.encryptFile(master, plain, { name: 'id.txt', type: 'text/plain', size: plain.length });
  ok(cipher.byteLength === plain.length + 16 && !Buffer.from(cipher).includes(Buffer.from('ABCPE1234F')));
  const back = new Uint8Array(await vc.decryptFile(master, cipher, item)); ok(Buffer.from(back).equals(Buffer.from(plain)));
  const meta = await vc.decryptMeta(master, item); ok(meta.name === 'id.txt');
  cipher[5] ^= 1; try { await vc.decryptFile(master, cipher, item); throw new Error('tampered decrypt succeeded'); } catch (e) { ok(!/succeeded/.test(e.message)); }
  return 'AES-GCM authentication caught a 1-bit change';
});
await t('change passphrase keeps files readable', async () => {
  const { record } = await vc.createVault('first passphrase!', 100000); const m1 = await vc.unlockVault('first passphrase!', record);
  const { cipher, item } = await vc.encryptFile(m1, new TextEncoder().encode('hello'), { name: 'a.txt' });
  const next = await vc.changePassphrase('first passphrase!', 'second passphrase!', record); const m2 = await vc.unlockVault('second passphrase!', { ...record, ...next });
  ok(new TextDecoder().decode(await vc.decryptFile(m2, cipher, item)) === 'hello');
  try { await vc.unlockVault('first passphrase!', { ...record, ...next }); throw new Error('old passphrase still works'); } catch (e) { ok(e instanceof vc.WrongPassphraseError, e.message); }
});
await t('passphrase rules', async () => { ok(vc.passphraseProblem('short') && vc.passphraseProblem('aaaaaaaaaaaa') && !vc.passphraseProblem('river-lamp-42-sky')); });

section = 'Hashing and validation';
await t('SHA-256 matches a known vector', async () => { const h = await sha256Hex(new TextEncoder().encode('abc')); ok(h === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', h); });
await t('SHA-256 of Blob equals Node crypto', async () => { const b = new Blob([pdfBytes]); const h = await sha256Hex(b); const n = (await import('node:crypto')).createHash('sha256').update(pdfBytes).digest('hex'); ok(h === n); });
await t('25 MB boundary in client validation (26,214,400 ok; +1 rejected)', async () => {
  const mk = n => Object.assign(new Blob([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]), new Uint8Array(n - 5)]), { name: 'x.pdf' });
  ok(await validateFile(mk(26214400), 26214400) === null); ok(/larger/.test(await validateFile(mk(26214401), 26214400) || ''));
});

const pass = results.filter(r => r.status === 'PASS').length; console.log(`\n${pass}/${results.length} passed`);
fs.writeFileSync('reports/unit-results.json', JSON.stringify(results, null, 1)); process.exit(pass === results.length ? 0 : 1);
