import { validateFile, extOf, categoryOf, safeName, ALLOWED_EXT } from '../js/files.js';
const mk = (name, bytes, pad = 0) => Object.assign(new Blob([typeof bytes === 'string' ? Uint8Array.from([...bytes].map(c => c.charCodeAt(0))) : bytes, new Uint8Array(pad)]), { name });
const T = [['a.pdf', '%PDF-1.7', 10, null], ['fake.pdf', 'hello world', 10, 'content'], ['x.exe', 'MZ', 10, 'not allowed'], ['e.txt', '', 0, 'empty'], ['p.png', '\x89PNG\r\n', 8, null],
 ['d.docx', 'PK\x03\x04', 8, null], ['d.docx', 'abcdefgh', 8, 'content'], ['v.mp4', '\0\0\0\x18ftypmp42', 4, null], ['s.py', 'print(1)', 0, null], ['s.py', 'a\0b', 4, 'text file'], ['noext', 'abc', 0, 'no extension'], ['m.mp3', 'ID3', 20, null], ['i.webp', 'RIFF\0\0\0\0WEBP', 4, null]];
let fail = 0; for (const [n, b, pad, want] of T) { const r = await validateFile(mk(n, b, pad), 1e6); const ok = want === null ? r === null : r?.includes(want); if (!ok) fail++; console.log(ok ? 'PASS' : 'FAIL', n, '->', r); }
const big = await validateFile(mk('b.zip', 'PK', 2e6), 1e6); console.log(big?.includes('larger') ? 'PASS' : 'FAIL', 'oversize ->', big);
console.log(extOf('A.TAR.GZ'), categoryOf('x.MP4'), safeName('../../a/b:c.pdf'), ALLOWED_EXT.length + ' extensions'); process.exit(fail);
