// Server identity + TLS transport (multi-terminal Phase 1B).
//
// The shop server has a cryptographic identity separate from the shop
// database: a self-signed EC P-256 certificate + private key generated
// on this PC, stored as 0600 files OUTSIDE the database and outside
// any served directory (next to the SQLite file by default;
// KAROBAR_IDENTITY_DIR overrides). Consequences, all deliberate:
//
// - In-app SQLite import cannot touch it (it is not a table), and the
//   pairing tables that DO live in the DB are import-protected like
//   `terminals` (routes/sqliteImport.js PROTECTED_TABLES).
// - Restoring a database backup onto another PC does NOT carry the
//   identity with it. The new PC generates a fresh certificate, its
//   fingerprint differs, and paired counters REFUSE it until a human
//   confirms the new fingerprint or re-pairs. A restored backup is a
//   new trust event — never silent cert trust (ChatGPT 1A-review gate).
// - Reinstalling the app over the same data directory keeps the
//   identity, so counters keep working (D4 preservation spirit).
//
// Certificate generation is pure Node stdlib (crypto keypair + manual
// DER encoding + ECDSA-SHA256 signature) — no new dependency, so this
// stays patch territory. The terminal pins the SHA-256 fingerprint at
// pairing time (1C shell, safeStorage) and refuses any other
// certificate for this server UUID. Legitimate rotation: admin rotates
// here (old fingerprint remembered + shown), counters refuse the new
// cert until the admin confirms the new fingerprint on each counter or
// re-pairs it — the refusal IS the recovery flow, there is no silent
// accept path.
//
// TLS listener: HTTPS on KAROBAR_TLS_PORT (default 3443), bound only
// while server mode is ON. Standalone mode opens no LAN TLS listener
// and the existing HTTP listener is untouched. Pairing endpoints
// additionally refuse non-TLS non-loopback callers (routes/pairing.js),
// so a credential can only ever be delivered over this listener (or
// loopback on the server PC itself).
const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');

const TLS_PORT = parseInt(process.env.KAROBAR_TLS_PORT, 10) || 3443;
const CERT_VALIDITY_YEARS = 10;

function identityDir() {
  if (process.env.KAROBAR_IDENTITY_DIR) return process.env.KAROBAR_IDENTITY_DIR;
  if ((process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql' && process.env.SQLITE_PATH) {
    return path.join(path.dirname(process.env.SQLITE_PATH), '.karobar-identity');
  }
  const base = process.env.KAROBAR_STORAGE_DIR
    || path.join(__dirname, '..', '..', '..', 'public', 'storage');
  return path.join(base, '.karobar-identity');
}

function identityPaths() {
  const dir = identityDir();
  return {
    dir,
    meta: path.join(dir, 'identity.json'),
    cert: path.join(dir, 'server-tls-cert.pem'),
    key: path.join(dir, 'server-tls-key.pem'),
  };
}

// --- Minimal DER encoding for a self-signed X.509 certificate ---
function derLen(n) {
  if (n < 128) return Buffer.from([n]);
  const bytes = [];
  while (n > 0) { bytes.unshift(n & 0xff); n >>= 8; }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function tlv(tag, content) {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}
const seq = (...parts) => tlv(0x30, Buffer.concat(parts));
const setOf = (...parts) => tlv(0x31, Buffer.concat(parts));
function oid(arcs) {
  const bytes = [40 * arcs[0] + arcs[1]];
  for (const v of arcs.slice(2)) {
    const stack = [v & 0x7f];
    let x = v >> 7;
    while (x > 0) { stack.unshift(0x80 | (x & 0x7f)); x >>= 7; }
    bytes.push(...stack);
  }
  return tlv(0x06, Buffer.from(bytes));
}
function derInt(buf) {
  let b = Buffer.from(buf);
  while (b.length > 1 && b[0] === 0 && (b[1] & 0x80) === 0) b = b.subarray(1);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return tlv(0x02, b);
}
const utf8 = (s) => tlv(0x0c, Buffer.from(String(s), 'utf8'));
function utcTime(d) {
  const p = (n) => String(n).padStart(2, '0');
  // UTCTime is only valid to 2049; 10-year validity from any plausible
  // install date stays inside that.
  return tlv(0x17, Buffer.from(
    `${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}`
    + `${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`, 'ascii'));
}
const bitString = (buf) => tlv(0x03, Buffer.concat([Buffer.from([0]), buf]));
const octetString = (buf) => tlv(0x04, buf);
const explicit = (n, content) => tlv(0xa0 + n, content);
const implicitPrimitive = (n, content) => tlv(0x80 + n, content);

function derTime(d) {
  if (d.getUTCFullYear() < 2050) return utcTime(d);
  const p = (n) => String(n).padStart(2, '0');
  return tlv(0x18, Buffer.from( // GeneralizedTime
    `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}`
    + `${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`, 'ascii'));
}
function ipBytes(ip) {
  const parts = String(ip).split('.').map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return Buffer.from(parts);
}
// KeyUsage BIT STRING: bit 0 digitalSignature, 5 keyCertSign, 6 cRLSign.
function keyUsageExt(bits) {
  const bytes = Buffer.alloc(1);
  for (const b of bits) bytes[0] |= (0x80 >> b);
  const unused = 7 - Math.max(...bits);
  return seq(
    oid([2, 5, 29, 15]),
    tlv(0x01, Buffer.from([0xff])), // critical
    octetString(tlv(0x03, Buffer.concat([Buffer.from([unused]), bytes]))),
  );
}
function pemOf(der) {
  return '-----BEGIN CERTIFICATE-----\n'
    + der.toString('base64').match(/.{1,64}/g).join('\n')
    + '\n-----END CERTIFICATE-----\n';
}

// One certificate builder for the shop identity (self-signed, pinned
// by fingerprint) and for QR phone capture (local CA + leaf, below).
// Capture leaf follows Apple's trusted-certificate rules so iOS
// Safari accepts it once the CA is trusted, and offers the normal
// "visit this website" path before that: SAN with the LAN IP,
// ExtendedKeyUsage serverAuth, SHA-256, validity <= 825 days.
function buildCertificate({
  commonName, issuerName = null, issuerKey = null, publicKey,
  dnsNames = ['karobar.local'], ipAddresses = ['127.0.0.1'],
  validityDays = CERT_VALIDITY_YEARS * 365, isCA = false,
  serverAuth = false, keyUsageBits = null, authorityKeyId = null,
}) {
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const algId = seq(oid([1, 2, 840, 10045, 4, 3, 2])); // ecdsa-with-SHA256
  const nameOf = (cn) => seq(setOf(seq(oid([2, 5, 4, 3]), utf8(cn))));
  const subject = nameOf(commonName || 'Karobar Shop Server');
  const issuer = issuerName ? nameOf(issuerName) : subject;
  const now = new Date(Date.now() - 24 * 3600 * 1000); // tolerate phone/PC clock skew
  const later = new Date(now.getTime() + validityDays * 24 * 3600 * 1000);
  const subjectKeyId = crypto.createHash('sha1').update(spki).digest();
  const sanEntries = [
    ...dnsNames.map((d) => implicitPrimitive(2, Buffer.from(d, 'ascii'))),
    ...ipAddresses.map(ipBytes).filter(Boolean).map((b) => implicitPrimitive(7, b)),
  ];
  const extensions = [
    seq(oid([2, 5, 29, 17]), octetString(seq(...sanEntries))),
    seq(
      oid([2, 5, 29, 19]),
      tlv(0x01, Buffer.from([0xff])), // critical
      // CA:TRUE with pathLen 0, or CA:FALSE (empty sequence).
      octetString(isCA
        ? seq(tlv(0x01, Buffer.from([0xff])), derInt(Buffer.from([0])))
        : seq()),
    ),
  ];
  if (keyUsageBits && keyUsageBits.length) extensions.push(keyUsageExt(keyUsageBits));
  if (serverAuth) {
    extensions.push(seq(
      oid([2, 5, 29, 37]),
      octetString(seq(oid([1, 3, 6, 1, 5, 5, 7, 3, 1]))), // id-kp-serverAuth
    ));
  }
  extensions.push(seq(oid([2, 5, 29, 14]), octetString(octetString(subjectKeyId))));
  if (authorityKeyId) {
    extensions.push(seq(
      oid([2, 5, 29, 35]),
      octetString(seq(implicitPrimitive(0, authorityKeyId))),
    ));
  }
  const tbs = seq(
    explicit(0, derInt(Buffer.from([2]))), // v3
    derInt(crypto.randomBytes(16)), // serial
    algId,
    issuer,
    seq(derTime(now), derTime(later)),
    subject,
    spki,
    explicit(3, seq(...extensions)),
  );
  const signature = crypto.sign('sha256', tbs, {
    key: issuerKey, dsaEncoding: 'der',
  });
  const certPem = pemOf(seq(tbs, algId, bitString(signature)));
  const fingerprint = new crypto.X509Certificate(certPem).fingerprint256;
  return { certPem, fingerprint, subjectKeyId, expiresAt: later };
}

function generateSelfSignedCert(commonName) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  // subjectAltName: karobar.local + loopback. LAN IP SANs are useless
  // under DHCP and pinning is by fingerprint, not hostname — the SAN
  // exists so standard TLS stacks accept the cert shape.
  const { certPem, fingerprint } = buildCertificate({
    commonName: commonName || 'Karobar Shop Server',
    publicKey, issuerKey: privateKey,
  });
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  return { certPem, keyPem, fingerprint };
}

let cachedIdentity = null;

function writeFile0600(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, content, { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* Windows ACLs differ */ }
}

// Load the persisted identity, generating + persisting one on first
// use. Synchronous file IO: called at boot / server-mode toggle /
// pairing time, never per request.
function ensureServerIdentity() {
  if (cachedIdentity) return cachedIdentity;
  const paths = identityPaths();
  try {
    const meta = JSON.parse(fs.readFileSync(paths.meta, 'utf8'));
    const certPem = fs.readFileSync(paths.cert, 'utf8');
    const keyPem = fs.readFileSync(paths.key, 'utf8');
    const fingerprint = new crypto.X509Certificate(certPem).fingerprint256;
    if (meta && meta.server_uuid && fingerprint === meta.fingerprint) {
      cachedIdentity = { ...meta, certPem, keyPem, fingerprint };
      return cachedIdentity;
    }
    // Meta/cert mismatch (partial restore, tampering): fall through
    // and mint a fresh identity — counters will refuse it until a
    // human confirms, which is the safe failure.
  } catch { /* first run */ }
  const { certPem, keyPem, fingerprint } = generateSelfSignedCert('Karobar Shop Server');
  const meta = {
    server_uuid: crypto.randomUUID(),
    fingerprint,
    created_at: new Date().toISOString(),
    rotated_at: null,
    previous_fingerprint: null,
  };
  writeFile0600(paths.key, keyPem);
  writeFile0600(paths.cert, certPem);
  writeFile0600(paths.meta, JSON.stringify(meta, null, 2) + '\n');
  cachedIdentity = { ...meta, certPem, keyPem, fingerprint };
  return cachedIdentity;
}

// Legitimate rotation (admin action): new keypair + certificate, same
// server UUID, previous fingerprint remembered for the dashboard so
// the admin can read the old → new change to the counter operator.
// Counters pinned to the old fingerprint will refuse connections
// until the new fingerprint is confirmed on each counter or it
// re-pairs — by design, no silent trust.
function rotateServerIdentity() {
  const current = ensureServerIdentity();
  const { certPem, keyPem, fingerprint } = generateSelfSignedCert('Karobar Shop Server');
  const paths = identityPaths();
  const meta = {
    server_uuid: current.server_uuid,
    fingerprint,
    created_at: current.created_at,
    rotated_at: new Date().toISOString(),
    previous_fingerprint: current.fingerprint,
  };
  writeFile0600(paths.key, keyPem);
  writeFile0600(paths.cert, certPem);
  writeFile0600(paths.meta, JSON.stringify(meta, null, 2) + '\n');
  cachedIdentity = { ...meta, certPem, keyPem, fingerprint };
  return cachedIdentity;
}

// Public identity payload: what discovery advertises and pairing
// returns. Contains NO secret material — the fingerprint is meant to
// be compared by a human between the server screen and the counter.
function publicIdentity(shopName) {
  const id = ensureServerIdentity();
  return {
    server_uuid: id.server_uuid,
    shop_name: shopName || null,
    hostname: os.hostname(),
    fingerprint: id.fingerprint,
    previous_fingerprint: id.previous_fingerprint || null,
    rotated_at: id.rotated_at || null,
    tls_port: TLS_PORT,
    protocol_version: 1,
  };
}

// --- QR phone-capture certificates (local CA + leaf) ---
// iPhone Safari with HTTPS-Only / "Not Secure Connection Warning" on
// refuses plain http://<LAN-IP> QR codes outright (Malik's phone,
// 2026-12-23), so phone capture is served over HTTPS. There is no
// public CA for a private LAN IP, so this PC mints its own small CA
// (kept 0600 in the identity dir, never served) and a leaf covering
// every current LAN IP. The phone can either tap through Safari's
// "This Connection Is Not Private" warning (Show Details -> visit
// this website), or install the CA once (Settings -> Profile
// Downloaded -> Install, then General -> About -> Certificate Trust
// Settings -> enable) and never see the warning again. The CA is
// stable across DHCP address changes; only the leaf is reissued
// when the LAN IP set changes, so a trusted phone stays trusted.
const CAPTURE_CA_NAME = 'Karobar Capture CA';
const CAPTURE_LEAF_DAYS = 800; // Apple cap for user-CA leaves: 825
let cachedCaptureCerts = null; // {ipsKey, value}

function captureCertPaths() {
  const dir = identityDir();
  return {
    dir,
    caCert: path.join(dir, 'capture-ca-cert.pem'),
    caKey: path.join(dir, 'capture-ca-key.pem'),
    leafCert: path.join(dir, 'capture-tls-cert.pem'),
    leafKey: path.join(dir, 'capture-tls-key.pem'),
    meta: path.join(dir, 'capture-tls-meta.json'),
  };
}

function ensureCaptureCertificates(ipAddresses = []) {
  const ips = [...new Set(['127.0.0.1', ...ipAddresses].filter((ip) => ipBytes(ip)))].sort();
  const ipsKey = ips.join(',');
  if (cachedCaptureCerts && cachedCaptureCerts.ipsKey === ipsKey) {
    return cachedCaptureCerts.value;
  }
  const paths = captureCertPaths();
  // CA: load or mint once. A mismatched/corrupt pair is replaced;
  // phones then see the warning again until they re-trust — the safe
  // failure, never silent trust of a different CA.
  let ca = null;
  try {
    const caCertPem = fs.readFileSync(paths.caCert, 'utf8');
    const caKeyPem = fs.readFileSync(paths.caKey, 'utf8');
    const x509 = new crypto.X509Certificate(caCertPem);
    if (x509.ca && x509.verify(crypto.createPublicKey(caKeyPem))) {
      ca = {
        certPem: caCertPem, keyPem: caKeyPem,
        fingerprint: x509.fingerprint256,
        subjectKeyId: crypto.createHash('sha1')
          .update(crypto.createPublicKey(caKeyPem).export({ type: 'spki', format: 'der' }))
          .digest(),
      };
    }
  } catch { /* first run */ }
  if (!ca) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const built = buildCertificate({
      commonName: CAPTURE_CA_NAME, publicKey, issuerKey: privateKey,
      dnsNames: ['karobar.local'], ipAddresses: ['127.0.0.1'],
      validityDays: 3650, isCA: true, keyUsageBits: [5, 6],
    });
    ca = {
      certPem: built.certPem,
      keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      fingerprint: built.fingerprint,
      subjectKeyId: built.subjectKeyId,
    };
    writeFile0600(paths.caKey, ca.keyPem);
    writeFile0600(paths.caCert, ca.certPem);
  }
  // Leaf: reuse only if it covers exactly these IPs, chains to this
  // CA, and has >30 days left; otherwise reissue (CA unchanged).
  let leaf = null;
  try {
    const meta = JSON.parse(fs.readFileSync(paths.meta, 'utf8'));
    const leafCertPem = fs.readFileSync(paths.leafCert, 'utf8');
    const leafKeyPem = fs.readFileSync(paths.leafKey, 'utf8');
    const x509 = new crypto.X509Certificate(leafCertPem);
    const sanIps = String(x509.subjectAltName || '')
      .split(',').map((s) => s.trim()).filter((s) => s.startsWith('IP Address:'))
      .map((s) => s.slice('IP Address:'.length)).sort();
    if (meta.ca_fingerprint === ca.fingerprint
      && sanIps.join(',') === ipsKey
      && x509.checkIssued(new crypto.X509Certificate(ca.certPem))
      && x509.verify(crypto.createPublicKey(ca.keyPem))
      && new Date(x509.validTo).getTime() > Date.now() + 30 * 24 * 3600 * 1000) {
      leaf = {
        certPem: leafCertPem, keyPem: leafKeyPem,
        fingerprint: x509.fingerprint256, expiresAt: new Date(x509.validTo),
      };
    }
  } catch { /* reissue below */ }
  if (!leaf) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const host = os.hostname().toLowerCase().replace(/[^a-z0-9-]/g, '');
    const built = buildCertificate({
      commonName: 'karobar.local',
      issuerName: CAPTURE_CA_NAME,
      issuerKey: crypto.createPrivateKey(ca.keyPem),
      publicKey,
      dnsNames: ['karobar.local', 'localhost', ...(host ? [`${host}.local`] : [])],
      ipAddresses: ips,
      validityDays: CAPTURE_LEAF_DAYS,
      serverAuth: true, keyUsageBits: [0],
      authorityKeyId: ca.subjectKeyId,
    });
    leaf = {
      certPem: built.certPem,
      keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      fingerprint: built.fingerprint, expiresAt: built.expiresAt,
    };
    writeFile0600(paths.leafKey, leaf.keyPem);
    writeFile0600(paths.leafCert, leaf.certPem);
    writeFile0600(paths.meta, JSON.stringify({
      ca_fingerprint: ca.fingerprint,
      leaf_fingerprint: leaf.fingerprint,
      ips, leaf_expires_at: leaf.expiresAt.toISOString(),
    }, null, 2) + '\n');
  }
  const value = {
    keyPem: leaf.keyPem,
    certPem: leaf.certPem + ca.certPem, // chain: leaf + CA
    leafCertPem: leaf.certPem,
    caCertPem: ca.certPem,
    caName: CAPTURE_CA_NAME,
    caFingerprint: ca.fingerprint,
    leafFingerprint: leaf.fingerprint,
    expiresAt: leaf.expiresAt,
    ips,
  };
  cachedCaptureCerts = { ipsKey, value };
  return value;
}

function _resetCaptureCertCache() { cachedCaptureCerts = null; }

// --- TLS listener lifecycle ---
let tlsServer = null;
let tlsState = { listening: false, port: TLS_PORT, error: null, started_at: null };

function tlsStatus() {
  return { ...tlsState, fingerprint: ensureServerIdentity().fingerprint };
}

function startTlsListener(app) {
  if (tlsServer) return Promise.resolve(tlsStatus());
  const id = ensureServerIdentity();
  return new Promise((resolve) => {
    const srv = https.createServer({ key: id.keyPem, cert: id.certPem }, app);
    srv.unref(); // HTTP listener owns process lifetime
    srv.once('error', (e) => {
      tlsState = { listening: false, port: TLS_PORT, error: e.message, started_at: null };
      console.error(`[server-identity] TLS listener failed on ${TLS_PORT}: ${e.message}`);
      resolve(tlsStatus());
    });
    srv.listen(TLS_PORT, '0.0.0.0', () => {
      tlsServer = srv;
      tlsState = {
        listening: true,
        port: srv.address().port,
        error: null,
        started_at: new Date().toISOString(),
      };
      console.log(`[server-identity] TLS listener on https://0.0.0.0:${tlsState.port} `
        + `(fingerprint ${id.fingerprint})`);
      resolve(tlsStatus());
    });
  });
}

function stopTlsListener() {
  if (!tlsServer) {
    tlsState = { listening: false, port: TLS_PORT, error: null, started_at: null };
    return Promise.resolve(tlsStatus());
  }
  const srv = tlsServer;
  tlsServer = null;
  return new Promise((resolve) => {
    try { srv.closeAllConnections?.(); } catch { /* ignore */ }
    srv.close(() => {
      tlsState = { listening: false, port: TLS_PORT, error: null, started_at: null };
      resolve(tlsStatus());
    });
    setTimeout(() => {
      tlsState = { listening: false, port: TLS_PORT, error: null, started_at: null };
      resolve(tlsStatus());
    }, 2000).unref();
  });
}

// After rotation the listener must serve the new certificate.
async function restartTlsListener(app) {
  const wasListening = Boolean(tlsServer);
  await stopTlsListener();
  if (wasListening) await startTlsListener(app);
  return tlsStatus();
}

// Test hook.
function _resetIdentityCache() { cachedIdentity = null; }

module.exports = {
  TLS_PORT,
  identityDir,
  generateSelfSignedCert,
  ensureServerIdentity,
  rotateServerIdentity,
  publicIdentity,
  tlsStatus,
  startTlsListener,
  stopTlsListener,
  restartTlsListener,
  ensureCaptureCertificates,
  _resetIdentityCache,
  _resetCaptureCertCache,
};
