'use strict';

const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const { DatabaseSync } = require('node:sqlite');
const {
  normalizeKey,
  isSignedKeyFormat,
  verifySignedKey,
  resolveTier,
  resolveModules,
  payloadExpiryISO,
  TIERS,
} = require('./licenseVerifier');
const { getMachineId } = require('./machineId');

/**
 * Store a verified license directly into the SQLite database at sqlitePath.
 */
function saveLicenseToSqlite(sqlitePath, rawKey) {
  const canonicalKey = normalizeKey(rawKey, true);
  if (!isSignedKeyFormat(rawKey)) {
    return { ok: false, reason: 'Invalid license format. Expected a signed KRBL. key.' };
  }
  const machineId = getMachineId();
  const verification = verifySignedKey(rawKey, machineId);
  if (!verification.ok) {
    return { ok: false, reason: verification.reason || 'License verification failed.' };
  }

  const payload = verification.payload;
  const tier = resolveTier(payload);
  const modules = resolveModules(payload);
  const expiresAt = payloadExpiryISO(payload);
  const nowIso = new Date().toISOString();

  const db = new DatabaseSync(sqlitePath);
  try {
    db.exec('DELETE FROM licenses');
    const cols = db.prepare("PRAGMA table_info('licenses')").all().map((r) => r.name);
    const row = {
      license_key: canonicalKey,
      payload: JSON.stringify(payload),
      valid: 1,
      reason: null,
      machine_hash: payload.machine_id && payload.machine_id !== '*' ? String(payload.machine_id) : null,
      activated_at: nowIso,
      expires_at: expiresAt,
      last_verified_at: nowIso,
    };
    if (cols.includes('status')) row.status = 'valid';
    if (cols.includes('verified_via')) row.verified_via = 'offline-signature';

    const keys = Object.keys(row);
    const stmt = db.prepare(
      `INSERT INTO licenses (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`
    );
    stmt.run(...keys.map((k) => row[k]));
  } finally {
    db.close();
  }

  return {
    ok: true,
    tier,
    tier_label: TIERS[tier]?.label || tier,
    modules,
    binding_type: verification.binding_type,
    expires_at: expiresAt,
    customer: payload.customer || null,
    machine_id: machineId,
  };
}

/**
 * Create or replace the primary Admin user in the SQLite database at sqlitePath.
 */
async function createAdminUserInSqlite(sqlitePath, { name, email, password }) {
  const cleanName = String(name || '').trim();
  const cleanEmail = String(email || '').trim().toLowerCase();
  const plainPass = String(password || '');

  if (!cleanName) throw new Error('Admin name is required.');
  if (!cleanEmail || !cleanEmail.includes('@')) throw new Error('A valid admin email is required.');
  if (plainPass.length < 6) throw new Error('Password must be at least 6 characters.');

  const hash = await bcrypt.hash(plainPass, 12);
  const nowIso = new Date().toISOString();

  const db = new DatabaseSync(sqlitePath);
  try {
    db.exec('BEGIN');
    try {
      // Find Admin role
      let roleRow = db.prepare("SELECT id FROM roles WHERE name = 'Admin' LIMIT 1").get();
      if (!roleRow) {
        const res = db.prepare("INSERT INTO roles (name, guard_name, created_at, updated_at) VALUES ('Admin', 'sanctum', ?, ?)").run(nowIso, nowIso);
        roleRow = { id: Number(res.lastInsertRowid) };
      }

      // Remove default seeded placeholder admin@example.com if user chose a different email
      if (cleanEmail !== 'admin@example.com') {
        const defaultAdmin = db.prepare("SELECT id FROM users WHERE email = 'admin@example.com' LIMIT 1").get();
        if (defaultAdmin) {
          db.prepare("DELETE FROM model_has_roles WHERE model_id = ?").run(defaultAdmin.id);
          db.prepare("DELETE FROM users WHERE id = ?").run(defaultAdmin.id);
        }
      }

      const existing = db.prepare('SELECT id FROM users WHERE email = ? LIMIT 1').get(cleanEmail);
      let userId;
      if (existing) {
        userId = existing.id;
        db.prepare('UPDATE users SET name = ?, password = ?, status = ?, updated_at = ? WHERE id = ?')
          .run(cleanName, hash, 'active', nowIso, userId);
      } else {
        const res = db.prepare(
          'INSERT INTO users (name, email, password, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
        ).run(cleanName, cleanEmail, hash, 'active', nowIso, nowIso);
        userId = Number(res.lastInsertRowid);
      }

      db.prepare(
        "INSERT OR IGNORE INTO model_has_roles (role_id, model_type, model_id) VALUES (?, 'App\\Models\\User', ?)"
      ).run(roleRow.id, userId);

      db.exec('COMMIT');
      return { id: userId, name: cleanName, email: cleanEmail };
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  } finally {
    db.close();
  }
}

module.exports = {
  saveLicenseToSqlite,
  createAdminUserInSqlite,
};
