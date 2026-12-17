/* ===== PDF operations with pdf-lib (real files out, nothing simulated) =====
   Every function receives the PDFLib namespace so the same code runs in the browser and in Node tests. */

async function load(PDFLib, buf) {
  try { return await PDFLib.PDFDocument.load(buf, { ignoreEncryption: false, updateMetadata: false }); }
  catch (e) {
    if (/encrypt/i.test(e.message)) throw new Error('This PDF is password-protected or encrypted, so it cannot be edited here.');
    throw new Error('This file could not be read as a PDF.');
  }
}
const stamp = doc => { doc.setProducer('LockLeaf PDF Tools'); doc.setModificationDate(new Date()); };
export async function pageCount(PDFLib, buf) { return (await load(PDFLib, buf)).getPageCount(); }

// "1-3, 5, 8-" → [[1,3],[5,5],[8,n]] (1-based, inclusive). Throws a readable error for bad input.
export function parseRanges(input, n) {
  const out = []; const s = String(input || '').replace(/\s+/g, '');
  if (!s) throw new Error('Enter pages, for example 1-3, 5.');
  for (const part of s.split(',')) {
    const m = part.match(/^(\d*)(-?)(\d*)$/); if (!m || (!m[1] && !m[3])) throw new Error(`“${part}” is not a page or range.`);
    const a = m[1] ? +m[1] : 1, b = m[2] ? (m[3] ? +m[3] : n) : a;
    if (a < 1 || b > n || a > b) throw new Error(`Pages must be between 1 and ${n} (got ${part}).`);
    out.push([a, b]);
  }
  return out;
}
export const expandRanges = ranges => [...new Set(ranges.flatMap(([a, b]) => Array.from({ length: b - a + 1 }, (_, i) => a + i)))];

export async function mergePdfs(PDFLib, buffers) {
  if (buffers.length < 2) throw new Error('Choose at least two PDFs to merge.');
  const out = await PDFLib.PDFDocument.create();
  for (const buf of buffers) { const src = await load(PDFLib, buf); const pages = await out.copyPages(src, src.getPageIndices()); pages.forEach(p => out.addPage(p)); }
  stamp(out); return out.save();
}
export async function selectPages(PDFLib, buf, pages /* 1-based, in output order */) {
  const src = await load(PDFLib, buf); const n = src.getPageCount();
  if (!pages.length) throw new Error('The result would have no pages.');
  if (pages.some(p => p < 1 || p > n)) throw new Error(`Pages must be between 1 and ${n}.`);
  const out = await PDFLib.PDFDocument.create(); const copied = await out.copyPages(src, pages.map(p => p - 1)); copied.forEach(p => out.addPage(p));
  stamp(out); return out.save();
}
export const extractPages = (PDFLib, buf, pages) => selectPages(PDFLib, buf, pages);
export async function deletePages(PDFLib, buf, remove) {
  const n = await pageCount(PDFLib, buf); const drop = new Set(remove); const keep = Array.from({ length: n }, (_, i) => i + 1).filter(p => !drop.has(p));
  if (!keep.length) throw new Error('You cannot delete every page.'); return selectPages(PDFLib, buf, keep);
}
export const reorderPages = (PDFLib, buf, order) => selectPages(PDFLib, buf, order);
export async function splitPdf(PDFLib, buf, ranges) {
  const parts = []; for (const [a, b] of ranges) parts.push(await selectPages(PDFLib, buf, Array.from({ length: b - a + 1 }, (_, i) => a + i))); return parts;
}
export async function rotatePages(PDFLib, buf, rotations /* {page: deltaDegrees} */) {
  const doc = await load(PDFLib, buf);
  for (const [p, delta] of Object.entries(rotations)) {
    const page = doc.getPage(+p - 1); if (!page) throw new Error(`Page ${p} does not exist.`);
    page.setRotation(PDFLib.degrees(((page.getRotation().angle + Number(delta)) % 360 + 360) % 360));
  }
  stamp(doc); return doc.save();
}
// Apply an edited page list from the visual editor: [{page, rotate}] in the new order (omitted pages are deleted).
export async function applyPageEdits(PDFLib, buf, edits) {
  const src = await load(PDFLib, buf); const out = await PDFLib.PDFDocument.create();
  if (!edits.length) throw new Error('The result would have no pages.');
  const copied = await out.copyPages(src, edits.map(e => e.page - 1));
  copied.forEach((pg, i) => { const r = edits[i].rotate || 0; if (r) pg.setRotation(PDFLib.degrees(((pg.getRotation().angle + r) % 360 + 360) % 360)); out.addPage(pg); });
  stamp(out); return out.save();
}
