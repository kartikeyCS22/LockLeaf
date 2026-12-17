/* ===== Text extraction for search, classification and comparison =====
   Reliable formats only: PDF (embedded text via PDF.js), DOCX, PPTX, ODT/ODP and plain-text/code.
   Scanned PDFs return empty pages; OCR is a separate, explicit step. Spreadsheets and legacy binary
   Office files (.doc/.xls/.ppt) are reported as unsupported rather than guessed. */

export const PLAIN = ['txt', 'md', 'csv', 'json', 'xml', 'html', 'css', 'js', 'ts', 'py', 'java', 'sql', 'log', 'c', 'cpp', 'cs', 'go', 'rs', 'php', 'rb', 'sh', 'yml', 'yaml', 'toml', 'ini', 'tex', 'rtf'];
export const EXTRACTABLE = ['pdf', 'docx', 'pptx', 'odt', 'odp', ...PLAIN];
export const canExtract = ext => EXTRACTABLE.includes(String(ext || '').toLowerCase());
const PART_CHARS = 20000;

const decodeXml = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d)).replace(/&amp;/g, '&');
const tidy = s => s.replace(/[ \t\u00a0]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();

function scan(xml, re, map) { let out = '', m; re.lastIndex = 0; while ((m = re.exec(xml))) out += map(m); return tidy(decodeXml(out)); }
export function docxXmlToPages(xml) {
  // Word records where pages actually broke when the file was last saved; fall back to explicit page breaks.
  const marker = xml.includes('<w:lastRenderedPageBreak/>') ? /<w:lastRenderedPageBreak\/>/ : /<w:br [^>]*w:type="page"[^>]*\/>/;
  return xml.split(marker).map(part => scan(part, /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\/>|<w:br[^>]*\/>|<\/w:p>/g,
    m => m[1] !== undefined ? m[1] : m[0] === '<w:tab/>' ? '\t' : '\n'));
}
const drawingTextToString = xml => scan(xml, /<a:t(?:\s[^>]*)?>([^<]*)<\/a:t>|<a:br\/>|<\/a:p>/g, m => m[1] !== undefined ? m[1] : '\n');
const odfToString = xml => tidy(decodeXml(xml.replace(/<text:(p|h)[^>]*\/>/g, '\n').replace(/<\/text:(p|h)>/g, '\n').replace(/<text:tab\/>/g, '\t').replace(/<text:s(?: text:c="(\d+)")?\/>/g, (_, n) => ' '.repeat(+n || 1)).replace(/<[^>]+>/g, '')));

function splitParts(text) { const t = tidy(text); if (t.length <= PART_CHARS) return [t]; const parts = []; for (let i = 0; i < t.length; i += PART_CHARS) parts.push(t.slice(i, i + PART_CHARS)); return parts; }

export async function extractText(input, ext, { pdfjs = globalThis.pdfjsLib, JSZip = globalThis.JSZip, maxPages = 2000, onProgress, dedicatedWorker = false, timeoutMs = 60000 } = {}) {
  ext = String(ext || '').toLowerCase();
  const buf = input instanceof ArrayBuffer ? input : ArrayBuffer.isView(input) ? input.buffer : await input.arrayBuffer();
  if (ext === 'pdf') {
    if (!pdfjs) throw new Error('The PDF engine is not loaded.');
    // Background indexing uses its own worker and a time limit, so a damaged or huge PDF can never
    // block the viewer, PDF tools or comparison that share the main PDF.js worker.
    const worker = dedicatedWorker && pdfjs.PDFWorker ? new pdfjs.PDFWorker() : undefined;
    const task = pdfjs.getDocument({ data: new Uint8Array(buf.slice(0)), isEvalSupported: false, ...(worker ? { worker } : {}) });
    let timer; const deadline = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('Reading this PDF took too long.')), timeoutMs); });
    let doc;
    try { doc = await Promise.race([task.promise, deadline]); }
    catch (e) { clearTimeout(timer); task.destroy(); worker?.destroy(); throw e; }
    try {
      const pages = []; const n = Math.min(doc.numPages, maxPages);
      for (let i = 1; i <= n; i++) {
        const tc = await (await doc.getPage(i)).getTextContent();
        pages.push(tidy(tc.items.map(it => (it.str || '') + (it.hasEOL ? '\n' : ' ')).join('')));
        onProgress?.(i, n);
      }
      return { pages, pageCount: doc.numPages, method: 'pdfjs', paged: true, empty: pages.every(p => !p) };
    } finally { clearTimeout(timer); await doc.destroy(); worker?.destroy(); }
  }
  if (['docx', 'pptx', 'odt', 'odp'].includes(ext)) {
    if (!JSZip) throw new Error('The ZIP engine is not loaded.');
    const zip = await JSZip.loadAsync(buf);
    if (ext === 'docx') { const xml = await zip.file('word/document.xml')?.async('string'); if (!xml) throw new Error('This DOCX file has no document body.'); const pages = docxXmlToPages(xml); return { pages, pageCount: pages.length, method: 'docx', paged: pages.length > 1, empty: pages.every(p => !p) }; }
    if (ext === 'pptx') {
      const slides = Object.keys(zip.files).filter(f => /^ppt\/slides\/slide\d+\.xml$/.test(f)).sort((a, b) => +a.match(/\d+/)[0] - +b.match(/\d+/)[0]);
      const pages = await Promise.all(slides.map(async f => drawingTextToString(await zip.file(f).async('string'))));
      return { pages, pageCount: pages.length, method: 'pptx', paged: true, empty: pages.every(p => !p) };
    }
    const xml = await zip.file('content.xml')?.async('string'); if (!xml) throw new Error('This file has no content.');
    if (ext === 'odp') { const pages = xml.split(/<draw:page[ >]/).slice(1).map(odfToString); return { pages, pageCount: pages.length, method: 'odf', paged: true, empty: pages.every(p => !p) }; }
    const pages = splitParts(odfToString(xml)); return { pages, pageCount: pages.length, method: 'odf', paged: false, empty: pages.every(p => !p) };
  }
  if (PLAIN.includes(ext)) {
    let text = new TextDecoder('utf-8', { fatal: false }).decode(buf);
    if (ext === 'rtf') text = text.replace(/\\par[d]?/g, '\n').replace(/\{\\\*[^{}]*\}|\\[a-z]+-?\d* ?|[{}]/g, '');
    const pages = splitParts(text); return { pages, pageCount: pages.length, method: 'plain', paged: false, empty: !text.trim() };
  }
  const e = new Error('Text extraction is not supported for this file type.'); e.unsupported = true; throw e;
}

// Optional OCR for scanned PDF pages (Tesseract.js, loaded on demand; runs on this device).
export async function ocrPdf(buf, { pdfjs = globalThis.pdfjsLib, Tesseract, lang = 'eng', onProgress, maxPages = 30 } = {}) {
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buf.slice(0)) }).promise;
  const worker = await Tesseract.createWorker(lang);
  try {
    const pages = []; const n = Math.min(doc.numPages, maxPages);
    for (let i = 1; i <= n; i++) {
      const page = await doc.getPage(i), vp = page.getViewport({ scale: 2 }); const c = document.createElement('canvas'); c.width = vp.width; c.height = vp.height;
      await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
      const { data } = await worker.recognize(c); pages.push(tidy(data.text || '')); onProgress?.(i, n);
    }
    return { pages, pageCount: doc.numPages, method: 'ocr', paged: true, truncated: doc.numPages > n };
  } finally { await worker.terminate(); doc.destroy(); }
}
