'use strict';
// Terminal identity store (Phase 1C). Credential + pairing secret are
// encrypted with Electron safeStorage (OS keychain/DPAPI) — never
// plaintext, never localStorage. If safeStorage is unavailable the
// terminal refuses to store a credential rather than downgrade.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function createTerminalStore({ filePath, safeStorage }) {
  if (!filePath) throw new Error('terminalStore: filePath required');
  function read() {
    try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return null; }
  }
  function write(data) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, filePath);
    try { fs.chmodSync(filePath, 0o600); } catch {}
  }
  function encrypt(plain) {
    if (!safeStorage || !safeStorage.isEncryptionAvailable()) {
      throw new Error('Secure storage is not available on this PC, so this counter cannot store its credential safely.');
    }
    return safeStorage.encryptString(String(plain)).toString('base64');
  }
  function decrypt(b64) {
    if (!b64) return null;
    if (!safeStorage || !safeStorage.isEncryptionAvailable()) return null;
    try { return safeStorage.decryptString(Buffer.from(b64, 'base64')); } catch { return null; }
  }
  return {
    read,
    deviceUuid() {
      const cur = read();
      if (cur && cur.deviceUuid) return cur.deviceUuid;
      const deviceUuid = crypto.randomUUID();
      write({ ...(cur || {}), deviceUuid });
      return deviceUuid;
    },
    savePairing({ server, requestId, pairingSecret }) {
      const cur = read() || {};
      write({
        ...cur,
        mode: 'terminal',
        state: 'pairing',
        serverUuid: server.serverUuid,
        shopName: server.shopName,
        fingerprint: server.fingerprint,
        host: server.host,
        port: server.port,
        requestId,
        pairingSecretEnc: encrypt(pairingSecret),
        credentialEnc: null,
      });
    },
    saveCredential(credential) {
      const cur = read();
      if (!cur) throw new Error('No pairing in progress.');
      write({ ...cur, state: 'paired', credentialEnc: encrypt(credential), pairingSecretEnc: null, requestId: null });
    },
    credential() { const cur = read(); return cur ? decrypt(cur.credentialEnc) : null; },
    pairingSecret() { const cur = read(); return cur ? decrypt(cur.pairingSecretEnc) : null; },
    updateServer({ host, port, fingerprint, shopName }) {
      const cur = read(); if (!cur) return;
      write({ ...cur, ...(host ? { host } : {}), ...(port ? { port } : {}),
        ...(fingerprint ? { fingerprint } : {}), ...(shopName ? { shopName } : {}) });
    },
    // Admin-confirmed fingerprint change (rotation / restored server):
    // only ever called from the explicit recovery screen.
    confirmNewFingerprint(fingerprint) {
      const cur = read(); if (!cur) return;
      write({ ...cur, previousFingerprint: cur.fingerprint, fingerprint });
    },
    clear() { try { fs.unlinkSync(filePath); } catch {} },
    isPaired() { const cur = read(); return !!(cur && cur.state === 'paired' && decrypt(cur.credentialEnc)); },
  };
}
module.exports = { createTerminalStore };
