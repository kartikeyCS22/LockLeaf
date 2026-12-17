/* ===== Private Vault cryptography (Web Crypto, runs only on this device) =====
   passphrase --PBKDF2-SHA256 (600k iterations, random salt)--> key-encryption key
   key-encryption key --AES-GCM wrap--> random 256-bit vault master key (stored wrapped)
   master key --AES-GCM wrap--> random per-file key;  per-file key --AES-GCM--> file bytes
   master key --AES-GCM--> file metadata (name, type, size)
   The server receives only ciphertext, wrapped keys, salts and IVs. */

export const PBKDF2_ITERATIONS = 600000;
const te = new TextEncoder(), td = new TextDecoder();
const subtle = () => globalThis.crypto.subtle;
export const toB64 = bytes => { const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes); let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };
export const fromB64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const rand = n => globalThis.crypto.getRandomValues(new Uint8Array(n));

async function deriveKek(passphrase, salt, iterations) {
  const base = await subtle().importKey('raw', te.encode(passphrase.normalize('NFKC')), 'PBKDF2', false, ['deriveKey']);
  return subtle().deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, { name: 'AES-GCM', length: 256 }, false, ['wrapKey', 'unwrapKey']);
}
export class WrongPassphraseError extends Error { constructor() { super('That passphrase does not unlock this vault.'); this.name = 'WrongPassphraseError'; } }

export function passphraseProblem(p) {
  if (!p || p.length < 10) return 'Use at least 10 characters.';
  if (new Set(p).size < 5) return 'Use a less repetitive passphrase.';
  return null;
}
export async function createVault(passphrase, iterations = PBKDF2_ITERATIONS) {
  const salt = rand(16), wrapIv = rand(12);
  const master = await subtle().generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt', 'wrapKey', 'unwrapKey']);
  const kek = await deriveKek(passphrase, salt, iterations);
  const wrapped = await subtle().wrapKey('raw', master, kek, { name: 'AES-GCM', iv: wrapIv });
  const record = { kdf: 'PBKDF2-SHA256', iterations, salt: toB64(salt), wrapped_key: toB64(wrapped), wrap_iv: toB64(wrapIv) };
  return { record, master: await unlockVault(passphrase, record) };   // re-import as non-extractable
}
export async function unlockVault(passphrase, record, { extractable = false } = {}) {
  const kek = await deriveKek(passphrase, fromB64(record.salt), record.iterations);
  try {
    return await subtle().unwrapKey('raw', fromB64(record.wrapped_key), kek, { name: 'AES-GCM', iv: fromB64(record.wrap_iv) },
      { name: 'AES-GCM', length: 256 }, extractable, ['encrypt', 'decrypt', 'wrapKey', 'unwrapKey']);
  } catch { throw new WrongPassphraseError(); }
}
export async function changePassphrase(oldPass, newPass, record) {
  const master = await unlockVault(oldPass, record, { extractable: true });
  const salt = rand(16), wrapIv = rand(12), kek = await deriveKek(newPass, salt, record.iterations || PBKDF2_ITERATIONS);
  const wrapped = await subtle().wrapKey('raw', master, kek, { name: 'AES-GCM', iv: wrapIv });
  return { iterations: record.iterations || PBKDF2_ITERATIONS, salt: toB64(salt), wrapped_key: toB64(wrapped), wrap_iv: toB64(wrapIv) };
}
export async function encryptFile(master, data, meta) {
  const fileKey = await subtle().generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  const fileIv = rand(12), keyIv = rand(12), metaIv = rand(12);
  const cipher = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv: fileIv }, fileKey, data));
  const wrapped = await subtle().wrapKey('raw', fileKey, master, { name: 'AES-GCM', iv: keyIv });
  const encMeta = await subtle().encrypt({ name: 'AES-GCM', iv: metaIv }, master, te.encode(JSON.stringify(meta)));
  return { cipher, item: { enc_meta: toB64(encMeta), meta_iv: toB64(metaIv), file_iv: toB64(fileIv), wrapped_file_key: toB64(wrapped), file_key_iv: toB64(keyIv) } };
}
export async function decryptMeta(master, item) {
  const plain = await subtle().decrypt({ name: 'AES-GCM', iv: fromB64(item.meta_iv) }, master, fromB64(item.enc_meta));
  return JSON.parse(td.decode(plain));
}
export async function decryptFile(master, cipher, item) {
  const fileKey = await subtle().unwrapKey('raw', fromB64(item.wrapped_file_key), master, { name: 'AES-GCM', iv: fromB64(item.file_key_iv) }, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  return subtle().decrypt({ name: 'AES-GCM', iv: fromB64(item.file_iv) }, fileKey, cipher);
}
