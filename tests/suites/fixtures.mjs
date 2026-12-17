import { STACK, APP } from '../lib/paths.mjs';
import fs from 'node:fs'; import crypto from 'node:crypto';
import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);
const PDFLib = require('pdf-lib'); const JSZip = require('jszip');
const D = STACK + '/fixtures/'; fs.mkdirSync(D, { recursive: true });
async function pdf(name, pages) { const d = await PDFLib.PDFDocument.create(); const f = await d.embedFont(PDFLib.StandardFonts.Helvetica);
  for (const t of pages) { const p = d.addPage([420, 560]); t.split('\n').forEach((l, i) => p.drawText(l, { x: 36, y: 510 - i * 18, size: 12, font: f })); } fs.writeFileSync(D + name, await d.save()); }
await pdf('invoice.pdf', ['TAX INVOICE\nInvoice No: 2045   Invoice Date: 12 March 2025\nBill To: Asha Kumar\nGSTIN 29ABCDE1234F1Z5   HSN 9983\nSubtotal 3,000  CGST 270  SGST 270\nGrand Total 3,540   Amount due']);
await pdf('report-v1.pdf', ['Annual report 2025\nIntroduction and executive summary', 'Net revenue grew to 4.2 crore\nthanks to exports and new clients.\nHeadcount stayed at 40.', 'Conclusion and recommendations']);
await pdf('report-v2.pdf', ['Annual report 2025\nIntroduction and executive summary', 'Net revenue grew to 5.1 crore\nthanks to exports and new clients.\nHeadcount grew to 46.', 'Conclusion and recommendations', 'Appendix A: methodology']);
const z = new JSZip(); z.file('[Content_Types].xml', '<Types/>'); z.file('word/document.xml', '<w:document><w:body><w:p><w:r><w:t>Meeting minutes</w:t></w:r></w:p><w:p><w:r><w:t>Client proposal and quotation for the roadmap.</w:t></w:r></w:p></w:body></w:document>');
fs.writeFileSync(D + 'minutes.docx', await z.generateAsync({ type: 'nodebuffer' }));
fs.writeFileSync(D + 'photo.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
const big = (name, n) => { const b = Buffer.alloc(n); b.write('%PDF-1.7\n'); crypto.randomFillSync(b, 9); fs.writeFileSync(D + name, b); };
big('big20.pdf', 20 * 1048576); big('exact25.pdf', 26214400); big('over25.pdf', 26214401);
fs.writeFileSync(D + 'tool.exe', Buffer.from('MZ' + 'x'.repeat(100)));
fs.writeFileSync(D + 'ids.txt', 'PAN ABCPE1234F\nAadhaar 4991 1866 5246\nPassport and bank details for the visa application.');
console.log(fs.readdirSync(D).join(', '));
