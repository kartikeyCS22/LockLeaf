/* ===== LockLeaf local classification engine (lockleaf-local-v1) =====
   Runs entirely in the browser: document text never leaves the device.
   Weighted phrase evidence from content and filename, extension priors, entity detection
   (years, financial years, sensitive identifiers) and folder/collection matching.
   Output is a suggestion only; nothing is moved or changed until the user approves it. */

export const ENGINE = 'lockleaf-local-v1';
export const CATEGORY_LABELS = { education: 'Education', finance: 'Finance', personal: 'Personal', career: 'Career', legal: 'Legal', business: 'Business', invoices: 'Invoices', reports: 'Reports', certificates: 'Certificates', other: 'Other' };

const LEX = {
  invoices: { 'tax invoice': 7, 'invoice': 5, 'invoice no': 6, 'invoice number': 6, 'invoice date': 5, 'bill to': 5, 'ship to': 3, 'amount due': 4, 'balance due': 4, 'gstin': 4, 'hsn': 3, 'sac code': 3, 'cgst': 3, 'sgst': 3, 'igst': 3, 'subtotal': 3, 'grand total': 3, 'unit price': 3, 'qty': 1, 'receipt': 4, 'payment received': 4, 'order id': 2, 'due date': 2 },
  finance: { 'bank statement': 7, 'statement of account': 6, 'account number': 3, 'ifsc': 4, 'opening balance': 4, 'closing balance': 4, 'transaction': 2, 'debit': 1, 'credit': 1, 'salary slip': 6, 'payslip': 6, 'pay slip': 6, 'net pay': 4, 'gross salary': 4, 'income tax': 5, 'itr': 4, 'form 16': 7, 'assessment year': 5, 'mutual fund': 5, 'folio': 3, 'sip': 2, 'nav': 2, 'loan': 3, 'emi': 3, 'interest rate': 3, 'premium': 2, 'portfolio': 3, 'dividend': 3, 'budget': 2, 'expense': 2, 'tds': 3 },
  education: { 'syllabus': 5, 'semester': 4, 'assignment': 4, 'lecture': 3, 'university': 3, 'college': 3, 'course': 2, 'exam': 3, 'examination': 4, 'marks': 2, 'grade': 2, 'cgpa': 5, 'sgpa': 5, 'student': 2, 'roll no': 4, 'roll number': 4, 'question paper': 6, 'chapter': 2, 'homework': 4, 'lab manual': 5, 'thesis': 4, 'dissertation': 5, 'tutorial': 3, 'admit card': 6, 'hall ticket': 6, 'transcript': 4 },
  career: { 'resume': 7, 'curriculum vitae': 7, 'work experience': 5, 'professional experience': 5, 'skills': 2, 'offer letter': 7, 'appointment letter': 7, 'employment': 3, 'interview': 3, 'cover letter': 6, 'linkedin': 3, 'relieving letter': 7, 'experience letter': 7, 'job description': 5, 'references': 2, 'internship': 4, 'career objective': 5, 'notice period': 4, 'ctc': 4 },
  legal: { 'agreement': 4, 'contract': 4, 'hereby': 3, 'party': 1, 'parties': 3, 'witness': 3, 'whereas': 4, 'jurisdiction': 4, 'clause': 3, 'terms and conditions': 3, 'affidavit': 7, 'deed': 5, 'lease': 4, 'rent agreement': 7, 'rental agreement': 7, 'notary': 5, 'court': 3, 'plaintiff': 6, 'defendant': 6, 'power of attorney': 7, 'indemnify': 5, 'governing law': 5, 'non-disclosure': 6, 'nda': 4, 'stamp paper': 6 },
  business: { 'proposal': 4, 'client': 2, 'quotation': 5, 'purchase order': 6, 'vendor': 3, 'stakeholder': 3, 'meeting minutes': 6, 'minutes of meeting': 6, 'strategy': 2, 'revenue': 2, 'pitch deck': 6, 'roadmap': 3, 'kpi': 3, 'business plan': 6, 'memorandum': 3, 'board': 1, 'go-to-market': 5, 'market analysis': 4, 'statement of work': 6 },
  reports: { 'report': 3, 'summary': 2, 'findings': 4, 'analysis': 2, 'conclusion': 3, 'executive summary': 5, 'results': 2, 'methodology': 4, 'quarterly': 3, 'annual report': 6, 'recommendations': 3, 'table of contents': 2, 'abstract': 3, 'introduction': 1, 'appendix': 2 },
  certificates: { 'certificate': 6, 'certify': 4, 'certified': 3, 'this is to certify': 8, 'awarded': 4, 'completion': 3, 'achievement': 3, 'participation': 4, 'diploma': 4, 'degree': 2, 'successfully completed': 5, 'recognition': 3, 'merit': 3 },
  personal: { 'passport': 5, 'aadhaar': 6, 'driving licence': 6, 'driving license': 6, 'voter id': 6, 'birth certificate': 7, 'medical': 3, 'prescription': 5, 'hospital': 3, 'diagnosis': 4, 'insurance policy': 4, 'family': 2, 'travel': 2, 'ticket': 3, 'boarding pass': 6, 'booking': 2, 'itinerary': 4, 'recipe': 5, 'journal': 3, 'diary': 4, 'pnr': 4 },
};
const NAME_HINTS = {
  invoices: /invoice|bill|receipt|inv[-_ ]?\d/i, finance: /statement|bank|tax|salary|payslip|itr|form[-_ ]?16|budget|loan|emi|mutual/i,
  education: /assign|semester|sem[-_ ]?\d|syllabus|notes|lecture|exam|lab|thesis|marksheet|transcript/i, career: /resume|cv\b|cv[-_]|offer|appointment|relieving|cover[-_ ]?letter/i,
  legal: /agreement|contract|deed|affidavit|lease|nda|legal/i, business: /proposal|quotation|quote|po[-_ ]?\d|pitch|plan|minutes|sow/i,
  reports: /report|summary|analysis|review/i, certificates: /certificate|cert\b|award|diploma/i, personal: /passport|aadhaar|aadhar|licen[cs]e|ticket|medical|prescription|insurance/i };
const EXT_PRIOR = { xlsx: { finance: 1.5, business: 1 }, xls: { finance: 1.5, business: 1 }, csv: { finance: 1, reports: 1 }, ods: { finance: 1 },
  pptx: { business: 2, education: 1.5 }, ppt: { business: 2, education: 1.5 }, odp: { business: 1.5 } };
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const FOLDER_SYNONYMS = { invoices: ['invoice', 'bills', 'receipts', 'purchases'], finance: ['finance', 'bank', 'tax', 'money', 'accounts', 'salary'], education: ['study', 'college', 'university', 'school', 'notes', 'semester', 'education', 'courses'],
  career: ['career', 'jobs', 'resume', 'work', 'job'], legal: ['legal', 'contracts', 'agreements'], business: ['business', 'clients', 'projects', 'work'], reports: ['reports', 'reviews'],
  certificates: ['certificates', 'awards', 'achievements'], personal: ['personal', 'id', 'ids', 'documents', 'family', 'medical', 'travel'] };

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const RE_CACHE = new Map();
const phraseRe = p => { if (!RE_CACHE.has(p)) RE_CACHE.set(p, new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(p)}(?![\\p{L}\\p{N}])`, 'giu')); return RE_CACHE.get(p); };
const titleCase = s => s.replace(/\b\p{L}/gu, c => c.toUpperCase());

// Verhoeff checksum (Aadhaar) and Luhn (payment cards)
const VD = [[0,1,2,3,4,5,6,7,8,9],[1,2,3,4,0,6,7,8,9,5],[2,3,4,0,1,7,8,9,5,6],[3,4,0,1,2,8,9,5,6,7],[4,0,1,2,3,9,5,6,7,8],[5,9,8,7,6,0,4,3,2,1],[6,5,9,8,7,1,0,4,3,2],[7,6,5,9,8,2,1,0,4,3],[8,7,6,5,9,3,2,1,0,4],[9,8,7,6,5,4,3,2,1,0]];
const VP = [[0,1,2,3,4,5,6,7,8,9],[1,5,7,6,2,8,3,0,9,4],[5,8,0,3,7,9,6,1,4,2],[8,9,1,6,0,4,3,5,2,7],[9,4,5,3,1,2,6,8,7,0],[4,2,8,6,5,7,3,9,0,1],[2,7,9,3,8,0,6,4,1,5],[7,0,4,6,9,1,3,2,5,8]];
export const verhoeffValid = num => { let c = 0; const d = String(num).split('').reverse().map(Number); for (let i = 0; i < d.length; i++) c = VD[c][VP[i % 8][d[i]]]; return c === 0; };
export const luhnValid = num => { let s = 0, alt = false; for (let i = num.length - 1; i >= 0; i--) { let n = +num[i]; if (alt) { n *= 2; if (n > 9) n -= 9; } s += n; alt = !alt; } return s % 10 === 0; };

export function detectSensitive(text) {
  const found = new Set(); if (!text) return [];
  if (/\b[A-Z]{3}[ABCFGHLJPT][A-Z][0-9]{4}[A-Z]\b/.test(text)) found.add('PAN');
  for (const m of text.matchAll(/\b([2-9]\d{3})[ -]?(\d{4})[ -]?(\d{4})\b/g)) if (verhoeffValid(m[1] + m[2] + m[3])) { found.add('Aadhaar'); break; }
  for (const m of text.matchAll(/\b(?:\d[ -]?){13,19}\b/g)) { const d = m[0].replace(/\D/g, ''); if (d.length >= 13 && d.length <= 19 && /^[3-6]/.test(d) && luhnValid(d)) { found.add('Card number'); break; } }
  if (/\b[A-Z]{4}0[A-Z0-9]{6}\b/.test(text) && /ifsc/i.test(text)) found.add('Bank details');
  if (/\bpassport\s*(no|number)?[:\s]*[A-Z][0-9]{7}\b/i.test(text)) found.add('Passport number');
  return [...found];
}

function tokenScore(a, b) {
  const ta = new Set(a.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length > 1)), tb = new Set(b.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length > 1));
  if (!ta.size || !tb.size) return 0; let n = 0; for (const w of ta) if (tb.has(w) || [...tb].some(x => x.length > 3 && (x.startsWith(w) || w.startsWith(x)))) n++;
  return n / Math.min(ta.size, tb.size);
}

export function classify({ text = '', name = '', ext = '', folders = [], collections = [] } = {}) {
  const body = String(text || '').slice(0, 400000); const lower = body.toLowerCase();
  const fname = String(name || '').replace(/\.[^.]+$/, '').replace(/[_\-.]+/g, ' ');
  const scores = {}, evidence = {};
  for (const [cat, words] of Object.entries(LEX)) {
    let s = 0; const hits = [];
    for (const [phrase, w] of Object.entries(words)) {
      const re = phraseRe(phrase); re.lastIndex = 0;
      const n = lower ? (lower.match(re) || []).length : 0;
      const inName = re.test(fname.toLowerCase()); re.lastIndex = 0;
      if (n) { s += w * Math.min(1 + Math.log2(n), 3); hits.push([phrase, n]); }
      if (inName) { s += w * 1.5; hits.push([phrase, 1]); }
    }
    if (NAME_HINTS[cat].test(name)) s += 4;
    s += (EXT_PRIOR[ext] || {})[cat] || 0;
    scores[cat] = Math.round(s * 10) / 10; evidence[cat] = hits.sort((a, b) => b[1] - a[1]);
  }
  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const [top, topScore] = ranked[0], second = ranked[1][1];
  const sensitive = detectSensitive(body);
  const base = { engine: ENGINE, generated_at: new Date().toISOString(), analysed_chars: body.length, sensitive, status: 'pending' };
  if (topScore < 4) {
    if (!body.trim() && topScore === 0) return { ...base, status: 'unclassified', category: null, confidence: 0, tags: [], reasons: ['No readable text or filename clues'], scores };
    return { ...base, category: 'other', confidence: 0.3, tags: detectTags(body, name, []), reasons: ['Not enough evidence for a specific category'], scores, folder: null, collection: null };
  }
  const confidence = Math.min(0.97, Math.round((topScore / (topScore + second + 3)) * 100) / 100);
  const reasons = evidence[top].slice(0, 4).map(([p, n]) => n > 1 ? `“${p}” ×${n}` : `“${p}”`);
  if (NAME_HINTS[top].test(name)) reasons.push('filename');
  const tags = detectTags(body, name, evidence[top].slice(0, 3).map(([p]) => p));
  return { ...base, category: top, confidence, tags, reasons, scores, folder: suggestFolder(top, tags, folders), collection: suggestCollection(top, tags, collections) };
}

const TAG_SKIP = /(\bno\b|number|\bdate\b|bill to|ship to|subtotal|grand total|qty|unit price|amount due|balance due|order id|due date|hereby|party|parties|introduction|summary|results|skills|references)/i;
function detectTags(body, name, phrases) {
  const tags = []; const add = t => { t = t.trim(); if (t && t.length <= 40 && !tags.some(x => x.toLowerCase() === t.toLowerCase())) tags.push(t); };
  // Keep the most specific phrases: drop labels and phrases contained in a longer chosen phrase.
  const useful = phrases.filter(p => !TAG_SKIP.test(p)).sort((a, b) => b.length - a.length);
  useful.filter((p, i) => !useful.slice(0, i).some(q => q.includes(p))).slice(0, 2).forEach(p => add(titleCase(p)));
  const sample = name + ' ' + body.slice(0, 20000);
  const fy = sample.match(/\b(?:FY|F\.Y\.)\s?((?:20)?\d{2})\s?[-–/]\s?((?:20)?\d{2})\b/i);
  if (fy) add(`FY ${fy[1].slice(-2)}-${fy[2].slice(-2)}`);
  // Years: prefer ones written as part of a date; ignore implausible future years (often invoice or reference numbers).
  const maxYear = new Date().getFullYear() + 1, years = {};
  const dated = /\b\d{1,2}(?:st|nd|rd|th)?[\s/.-]+(?:\d{1,2}|jan\w*|feb\w*|mar\w*|apr\w*|may|jun\w*|jul\w*|aug\w*|sep\w*|oct\w*|nov\w*|dec\w*)[\s/.,-]+((?:19|20)\d{2})\b|\b(?:jan\w*|feb\w*|mar\w*|apr\w*|may|jun\w*|jul\w*|aug\w*|sep\w*|oct\w*|nov\w*|dec\w*)\s+\d{0,2},?\s*((?:19|20)\d{2})\b/gi;
  for (const m of sample.matchAll(dated)) { const y = +(m[1] || m[2]); if (y >= 1980 && y <= maxYear) years[y] = (years[y] || 0) + 3; }
  for (const m of sample.matchAll(/\b(19[89]\d|20\d{2})\b/g)) { const y = +m[1]; if (y <= maxYear) years[y] = (years[y] || 0) + 1; }
  const y = Object.entries(years).sort((a, b) => b[1] - a[1])[0]; if (y) add(y[0]);
  const lower = body.slice(0, 5000).toLowerCase(); const month = MONTHS.find(m => { const r = phraseRe(m); r.lastIndex = 0; return r.test(lower); });
  if (month && phrases.some(p => /invoice|statement|slip|bill/.test(p))) add(titleCase(month));
  return tags.slice(0, 6);
}
function suggestFolder(cat, tags, folders) {
  const label = CATEGORY_LABELS[cat]; let best = null, bestScore = 0;
  for (const f of folders || []) {
    if (f.deleted_at) continue;
    let s = tokenScore(f.name, [label, ...(FOLDER_SYNONYMS[cat] || [])].join(' '));
    s = Math.max(s, tokenScore(f.name, tags.join(' ')) * 0.8);
    if (s > bestScore) { bestScore = s; best = f; }
  }
  return bestScore >= 0.5 ? { id: best.id, name: best.name } : { new: label };
}
function suggestCollection(cat, tags, collections) {
  let best = null, bestScore = 0;
  for (const c of collections || []) { if (c.kind === 'smart') continue; const s = Math.max(tokenScore(c.name, CATEGORY_LABELS[cat] + ' ' + (FOLDER_SYNONYMS[cat] || []).join(' ')), tokenScore(c.name, tags.join(' '))); if (s > bestScore) { bestScore = s; best = c; } }
  return bestScore >= 0.5 ? { id: best.id, name: best.name } : null;
}
