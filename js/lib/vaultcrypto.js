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
export async function createVault(passphrase, iterations = PBKDF2_ITERATIONS, { withRecovery = false } = {}) {
  const salt = rand(16), wrapIv = rand(12);
  const master = await subtle().generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt', 'wrapKey', 'unwrapKey']);
  const kek = await deriveKek(passphrase, salt, iterations);
  const wrapped = await subtle().wrapKey('raw', master, kek, { name: 'AES-GCM', iv: wrapIv });
  const record = { kdf: 'PBKDF2-SHA256', iterations, salt: toB64(salt), wrapped_key: toB64(wrapped), wrap_iv: toB64(wrapIv) };
  let recoveryKey = null, recovery = null;
  if (withRecovery) { recoveryKey = newRecoveryKey(); recovery = await wrapForRecovery(master, recoveryKey); }
  return { record, master: await unlockVault(passphrase, record), recoveryKey, recovery };   // re-import as non-extractable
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

/* ---------- recovery key (LockLeaf Part 4) ----------
   A random 160-bit recovery key, shown once as 8 groups of 4 characters (Crockford base32: no I, L, O, U).
   recovery key --HKDF-SHA256 (random salt)--> wrapping key --AES-GCM wrap--> the SAME vault master key.
   The server stores only that wrapped copy, so recovering re-wraps the master key with a new passphrase
   and every vault file stays readable. LockLeaf never sees the recovery key. */
const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export class WrongRecoveryKeyError extends Error { constructor() { super('That recovery key does not match this vault.'); this.name = 'WrongRecoveryKeyError'; } }
export function newRecoveryKey() {
  const bytes = rand(20); let bits = 0, value = 0, out = '';
  for (const b of bytes) { value = (value << 8) | b; bits += 8; while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; } }
  return out;                                                   // 32 characters
}
export const formatRecoveryKey = k => k.match(/.{1,4}/g).join('-');
// Accepts what people type: any case, spaces or dashes, and the look-alikes O→0, I/L→1, U→V.
export function parseRecoveryKey(input) {
  const s = String(input || '').toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1').replace(/U/g, 'V');
  return s.length === 32 && [...s].every(c => B32.includes(c)) ? s : null;
}
async function recoveryKek(recoveryKey, salt) {
  const base = await subtle().importKey('raw', te.encode('LLRK1:' + recoveryKey), 'HKDF', false, ['deriveKey']);
  return subtle().deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: te.encode('LockLeaf vault recovery v1') }, base, { name: 'AES-GCM', length: 256 }, false, ['wrapKey', 'unwrapKey']);
}
// master must be extractable. Returns the row for vault_recovery_keys.
export async function wrapForRecovery(master, recoveryKey) {
  const salt = rand(16), iv = rand(12), kek = await recoveryKek(recoveryKey, salt);
  const wrapped = await subtle().wrapKey('raw', master, kek, { name: 'AES-GCM', iv });
  return { kdf: 'HKDF-SHA256', salt: toB64(salt), wrapped_key: toB64(wrapped), wrap_iv: toB64(iv), key_hint: recoveryKey.slice(-4) };
}
export async function unwrapWithRecovery(recoveryKey, rec) {
  const kek = await recoveryKek(recoveryKey, fromB64(rec.salt));
  try {
    return await subtle().unwrapKey('raw', fromB64(rec.wrapped_key), kek, { name: 'AES-GCM', iv: fromB64(rec.wrap_iv) },
      { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt', 'wrapKey', 'unwrapKey']);
  } catch { throw new WrongRecoveryKeyError(); }
}
// Wraps an (extractable) master key with a passphrase. Returns the fields of vault_keys.
export async function wrapWithPassphrase(master, passphrase, iterations = PBKDF2_ITERATIONS) {
  const salt = rand(16), wrapIv = rand(12), kek = await deriveKek(passphrase, salt, iterations);
  const wrapped = await subtle().wrapKey('raw', master, kek, { name: 'AES-GCM', iv: wrapIv });
  return { iterations, salt: toB64(salt), wrapped_key: toB64(wrapped), wrap_iv: toB64(wrapIv) };
}
// New recovery key for an existing vault (needs the current passphrase to reach the master key).
export async function createRecoveryKey(passphrase, record) {
  const master = await unlockVault(passphrase, record, { extractable: true });
  const recoveryKey = newRecoveryKey();
  return { recoveryKey, recovery: await wrapForRecovery(master, recoveryKey) };
}
// Recovery: recovery key → master key → wrapped again with the new passphrase, plus a fresh recovery key.
export async function recoverVault(recoveryKey, recoveryRecord, newPassphrase, { iterations = PBKDF2_ITERATIONS, check } = {}) {
  const master = await unwrapWithRecovery(recoveryKey, recoveryRecord);
  if (check) await check(master);                               // e.g. decrypt one vault item's metadata
  const nextRecoveryKey = newRecoveryKey();
  const out = { vault: await wrapWithPassphrase(master, newPassphrase, iterations), recovery: await wrapForRecovery(master, nextRecoveryKey), recoveryKey: nextRecoveryKey };
  const raw = new Uint8Array(await subtle().exportKey('raw', master));   // keep only a non-extractable copy for the session
  out.master = await subtle().importKey('raw', raw, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt', 'wrapKey', 'unwrapKey']);
  raw.fill(0);
  return out;
}
