/* ===== File registry, validation and upload transport (no Supabase imports, easy to test) ===== */
// Add more extensions here AND in supabase/migrations/002_multiformat.sql (allowed_extensions + storage policy).
export const TYPES = {
  document: ['pdf', 'doc', 'docx', 'txt', 'rtf', 'odt'], spreadsheet: ['xls', 'xlsx', 'csv', 'ods'], presentation: ['ppt', 'pptx', 'ppsx', 'odp'],
  image: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg'], archive: ['zip', 'rar', '7z'], audio: ['mp3', 'wav', 'aac', 'ogg', 'm4a'], video: ['mp4', 'webm', 'mov', 'mkv'],
  code: ['json', 'xml', 'html', 'css', 'js', 'py', 'java', 'sql', 'md', 'log', 'ts', 'c', 'cpp', 'cs', 'go', 'rs', 'php', 'rb', 'sh', 'yml', 'yaml', 'toml', 'ini', 'tex']
};
const MAP = {}; for (const [c, l] of Object.entries(TYPES)) l.forEach(e => MAP[e] = c);
export const ALLOWED_EXT = Object.keys(MAP);
export const extOf = n => (String(n).match(/\.([A-Za-z0-9]{1,10})$/) || [])[1]?.toLowerCase() || '';
export const categoryOf = n => MAP[extOf(n)] || null;
export const safeName = n => String(n).normalize('NFC').replace(/[\\/\u0000-\u001f<>:"|?*]/g, '_').replace(/^\.+/, '').slice(0, 200) || 'file';

// Magic-byte rules: every [offset, text] pair must match. Types without a rule skip this check.
const ZIPLIKE = [[0, 'PK']], MP4 = [[4, 'ftyp']], MKV = [[0, '\x1A\x45\xDF\xA3']];
const SIG = { pdf: [[0, '%PDF-']], png: [[0, '\x89PNG']], jpg: [[0, '\xFF\xD8\xFF']], jpeg: [[0, '\xFF\xD8\xFF']], gif: [[0, 'GIF8']], webp: [[0, 'RIFF'], [8, 'WEBP']],
  zip: ZIPLIKE, docx: ZIPLIKE, xlsx: ZIPLIKE, pptx: ZIPLIKE, ppsx: ZIPLIKE, odt: ZIPLIKE, ods: ZIPLIKE, odp: ZIPLIKE, rar: [[0, 'Rar!']], '7z': [[0, '7z\xBC\xAF']],
  mp4: MP4, m4a: MP4, mkv: MKV, webm: MKV, wav: [[0, 'RIFF'], [8, 'WAVE']], ogg: [[0, 'OggS']], doc: [[0, '\xD0\xCF\x11\xE0']], xls: [[0, '\xD0\xCF\x11\xE0']], ppt: [[0, '\xD0\xCF\x11\xE0']], rtf: [[0, '{\\rtf']] };
const TEXTY = ['txt', 'csv', ...TYPES.code];

export async function validateFile(file, maxBytes) {
  const ext = extOf(file.name);
  if (!file.size) return 'The file is empty.';
  if (!ext) return 'The file has no extension, so its type cannot be verified.';
  if (!MAP[ext]) return `“.${ext}” files are not allowed.`;
  if (file.size > maxBytes) return `The file is larger than the ${(maxBytes / 1048576).toFixed(0)} MB limit.`;
  const head = new Uint8Array(await file.slice(0, 4096).arrayBuffer()), bin = String.fromCharCode(...head.slice(0, 16));
  const rule = SIG[ext];
  if (rule && !rule.every(([o, s]) => bin.substr(o, s.length) === s)) return `The file content does not match its .${ext} extension.`;
  if (TEXTY.includes(ext) && head.includes(0)) return `This does not look like a text file (.${ext}).`;
  return null;
}

// Upload with real progress and cancel (XHR to the Storage REST endpoint, authorised as the signed-in user; RLS still applies).
export function uploadWithProgress({ base, key, token, bucket, path, file, onProgress }) {
  const xhr = new XMLHttpRequest();
  const p = new Promise((resolve, reject) => {
    xhr.open('POST', `${base}/storage/v1/object/${bucket}/${path}`);
    xhr.setRequestHeader('Authorization', 'Bearer ' + token); xhr.setRequestHeader('apikey', key);
    xhr.setRequestHeader('x-upsert', 'false'); xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
    xhr.upload.onprogress = e => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => xhr.status < 300 ? resolve() : reject(new Error(
      xhr.status === 401 || xhr.status === 403 ? 'Permission denied or your session expired. Sign in again.' : xhr.status === 413 ? 'The file exceeds the storage size limit.' :
      xhr.status === 415 ? 'Storage rejected this file type.' : 'Storage error (' + xhr.status + '). Please retry.'));
    xhr.onerror = () => reject(new Error('Network error. Check your connection and retry.'));
    xhr.onabort = () => reject(Object.assign(new Error('cancelled'), { cancelled: true }));
    xhr.send(file);
  });
  p.abort = () => xhr.abort(); return p;
}

// SHA-256 of a Blob/File/ArrayBuffer as lowercase hex (Web Crypto; files are at most 25 MB).
export async function sha256Hex(data) {
  const buf = data instanceof ArrayBuffer ? data : ArrayBuffer.isView(data) ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : await data.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}
