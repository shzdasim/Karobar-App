// Encrypted backup container (database encryption Phase 1, 2026-12-14).
//
// Envelope encryption, self-contained file — a backup copied to USB /
// offsite / a new PC can be restored with ONLY the backup password or
// the recovery key, nothing from the original database:
//
//   random file key (FK)  --AES-256-GCM-->  backup data
//   master key (MK)       --wraps-------->  FK            (in header)
//   password --scrypt--> KEK --wraps----->  MK            (in header)
//   recovery key --scrypt--> KEK --wraps->  MK            (in header)
//
// The header bytes are the GCM additional authenticated data, so any
// header tampering fails decryption. The GCM tag is the last 16 bytes.
// Plaintext SHA-256 + size in the header are verified after decrypt.
//
// Nothing here touches the live database. Plain backups (no magic
// header) keep restoring exactly as before.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');

const MAGIC = Buffer.from('KAROBAR-ENC-BACKUP v1\n', 'utf8');
const SCRYPT = { N: 32768, r: 8, p: 1, keylen: 32, maxmem: 128 * 1024 * 1024 };
const TAG_LEN = 16;

function scryptKey(secret, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(String(secret), salt, SCRYPT.keylen,
      { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: SCRYPT.maxmem },
      (err, key) => (err ? reject(err) : resolve(key)));
  });
}

// Wrap (encrypt) a 32-byte key with a KEK. Returns JSON-safe object.
function wrapKey(kek, keyToWrap, aadLabel) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', kek, iv);
  cipher.setAAD(Buffer.from(`karobar-backup-wrap:${aadLabel}`, 'utf8'));
  const data = Buffer.concat([cipher.update(keyToWrap), cipher.final()]);
  return {
    iv: iv.toString('base64'),
    data: data.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
  };
}

function unwrapKey(kek, wrapped, aadLabel) {
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm', kek, Buffer.from(wrapped.iv, 'base64'));
  decipher.setAAD(Buffer.from(`karobar-backup-wrap:${aadLabel}`, 'utf8'));
  decipher.setAuthTag(Buffer.from(wrapped.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(wrapped.data, 'base64')),
    decipher.final(),
  ]);
}

// Wrap the master key under a user secret (password or recovery key).
async function wrapMasterKeyWithSecret(masterKey, secret, label) {
  const salt = crypto.randomBytes(16);
  const kek = await scryptKey(secret, salt);
  return { salt: salt.toString('base64'), ...wrapKey(kek, masterKey, label) };
}

// Returns the master key, or null when the secret does not unwrap it
// (wrong secret and tampered wrap are indistinguishable — by design).
async function unwrapMasterKeyWithSecret(wrapped, secret, label) {
  if (!wrapped || !wrapped.salt || !secret) return null;
  try {
    const kek = await scryptKey(secret, Buffer.from(wrapped.salt, 'base64'));
    const mk = unwrapKey(kek, wrapped, label);
    return mk.length === 32 ? mk : null;
  } catch {
    return null;
  }
}

// --- recovery key: 256-bit, base32, grouped for paper -----------------
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function generateRecoveryKey() {
  const bytes = crypto.randomBytes(32);
  let bits = 0; let value = 0; let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out.match(/.{1,4}/g).join('-');
}

function normalizeRecoveryKey(input) {
  return String(input || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
}

function looksLikeRecoveryKey(input) {
  return normalizeRecoveryKey(input).length >= 40;
}

// --- container ---------------------------------------------------------
async function sha256File(filepath) {
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(filepath), new Transform({
    transform(chunk, _enc, cb) { hash.update(chunk); cb(); },
  }));
  return hash.digest('hex');
}

// Encrypt plainPath -> encPath. `wraps` carries the master-key wraps
// (mk_by_password / mk_by_recovery) copied into the header so the file
// is self-contained. Returns header metadata.
async function encryptBackupFile(plainPath, encPath, { masterKey, keyId, wraps, originalFilename }) {
  const stat = await fs.promises.stat(plainPath);
  const plaintextSha256 = await sha256File(plainPath);
  const fileKey = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const header = {
    v: 1,
    alg: 'AES-256-GCM',
    kdf: 'scrypt',
    scrypt: { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p },
    key_id: keyId,
    created_at: new Date().toISOString(),
    original_filename: originalFilename || path.basename(plainPath),
    original_ext: path.extname(originalFilename || plainPath).replace(/^\./, ''),
    plaintext_size: stat.size,
    plaintext_sha256: plaintextSha256,
    iv: iv.toString('base64'),
    fk_by_mk: wrapKey(masterKey, fileKey, `fk:${keyId}`),
    mk_by_password: wraps.mk_by_password || null,
    mk_by_recovery: wraps.mk_by_recovery || null,
  };
  const headerJson = Buffer.from(JSON.stringify(header), 'utf8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(headerJson.length, 0);
  const prefix = Buffer.concat([MAGIC, lenBuf, headerJson]);

  const cipher = crypto.createCipheriv('aes-256-gcm', fileKey, iv);
  cipher.setAAD(prefix);
  const tmp = `${encPath}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const out = fs.createWriteStream(tmp, { mode: 0o600 });
  out.write(prefix);
  await pipeline(fs.createReadStream(plainPath), cipher, out, { end: false });
  await new Promise((resolve, reject) => {
    out.end(cipher.getAuthTag(), (err) => (err ? reject(err) : resolve()));
  });
  await fs.promises.rename(tmp, encPath);
  return header;
}

async function readHeader(filepath) {
  const fd = await fs.promises.open(filepath, 'r');
  try {
    const stat = await fd.stat();
    const head = Buffer.alloc(MAGIC.length + 4);
    const { bytesRead } = await fd.read(head, 0, head.length, 0);
    if (bytesRead < head.length || !head.subarray(0, MAGIC.length).equals(MAGIC)) {
      return null; // plain backup
    }
    const headerLen = head.readUInt32BE(MAGIC.length);
    if (headerLen < 2 || headerLen > 1024 * 1024
      || MAGIC.length + 4 + headerLen + TAG_LEN > stat.size) {
      throw new Error('Encrypted backup header is damaged.');
    }
    const headerJson = Buffer.alloc(headerLen);
    await fd.read(headerJson, 0, headerLen, MAGIC.length + 4);
    let header;
    try { header = JSON.parse(headerJson.toString('utf8')); } catch {
      throw new Error('Encrypted backup header is damaged.');
    }
    if (header.v !== 1 || header.alg !== 'AES-256-GCM') {
      throw new Error('Unsupported encrypted backup format.');
    }
    return {
      header,
      prefix: Buffer.concat([head, headerJson]),
      dataStart: MAGIC.length + 4 + headerLen,
      fileSize: stat.size,
    };
  } finally {
    await fd.close();
  }
}

async function isEncryptedBackupFile(filepath) {
  try { return Boolean(await readHeader(filepath)); } catch { return false; }
}

// Resolve the master key for a header from a user secret (password or
// recovery key — both wraps are tried) or a directly supplied MK
// (same-PC machine key path). Returns null when nothing unwraps.
async function resolveMasterKey(header, { secret = null, masterKey = null } = {}) {
  if (masterKey && masterKey.length === 32) {
    // Prove it is the right MK by unwrapping the file key.
    try { unwrapKey(masterKey, header.fk_by_mk, `fk:${header.key_id}`); return masterKey; }
    catch { /* fall through to secret */ }
  }
  if (secret) {
    const byPassword = await unwrapMasterKeyWithSecret(
      header.mk_by_password, secret, 'mk:password');
    if (byPassword) return byPassword;
    const normalized = normalizeRecoveryKey(secret);
    if (normalized.length >= 40) {
      const byRecovery = await unwrapMasterKeyWithSecret(
        header.mk_by_recovery, normalized, 'mk:recovery');
      if (byRecovery) return byRecovery;
    }
  }
  return null;
}

const WRONG_SECRET_MSG = 'Wrong backup password / recovery key, or the encrypted backup file is damaged or tampered with. Nothing was restored.';

// Decrypt encPath -> plainPath (mode 0600). Throws WRONG_SECRET_MSG on
// wrong secret / tamper; partial output is always removed.
async function decryptBackupFile(encPath, plainPath, { secret = null, masterKey = null } = {}) {
  const parsed = await readHeader(encPath);
  if (!parsed) throw new Error('File is not an encrypted Karobar backup.');
  const { header, prefix, dataStart, fileSize } = parsed;
  const mk = await resolveMasterKey(header, { secret, masterKey });
  if (!mk) throw new Error(WRONG_SECRET_MSG);
  let fileKey;
  try {
    fileKey = unwrapKey(mk, header.fk_by_mk, `fk:${header.key_id}`);
  } catch {
    throw new Error(WRONG_SECRET_MSG);
  }
  const tagFd = await fs.promises.open(encPath, 'r');
  const tag = Buffer.alloc(TAG_LEN);
  try { await tagFd.read(tag, 0, TAG_LEN, fileSize - TAG_LEN); } finally { await tagFd.close(); }

  const decipher = crypto.createDecipheriv(
    'aes-256-gcm', fileKey, Buffer.from(header.iv, 'base64'));
  decipher.setAAD(prefix);
  decipher.setAuthTag(tag);
  const hash = crypto.createHash('sha256');
  let written = 0;
  const meter = new Transform({
    transform(chunk, _enc, cb) { hash.update(chunk); written += chunk.length; cb(null, chunk); },
  });
  try {
    await pipeline(
      fs.createReadStream(encPath, { start: dataStart, end: fileSize - TAG_LEN - 1 }),
      decipher,
      meter,
      fs.createWriteStream(plainPath, { mode: 0o600 }),
    );
  } catch {
    try { await fs.promises.unlink(plainPath); } catch { /* gone */ }
    throw new Error(WRONG_SECRET_MSG);
  }
  if (written !== header.plaintext_size || hash.digest('hex') !== header.plaintext_sha256) {
    try { await fs.promises.unlink(plainPath); } catch { /* gone */ }
    throw new Error(WRONG_SECRET_MSG);
  }
  return header;
}

module.exports = {
  MAGIC,
  SCRYPT,
  wrapKey,
  unwrapKey,
  wrapMasterKeyWithSecret,
  unwrapMasterKeyWithSecret,
  generateRecoveryKey,
  normalizeRecoveryKey,
  looksLikeRecoveryKey,
  encryptBackupFile,
  decryptBackupFile,
  readHeader,
  isEncryptedBackupFile,
  resolveMasterKey,
  WRONG_SECRET_MSG,
};
