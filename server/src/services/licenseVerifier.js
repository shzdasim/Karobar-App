'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { getMachineId, normalizeMachineId } = require('./machineId');

// ---- .NET master public key (LicenseService.MASTER_PUBLIC_KEY) ----
const MASTER_PUBLIC_KEY_B64U = 'Fo2gpFWlgBCUcUZ2hUfwCizcT8EwxsrTuFL10gNpC0w';
const MASTER_PUBLIC_KEY_SHA256 = 'b4a91e9a0cc6aa627bd035e7a5407e9c9caffec2c9218cf8cdeb2f9bac0b5b27';
const KEY_PREFIX = 'KRBL.';
const CLOCK_SKEW_TOLERANCE_S = 900;

function spkiFromRawEd25519(raw) {
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]);
  return crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
}

function getPublicKeys() {
  const keys = [];

  // 1) Built-in .NET master public key
  const rawMaster = Buffer.from(MASTER_PUBLIC_KEY_B64U, 'base64url');
  const shaHex = crypto.createHash('sha256').update(rawMaster).digest('hex');
  if (rawMaster.length !== 32 || shaHex !== MASTER_PUBLIC_KEY_SHA256) {
    throw new Error('Master license public key integrity check failed.');
  }
  keys.push({ name: 'master', key: spkiFromRawEd25519(rawMaster) });

  // 2) Optional project-local generated public key (from scripts/generate-license.mjs init)
  const localPubPath = path.join(__dirname, '..', 'license-public.json');
  if (fs.existsSync(localPubPath)) {
    try {
      const data = JSON.parse(fs.readFileSync(localPubPath, 'utf8'));
      if (data && data.publicKeyPem) {
        keys.push({ name: 'local-pem', key: crypto.createPublicKey(data.publicKeyPem) });
      } else if (data && data.publicKeyB64u) {
        const rawLocal = Buffer.from(data.publicKeyB64u, 'base64url');
        if (rawLocal.length === 32) {
          keys.push({ name: 'local-b64u', key: spkiFromRawEd25519(rawLocal) });
        }
      }
    } catch (_) {
      // Ignore malformed local public key file
    }
  }

  // 3) Optional env override
  if (process.env.LICENSE_PUBLIC_KEY_B64U) {
    try {
      const rawEnv = Buffer.from(process.env.LICENSE_PUBLIC_KEY_B64U.trim(), 'base64url');
      if (rawEnv.length === 32) {
        keys.push({ name: 'env-b64u', key: spkiFromRawEd25519(rawEnv) });
      }
    } catch (_) {}
  }

  return keys;
}

const MODULES = {
  basic_operations: { key: 'basic_operations', label: 'Basic Store Operations', description: 'Products, Batches, Sales, Purchases, Returns, Inventory, Ledgers, Accounts, Cash Drawer, Expenses & Standard Reports', required_tier: 'basic' },
  barcode: { key: 'barcode', label: 'Barcode POS & Barcode Studio', description: 'Fast Fullscreen Barcode Scanner POS & Custom Barcode Label Designer / Printer', required_tier: 'gold' },
  fbr: { key: 'fbr', label: 'FBR Digital Invoicing & POS Tax', description: 'FBR digital invoicing with bring-your-own key, invoice sync queue and tax reports (your FBR number appears once FBR accepts the invoice; official FBR/PRAL registration is done by the shop with FBR)', required_tier: 'gold' },
  server_terminals: { key: 'server_terminals', label: 'Server & Multi-PC Terminals', description: 'Multi-Counter LAN SyncPulse, Attached Terminals Dashboard & 1-Click Server DB Import/Export', required_tier: 'platinum' },
  accounting_gl: { key: 'accounting_gl', label: 'Double-Entry Accounting & GL', description: 'Chart of Accounts, Journal Vouchers & Financial Statements', required_tier: 'platinum' },
  hr_payroll: { key: 'hr_payroll', label: 'HR, Attendance & Payroll', description: 'Employees, Attendance Tracking, Staff Advances, Sales Commissions & Monthly Payroll Runs', required_tier: 'platinum' },
  cube_ai: { key: 'cube_ai', label: 'Cube AI Assistant & SQLite Migration', description: 'Hybrid AI Co-Pilot, Automated Task Runner & Intelligent SQLite Database Import', required_tier: 'platinum' },
  // Distribution Module 1: paid ADD-ON only — deliberately in no tier's
  // module list; a licence carries it only as an extra payload module.
  distribution: { key: 'distribution', label: 'Distribution (Wholesale Supply)', description: 'Towns & Areas, Salesmen & Routes, Companies (Principals), customer licence/NTN identity and distribution invoicing', required_tier: 'add-on' },
};

const TIERS = {
  basic: { key: 'basic', label: 'Basic', edition: 'Basic', rank: 1, default_seats: 1, tagline: 'All basic store, inventory, billing, ledger & reporting operations (1 PC)', modules: ['basic_operations'] },
  gold: { key: 'gold', label: 'Gold', edition: 'Gold', rank: 2, default_seats: 1, tagline: 'Everything in Basic + FBR Digital Invoicing & Barcode POS / Barcode Studio', modules: ['basic_operations', 'barcode', 'fbr'] },
  platinum: { key: 'platinum', label: 'Platinum', edition: 'Platinum', rank: 3, default_seats: 0, tagline: 'Everything in Gold + Server & Multi-PC Terminals, GL Accounting, HR/Payroll & Cube AI', modules: ['basic_operations', 'barcode', 'fbr', 'server_terminals', 'accounting_gl', 'hr_payroll', 'cube_ai'] },
};

function normalizeKey(input, withPrefix = false) {
  let clean = String(input || '').replace(/\s+/g, '');
  if (clean.toLowerCase().startsWith(KEY_PREFIX.toLowerCase())) clean = clean.slice(KEY_PREFIX.length);
  else if (clean.toLowerCase().startsWith('krb-lic-')) clean = clean.slice(8);
  return withPrefix ? KEY_PREFIX + clean : clean;
}

function maskKey(key) {
  if (!key) return null;
  const k = String(key);
  if (k.length <= 8) return `${k.slice(0, 2)}•••${k.slice(-2)}`;
  return `${k.slice(0, 5)}•••${k.slice(-4)}`;
}

function b64uDecode(txt) {
  try { return Buffer.from(String(txt).replace(/-/g, '+').replace(/_/g, '/'), 'base64'); }
  catch (_) { return Buffer.alloc(0); }
}

function isSignedKeyFormat(licenseKey) {
  const normalized = normalizeKey(licenseKey, false);
  return normalized.includes('.') && normalized.split('.').length === 2;
}

function resolveTier(payload) {
  const raw = String(payload?.tier ?? payload?.license_type ?? payload?.Edition ?? payload?.edition ?? payload?.plan ?? '').trim().toLowerCase();
  if (['basic', 'basic_pos', 'basic pos', 'starter', 'standard', 'silver'].includes(raw) || raw.includes('basic')) return 'basic';
  if (['gold', 'gold_edition', 'gold edition', 'fbr', 'fbr_edition'].includes(raw) || raw.includes('gold')) return 'gold';
  return 'platinum';
}

function resolveModules(payload) {
  if (!payload) return [];
  const tier = resolveTier(payload);
  const base = [...(TIERS[tier]?.modules || TIERS.platinum.modules)];
  const extra = Array.isArray(payload.modules) ? payload.modules : [];
  for (const m of extra) {
    const mk = String(m || '').trim().toLowerCase();
    if (MODULES[mk] && !base.includes(mk)) base.push(mk);
  }
  return base;
}

function payloadExpiryISO(payload) {
  if (payload?.exp && Number(payload.exp) > 0) return new Date(Number(payload.exp) * 1000).toISOString();
  return null;
}

function verifySignedKey(licenseKey, currentMachineId = getMachineId()) {
  const normalized = normalizeKey(licenseKey, false);
  if (!normalized || !normalized.includes('.')) return { ok: false, payload: null, reason: 'Malformed license' };
  const parts = normalized.split('.');
  if (parts.length !== 2) return { ok: false, payload: null, reason: 'Malformed license' };
  const sig = b64uDecode(parts[0]);
  const payloadBytes = b64uDecode(parts[1]);
  if (sig.length !== 64 || payloadBytes.length === 0) return { ok: false, payload: null, reason: 'Malformed license' };

  let payload;
  try {
    payload = JSON.parse(payloadBytes.toString('utf8'));
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return { ok: false, payload: null, reason: 'Invalid JSON payload' };
    }
  } catch (_) {
    return { ok: false, payload: null, reason: 'Invalid JSON payload' };
  }

  const publicKeys = getPublicKeys();
  let signatureOk = false;
  for (const pk of publicKeys) {
    try {
      if (crypto.verify(null, payloadBytes, pk.key, sig)) {
        signatureOk = true;
        break;
      }
    } catch (_) {}
  }
  if (!signatureOk) return { ok: false, payload, reason: 'Bad signature' };

  if (payload.iss && !['Karobar', 'KarobarApp', 'YourCompany'].includes(payload.iss)) {
    return { ok: false, payload, reason: 'Invalid license issuer' };
  }
  if (payload.sub && !['KarobarApp', 'karobar-pos', 'YourApp'].includes(payload.sub)) {
    return { ok: false, payload, reason: 'Invalid license product' };
  }
  const now = Math.floor(Date.now() / 1000);
  if (payload.nbf && (now + CLOCK_SKEW_TOLERANCE_S) < Number(payload.nbf)) {
    return { ok: false, payload, reason: 'Not yet valid' };
  }
  if (payload.exp && Number(payload.exp) > 0 && now > Number(payload.exp)) {
    return { ok: false, payload, reason: 'Expired' };
  }

  // Machine-ID binding check (when machine_id / machine is specified and not wildcard/open)
  const boundMachine = String(payload.machine_id || payload.machine || '').trim();
  const isBound = boundMachine !== '' && boundMachine !== '*' && boundMachine.toLowerCase() !== 'open';
  if (isBound) {
    if (normalizeMachineId(boundMachine) !== normalizeMachineId(currentMachineId)) {
      return {
        ok: false,
        payload,
        reason: `License is bound to machine ${boundMachine} (this machine is ${currentMachineId})`,
      };
    }
  }

  const { _seal, ...clean } = payload;
  return {
    ok: true,
    payload: clean,
    binding_type: isBound ? 'machine_bound' : 'open',
    reason: null,
  };
}

// ---- Terminal seat entitlement (multi-terminal Phase 1A) ----
//
// Seat policy (Malik-approved decisions 2026-12-12, ChatGPT Phase 0
// review conditions folded in):
//   * Multi-terminal is Platinum-only (server_terminals module).
//   * New Platinum licences declare `seats` in the signed payload: the
//     TOTAL number of terminals allowed, server included. Platinum
//     includes 3 (server + 2 counters); extra seats are sold as a new
//     signed payload with a higher `seats` number.
//   * LEGACY GRANDFATHERING: Platinum licences issued before seat
//     enforcement carry `seats` unset or 0, which has always read as
//     UNLIMITED (TIERS.platinum.default_seats = 0). Those licences keep
//     unlimited terminals. Enforcement applies ONLY when the payload
//     declares a finite positive seat count. Never silently reinterpret
//     an existing customer's entitlement — moving a legacy shop to a
//     finite count is a deliberate commercial migration (new signed
//     payload), not a code change.
//   * Seat counting (registry side): pending 0, authorized 1, blocked 1
//     (until revoked), revoked 0, server row 1. Enforcement happens at
//     authorize/pair time only — never per-request, never mid-sale.
//   * Verification is fully local (signed payload, no internet). The
//     seat count itself never depends on the wall clock. Licence
//     expiry/nbf behaviour is unchanged from verifySignedKey/statusOf:
//     an expired licence cannot enable server mode or authorize NEW
//     terminals, but already-authorized terminals are not locked out
//     mid-shift by expiry alone. Clock rollback can only extend the
//     existing expiry check exactly as it already could — Phase 1A
//     does not weaken or strengthen that.
function resolveSeatEntitlement(payload, valid) {
  if (!valid || !payload) {
    return {
      allowed: false, unlimited: false, seats: 0, source: 'none',
      reason: 'No valid license installed. Multi-terminal requires a Platinum license.',
    };
  }
  const tier = resolveTier(payload);
  const modules = resolveModules(payload);
  if (!modules.includes('server_terminals')) {
    return {
      allowed: false, unlimited: false, seats: 0, source: 'none', tier,
      reason: 'Multi-terminal (server mode) requires the Platinum license (Server & Multi-PC Terminals).',
    };
  }
  if (Number.isInteger(payload.seats) && payload.seats > 0) {
    return {
      allowed: true, unlimited: false, seats: payload.seats, source: 'license-payload', tier,
      reason: null,
    };
  }
  // seats unset / 0 / non-integer on a Platinum licence = legacy
  // unlimited entitlement, grandfathered (see policy above).
  return {
    allowed: true, unlimited: true, seats: null, source: 'legacy-grandfathered', tier,
    reason: null,
  };
}

// Stored-license-row status, mirroring routes/license.js statusOf():
// a row is valid only as a verified signed key (or stored status
// 'valid') that has not expired. Kept pure here so the terminal
// registry service and tests share one definition.
function licenseRecordStatus(rec, nowMs = Date.now()) {
  if (!rec) return 'none';
  if (rec.status && ['valid', 'pending', 'invalid', 'expired'].includes(rec.status)) {
    if (rec.status === 'valid' && rec.expires_at && new Date(rec.expires_at).getTime() < nowMs) return 'expired';
    // SQLite installs may carry the column default 'pending' on a
    // verified signed key (status column not written by older
    // store paths): a valid signed KRBL key is valid, not pending.
    if (rec.status === 'pending' && Number(rec.valid) === 1
        && String(rec.license_key || '').startsWith('KRBL.')
        && isSignedKeyFormat(rec.license_key)) {
      if (rec.expires_at && new Date(rec.expires_at).getTime() < nowMs) return 'expired';
      return 'valid';
    }
    return rec.status;
  }
  if (Number(rec.valid) === 1 && String(rec.license_key || '').startsWith('KRBL.') && isSignedKeyFormat(rec.license_key)) {
    if (rec.expires_at && new Date(rec.expires_at).getTime() < nowMs) return 'expired';
    return 'valid';
  }
  if (Number(rec.valid) === 1) return 'pending';
  return 'invalid';
}

function seatEntitlementForRecord(rec, nowMs = Date.now()) {
  const status = licenseRecordStatus(rec, nowMs);
  let payload = null;
  try { payload = rec?.payload ? JSON.parse(rec.payload) : null; } catch (_) { payload = null; }
  if (payload && payload._seal) { const { _seal, ...rest } = payload; payload = rest; }
  // Payload exp is authoritative even if the stored expires_at drifted.
  let valid = status === 'valid';
  if (valid && payload?.exp && Number(payload.exp) > 0 && nowMs > Number(payload.exp) * 1000) valid = false;
  return { status: valid ? 'valid' : status, valid, payload, ...resolveSeatEntitlement(payload, valid) };
}

module.exports = {
  MODULES,
  TIERS,
  normalizeKey,
  maskKey,
  isSignedKeyFormat,
  resolveTier,
  resolveModules,
  payloadExpiryISO,
  verifySignedKey,
  getPublicKeys,
  resolveSeatEntitlement,
  licenseRecordStatus,
  seatEntitlementForRecord,
};
