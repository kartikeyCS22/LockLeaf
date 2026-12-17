/* ===== Text comparison: Myers diff (lines), word-level refinement, page similarity ===== */

// Returns [{op:'=',a,b}|{op:'-',a}|{op:'+',b}] transforming array a into array b.
export function diffArrays(a, b, { maxEdits = 8000 } = {}) {
  let start = 0; while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length; while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const A = a.slice(start, endA), B = b.slice(start, endB), N = A.length, M = B.length, max = N + M;
  const prefix = a.slice(0, start).map(x => ({ op: '=', a: x, b: x })), suffix = a.slice(endA).map(x => ({ op: '=', a: x, b: x }));
  if (!N) return [...prefix, ...B.map(x => ({ op: '+', b: x })), ...suffix];
  if (!M) return [...prefix, ...A.map(x => ({ op: '-', a: x })), ...suffix];
  const v = new Int32Array(2 * max + 2), trace = []; const off = max + 1; let found = false;
  for (let d = 0; d <= Math.min(max, maxEdits); d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = (k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k; while (x < N && y < M && A[x] === B[y]) { x++; y++; }
      v[off + k] = x; if (x >= N && y >= M) { found = true; break; }
    }
    if (found) break;
  }
  if (!found) return [...prefix, ...A.map(x => ({ op: '-', a: x })), ...B.map(x => ({ op: '+', b: x })), ...suffix]; // too different: full replace
  const ops = []; let x = N, y = M;
  for (let d = trace.length - 1; d >= 0 && (x > 0 || y > 0); d--) {
    const vv = trace[d], k = x - y;
    const prevK = (k === -d || (k !== d && vv[off + k - 1] < vv[off + k + 1])) ? k + 1 : k - 1;
    const prevX = vv[off + prevK], prevY = prevX - prevK;
    while (x > prevX && y > prevY) { ops.push({ op: '=', a: A[x - 1], b: B[y - 1] }); x--; y--; }
    if (d > 0) { if (x === prevX) ops.push({ op: '+', b: B[y - 1] }); else ops.push({ op: '-', a: A[x - 1] }); }
    x = prevX; y = prevY;
  }
  return [...prefix, ...ops.reverse(), ...suffix];
}

const normLine = s => s.replace(/\s+/g, ' ').trim();
export function toLines(text) { return String(text || '').replace(/\r\n?/g, '\n').split('\n').map(normLine).filter((l, i, arr) => l || (i > 0 && arr[i - 1])); }

// Line diff where adjacent delete/insert runs are paired into "changed" lines with word-level detail.
export function diffText(textA, textB, opts) {
  const raw = diffArrays(toLines(textA), toLines(textB), opts); const rows = []; const stats = { added: 0, removed: 0, changed: 0, unchanged: 0 };
  for (let i = 0; i < raw.length;) {
    if (raw[i].op === '=') { rows.push({ type: 'same', a: raw[i].a, b: raw[i].b }); stats.unchanged++; i++; continue; }
    const dels = [], ins = []; while (i < raw.length && raw[i].op !== '=') { (raw[i].op === '-' ? dels : ins).push(raw[i]); i++; }
    const pairs = Math.min(dels.length, ins.length);
    for (let j = 0; j < pairs; j++) {
      if (similarity(dels[j].a, ins[j].b) >= 0.35) { rows.push({ type: 'changed', a: dels[j].a, b: ins[j].b, words: diffWords(dels[j].a, ins[j].b) }); stats.changed++; }
      else { rows.push({ type: 'removed', a: dels[j].a }); rows.push({ type: 'added', b: ins[j].b }); stats.removed++; stats.added++; }
    }
    for (let j = pairs; j < dels.length; j++) { rows.push({ type: 'removed', a: dels[j].a }); stats.removed++; }
    for (let j = pairs; j < ins.length; j++) { rows.push({ type: 'added', b: ins[j].b }); stats.added++; }
  }
  return { rows, stats };
}
export function diffWords(a, b) { return diffArrays(String(a).split(/(\s+)/).filter(Boolean), String(b).split(/(\s+)/).filter(Boolean), { maxEdits: 2000 }); }

const words = s => new Set(String(s || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length > 1));
export function similarity(a, b) { const A = words(a), B = words(b); if (!A.size && !B.size) return 1; let n = 0; for (const w of A) if (B.has(w)) n++; return n / (A.size + B.size - n || 1); }

// Collapse long unchanged runs to keep the view readable.
export function hunks(rows, context = 2) {
  const keep = rows.map(r => r.type !== 'same'); const out = []; let skipped = 0;
  rows.forEach((r, i) => {
    const near = keep.slice(Math.max(0, i - context), i + context + 1).some(Boolean);
    if (r.type !== 'same' || near) { if (skipped) { out.push({ type: 'skip', count: skipped }); skipped = 0; } out.push(r); } else skipped++;
  });
  if (skipped) out.push({ type: 'skip', count: skipped });
  return out;
}
export function comparePages(pagesA, pagesB) {
  const n = Math.max(pagesA.length, pagesB.length); const out = [];
  for (let i = 0; i < n; i++) {
    const a = pagesA[i], b = pagesB[i];
    out.push({ page: i + 1, status: a === undefined ? 'added' : b === undefined ? 'removed' : normLine(a) === normLine(b) ? 'same' : 'changed', similarity: a !== undefined && b !== undefined ? similarity(a, b) : 0 });
  }
  return out;
}
