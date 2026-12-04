// Operator PINs — mirrors the .NET Windows app (OperatorPinController +
// OperatorPinService) for the Node.js web app.
//
// A 4-digit staff PIN gates sensitive actions (discounts, credit, void,
// cash drawer, invoice saves) so every transaction is tracked to the exact
// employee on a shared counter, without logging out.
//
// Differences from .NET (deliberate, per the Node port spec):
// - .NET stores one PIN per person in users.pin_code / employees.pin_code
//   (PBKDF2 hash). The Node port stores PINs in a dedicated `operator_pins`
//   table so a PIN can be scoped per module, and hashes with bcryptjs
//   (the same library the Node auth layer already uses for passwords).
// - A row with module = 'all' is valid for every module, which reproduces
//   the .NET behaviour of one PIN per person covering all document types.
// - Linked User + Employee pairs share the same PIN (assigning to one syncs
//   the other), exactly like .NET SyncLinkedPinForUserAsync /
//   SyncLinkedPinForEmployeeAsync.
// - Verify rate limiting mirrors .NET: 5 failed attempts in 2 minutes locks
//   the caller out for 60 seconds (429 with retry_after_seconds).
//
// Endpoints (mounted at /api/operator-pins):
//   GET  /directory  — users + employees with PIN status per module
//   GET  /generate   — a fresh, unused, non-trivial 4-digit PIN
//   PUT  /assign     — set (or clear, with pin_code: null) a PIN for a user/employee + module
//   POST /verify     — verify a PIN for a module/action; returns the operator
const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { pool } = require('../db');
const { serialize } = require('../helpers');
const { authMiddleware, requirePerm, isAdmin } = require('../auth');

const router = express.Router();
router.use(authMiddleware);

// Modules a PIN can be scoped to. 'all' is a wildcard row valid everywhere.
const MODULES = [
  'sale_invoice',
  'purchase_invoice',
  'sale_return',
  'purchase_return',
  'discount',
  'credit',
  'void',
  'drawer',
  // Order Booker sign-in PIN (booker module) — set by the admin on the
  // Bookers page, verified by POST /api/booker/auth/pin.
  'booker',
];
const ALL_MODULE = 'all';
const VALID_MODULES = new Set([...MODULES, ALL_MODULE]);

// PINs that are too easy to guess — never generated, and (SQ6-BUG-06)
// never assigned either: assign used to check format + uniqueness only,
// so `1111` could be typed in and verified even though generate()
// deliberately excludes it. Both paths now enforce the same set.
const TRIVIAL_PINS = new Set([
  '0000', '1111', '2222', '3333', '4444',
  '5555', '6666', '7777', '8888', '9999',
  '1234', '4321', '0123',
]);

const PIN_RE = /^\d{4}$/;
const BCRYPT_ROUNDS = 10;

// Verify rate limiting — mirrors OperatorPinService (5 failures / 2 min
// -> 60s lockout), keyed per caller IP + module.
const MAX_FAILED_ATTEMPTS = 5;
const FAILURE_WINDOW_MS = 2 * 60 * 1000;
const LOCKOUT_MS = 60 * 1000;
const attemptBuckets = new Map(); // key -> { failures: [ts], lockedUntil: ts|null }

function bucketKey(req, module) {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  return `${ip}|${module}`;
}

function checkLockout(req, module) {
  const key = bucketKey(req, module);
  const bucket = attemptBuckets.get(key);
  if (!bucket || !bucket.lockedUntil) return 0;
  const remaining = Math.ceil((bucket.lockedUntil - Date.now()) / 1000);
  if (remaining <= 0) {
    bucket.lockedUntil = null;
    bucket.failures = [];
    return 0;
  }
  return Math.max(1, remaining);
}

function recordFailure(req, module) {
  const key = bucketKey(req, module);
  const now = Date.now();
  let bucket = attemptBuckets.get(key);
  if (!bucket) {
    bucket = { failures: [], lockedUntil: null };
    attemptBuckets.set(key, bucket);
  }
  if (bucket.lockedUntil && bucket.lockedUntil > now) return Math.ceil((bucket.lockedUntil - now) / 1000);
  if (bucket.lockedUntil && bucket.lockedUntil <= now) {
    bucket.lockedUntil = null;
    bucket.failures = [];
  }
  const cutoff = now - FAILURE_WINDOW_MS;
  bucket.failures = bucket.failures.filter((t) => t > cutoff);
  bucket.failures.push(now);
  if (bucket.failures.length >= MAX_FAILED_ATTEMPTS) {
    bucket.lockedUntil = now + LOCKOUT_MS;
    bucket.failures = [];
    return LOCKOUT_MS / 1000;
  }
  return 0;
}

function clearFailures(req, module) {
  attemptBuckets.delete(bucketKey(req, module));
}

function pinChallenge(res, message, module, status = 422) {
  return res.status(status).json({
    message,
    requires_operator_pin: true,
    module,
    errors: { operator_pin: [message] },
  });
}

function normalizeModule(raw) {
  const m = String(raw || '').trim().toLowerCase();
  return VALID_MODULES.has(m) ? m : null;
}

// All stored PIN hashes (small table — staff count), with owner identity for
// uniqueness checks and verification. bcrypt hashes cannot be compared by
// value, so candidates are checked with bcrypt.compare like .NET does with
// its PBKDF2 VerifyPin.
async function loadAllPins() {
  const [rows] = await pool.query(
    'SELECT id, owner_type, owner_id, module, pin_hash FROM operator_pins'
  );
  return rows;
}

// Find the owner a PIN is already assigned to (if any), excluding the given
// owner (+ its linked counterpart) so re-saving the same PIN is allowed.
async function findPinOwner(pin, excludeKeys = []) {
  const rows = await loadAllPins();
  for (const row of rows) {
    const key = `${row.owner_type}:${row.owner_id}`;
    if (excludeKeys.includes(key)) continue;
    // eslint-disable-next-line no-await-in-loop
    if (await bcrypt.compare(pin, row.pin_hash)) {
      return { owner_type: row.owner_type, owner_id: row.owner_id, module: row.module };
    }
  }
  return null;
}

async function linkedOwner(ownerType, ownerId) {
  if (ownerType === 'user') {
    const [rows] = await pool.query(
      'SELECT id FROM employees WHERE user_id = ? LIMIT 1',
      [ownerId]
    );
    return rows.length ? { owner_type: 'employee', owner_id: rows[0].id } : null;
  }
  const [rows] = await pool.query(
    'SELECT user_id FROM employees WHERE id = ? LIMIT 1',
    [ownerId]
  );
  return rows.length && rows[0].user_id
    ? { owner_type: 'user', owner_id: rows[0].user_id }
    : null;
}

async function upsertPin(ownerType, ownerId, module, pinHash) {
  await pool.query(
    `INSERT INTO operator_pins (owner_type, owner_id, module, pin_hash)
     VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE pin_hash = VALUES(pin_hash), updated_at = NOW()`,
    [ownerType, ownerId, module, pinHash]
  );
}

async function deletePin(ownerType, ownerId, module) {
  await pool.query(
    'DELETE FROM operator_pins WHERE owner_type = ? AND owner_id = ? AND module = ?',
    [ownerType, ownerId, module]
  );
}

// Set/clear a PIN for an owner and keep the linked User/Employee in sync
// (mirrors .NET SyncLinkedPinForUserAsync / SyncLinkedPinForEmployeeAsync).
async function setPinForOwner(ownerType, ownerId, module, pinHash) {
  if (pinHash) await upsertPin(ownerType, ownerId, module, pinHash);
  else await deletePin(ownerType, ownerId, module);
  const linked = await linkedOwner(ownerType, ownerId);
  if (linked) {
    if (pinHash) await upsertPin(linked.owner_type, linked.owner_id, module, pinHash);
    else await deletePin(linked.owner_type, linked.owner_id, module);
  }
}

async function userRoleNames(userId) {
  const [rows] = await pool.query(
    `SELECT r.name FROM roles r
     JOIN model_has_roles mhr ON mhr.role_id = r.id
     WHERE mhr.model_type = 'App\\Models\\User' AND mhr.model_id = ?`,
    [userId]
  );
  return rows.map((r) => r.name);
}

async function userHasAdminRole(userId) {
  const roles = await userRoleNames(userId);
  return roles.some((r) => ['Admin', 'admin', 'super-admin'].includes(r));
}

// GET /api/operator-pins/directory
// Mirrors .NET Directory(): users + employees with PIN status. `modules` lists
// the modules a PIN is set for; `has_pin` is true when any PIN exists.
router.get(
  '/directory',
  requirePerm('operator-pin.view', 'setting.view', 'user.view', 'hr.view'),
  async (req, res, next) => {
    try {
      const [pinRows] = await pool.query(
        'SELECT owner_type, owner_id, module FROM operator_pins'
      );
      const modulesByOwner = new Map();
      for (const r of pinRows) {
        const key = `${r.owner_type}:${r.owner_id}`;
        if (!modulesByOwner.has(key)) modulesByOwner.set(key, []);
        modulesByOwner.get(key).push(r.module);
      }
      const modulesFor = (type, id) => modulesByOwner.get(`${type}:${id}`) || [];

      const [userRows] = await pool.query(
        'SELECT id, name, email, status FROM users ORDER BY name ASC'
      );
      const users = [];
      for (const u of userRows) {
        const modules = modulesFor('user', u.id);
        users.push({
          id: u.id,
          name: u.name,
          email: u.email,
          status: u.status || 'active',
          roles: await userRoleNames(u.id),
          has_pin: modules.length > 0,
          modules,
        });
      }

      const employees = [];
      const [hasEmployees] = await pool.query(
        "SELECT COUNT(*) AS c FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'employees'"
      );
      if (hasEmployees[0].c) {
        const [empRows] = await pool.query(
          `SELECT e.*, u.name AS linked_user_name
           FROM employees e
           LEFT JOIN users u ON u.id = e.user_id
           ORDER BY e.name ASC`
        );
        for (const e of empRows) {
          const modules = modulesFor('employee', e.id);
          employees.push({
            id: e.id,
            employee_code: e.employee_code,
            user_id: e.user_id,
            user_name: e.linked_user_name || null,
            name: e.name,
            department: e.department,
            designation: e.designation,
            status: e.status || 'active',
            has_pin: modules.length > 0,
            modules,
          });
        }
      }

      res.json(serialize({ users, employees }));
    } catch (e) { next(e); }
  }
);

// GET /api/operator-pins/generate
// Mirrors .NET GenerateUniquePinAsync(): random 1000-9999, never trivial,
// never already assigned to anyone.
router.get(
  '/generate',
  requirePerm('operator-pin.manage', 'setting.update', 'user.manage', 'hr.manage'),
  async (req, res, next) => {
    try {
      for (let i = 0; i < 200; i++) {
        const candidate = String(crypto.randomInt(1000, 10000)).padStart(4, '0');
        if (TRIVIAL_PINS.has(candidate)) continue;
        // eslint-disable-next-line no-await-in-loop
        if (!(await findPinOwner(candidate))) return res.json({ pin_code: candidate });
      }
      for (let n = 1; n <= 9999; n++) {
        const candidate = String(n).padStart(4, '0');
        if (TRIVIAL_PINS.has(candidate)) continue;
        // eslint-disable-next-line no-await-in-loop
        if (!(await findPinOwner(candidate))) return res.json({ pin_code: candidate });
      }
      return res.status(422).json({
        message: 'No available 4-digit PINs remaining.',
        errors: { pin_code: ['No available 4-digit PINs remaining.'] },
      });
    } catch (e) { next(e); }
  }
);

// PUT /api/operator-pins/assign
// Body: { type: 'user'|'employee', id, pin_code: '1234'|null, module?: 'sale_invoice'|...|'all' }
// pin_code null/'' clears the PIN. module defaults to 'all' (valid everywhere),
// matching the .NET single-PIN-per-person behaviour.
router.put(
  '/assign',
  requirePerm('operator-pin.manage', 'setting.update', 'user.manage', 'hr.manage'),
  async (req, res, next) => {
    try {
      const body = req.body || {};
      const type = String(body.type || '').trim().toLowerCase();
      const id = Number(body.id);
      const module = normalizeModule(body.module || ALL_MODULE);
      const rawPin = body.pin_code === null || body.pin_code === undefined
        ? null
        : String(body.pin_code).trim();

      if (!['user', 'employee'].includes(type) || !Number.isInteger(id) || id <= 0 || !module) {
        return res.status(422).json({
          message: 'Invalid operator PIN assignment parameters.',
          errors: { pin_code: ['Invalid operator PIN assignment parameters.'] },
        });
      }

      // Only an Administrator may assign/clear a PIN belonging to an Admin
      // user (or an employee linked to one) — mirrors .NET Assign().
      const callerIsAdmin = isAdmin(req.user);
      let targetName = 'User';
      let linkedUserId = null;
      if (type === 'user') {
        const [rows] = await pool.query('SELECT id, name FROM users WHERE id = ? LIMIT 1', [id]);
        if (!rows.length) return res.status(404).json({ message: 'User not found' });
        targetName = rows[0].name || 'User';
        if (!callerIsAdmin && (await userHasAdminRole(id))) {
          return res.status(403).json({ message: 'Only an Administrator can assign or clear an Admin user\'s PIN.' });
        }
      } else {
        const [rows] = await pool.query('SELECT id, name, user_id FROM employees WHERE id = ? LIMIT 1', [id]);
        if (!rows.length) return res.status(404).json({ message: 'Employee not found' });
        targetName = rows[0].name || 'Employee';
        linkedUserId = rows[0].user_id || null;
        if (!callerIsAdmin && linkedUserId && (await userHasAdminRole(linkedUserId))) {
          return res.status(403).json({ message: 'Only an Administrator can assign or clear a PIN linked to an Admin user.' });
        }
      }

      let pinHash = null;
      if (rawPin !== null && rawPin !== '') {
        if (!PIN_RE.test(rawPin)) {
          return res.status(422).json({
            message: 'Operator code must be exactly 4 numeric digits (0000-9999).',
            errors: { pin_code: ['Operator code must be exactly 4 numeric digits (0000-9999).'] },
          });
        }
        // SQ6-BUG-06: same trivial-PIN exclusion generate() applies —
        // `1111`, `1234`, repeated digits etc. must not be assignable.
        if (TRIVIAL_PINS.has(rawPin)) {
          const trivialMsg = 'Operator code is too easy to guess. Choose a less predictable 4-digit code.';
          return res.status(422).json({
            message: trivialMsg,
            errors: { pin_code: [trivialMsg] },
          });
        }
        // Each PIN must be unique across all staff — mirrors .NET
        // ValidateUniquePinAsync. The owner itself (and its linked
        // counterpart, which shares the PIN) is excluded.
        const linked = await linkedOwner(type, id);
        const exclude = [`${type}:${id}`];
        if (linked) exclude.push(`${linked.owner_type}:${linked.owner_id}`);
        const existing = await findPinOwner(rawPin, exclude);
        if (existing) {
          let holder = 'staff member';
          if (existing.owner_type === 'user') {
            const [r] = await pool.query('SELECT name FROM users WHERE id = ? LIMIT 1', [existing.owner_id]);
            holder = `user '${(r[0] && r[0].name) || existing.owner_id}'`;
          } else {
            const [r] = await pool.query('SELECT name FROM employees WHERE id = ? LIMIT 1', [existing.owner_id]);
            holder = `employee '${(r[0] && r[0].name) || existing.owner_id}'`;
          }
          const msg = `4-digit code ${rawPin} is already assigned to ${holder}. Each user and employee must have a unique code.`;
          return res.status(422).json({ message: msg, errors: { pin_code: [msg] } });
        }
        pinHash = await bcrypt.hash(rawPin, BCRYPT_ROUNDS);
      }

      await setPinForOwner(type, id, module, pinHash);
      return res.json({
        message: pinHash
          ? `4-digit code assigned to ${targetName}.`
          : `4-digit code cleared for ${targetName}.`,
        has_pin: pinHash !== null,
      });
    } catch (e) { next(e); }
  }
);

// POST /api/operator-pins/verify
// Body: { pin_code, module?: 'sale_invoice'|...|'all', action?: <module> }
// Verifies a PIN for a module/action and returns the operator it belongs to.
// `action` is accepted as an alias for `module` (discount/credit/void/drawer
// are modules). No permission check beyond login: the PIN itself is the
// credential, as in .NET ResolveOperatorAsync. Rate-limited per caller IP.
router.post('/verify', async (req, res, next) => {
  try {
    const body = req.body || {};
    const module = normalizeModule(body.module || body.action || ALL_MODULE) || ALL_MODULE;
    const rawPin = String(body.pin_code || '').trim();

    const lockedSeconds = checkLockout(req, module);
    if (lockedSeconds > 0) {
      return pinChallenge(
        res,
        `Too many invalid operator PIN attempts. Please wait ${lockedSeconds} seconds before trying again.`,
        module,
        429
      );
    }

    if (!PIN_RE.test(rawPin)) {
      const retryAfter = recordFailure(req, module);
      if (retryAfter > 0) {
        return pinChallenge(
          res,
          `Too many invalid operator PIN attempts. Please wait ${retryAfter} seconds before trying again.`,
          module,
          429
        );
      }
      return pinChallenge(res, 'Operator code must be exactly 4 digits.', module);
    }

    // A PIN set for the exact module, or an 'all' wildcard PIN, both match.
    const [rows] = await pool.query(
      `SELECT owner_type, owner_id, module, pin_hash FROM operator_pins
       WHERE module IN (?, ?)`,
      [module, ALL_MODULE]
    );
    let matched = null;
    for (const row of rows) {
      // eslint-disable-next-line no-await-in-loop
      if (await bcrypt.compare(rawPin, row.pin_hash)) { matched = row; break; }
    }

    if (!matched) {
      const retryAfter = recordFailure(req, module);
      if (retryAfter > 0) {
        return pinChallenge(
          res,
          `Too many invalid operator PIN attempts. Please wait ${retryAfter} seconds before trying again.`,
          module,
          429
        );
      }
      return pinChallenge(res, 'Invalid 4-digit operator code. Please check your code and try again.', module);
    }

    // Resolve the operator and confirm the account is active.
    let operator = null;
    if (matched.owner_type === 'user') {
      const [u] = await pool.query(
        'SELECT id, name, email, status FROM users WHERE id = ? LIMIT 1',
        [matched.owner_id]
      );
      if (!u.length) return pinChallenge(res, 'Invalid 4-digit operator code. Please check your code and try again.', module);
      if ((u[0].status || 'active') !== 'active') {
        return pinChallenge(res, `Operator account '${u[0].name}' is inactive.`, module);
      }
      const [e] = await pool.query(
        'SELECT id, name, status FROM employees WHERE user_id = ? LIMIT 1',
        [matched.owner_id]
      );
      operator = {
        owner_type: 'user',
        user_id: u[0].id,
        employee_id: e.length ? e[0].id : null,
        operator_name: (e.length && e[0].name) || u[0].name,
        name: u[0].name,
        email: u[0].email,
      };
      if (e.length && (e[0].status || 'active') === 'inactive') {
        return pinChallenge(res, `Employee profile '${e[0].name}' is inactive.`, module);
      }
    } else {
      const [e] = await pool.query(
        'SELECT id, name, user_id, status FROM employees WHERE id = ? LIMIT 1',
        [matched.owner_id]
      );
      if (!e.length) return pinChallenge(res, 'Invalid 4-digit operator code. Please check your code and try again.', module);
      if ((e[0].status || 'active') === 'inactive') {
        return pinChallenge(res, `Employee '${e[0].name}' is inactive.`, module);
      }
      let userId = e[0].user_id || null;
      let userName = null;
      if (userId) {
        const [u] = await pool.query(
          'SELECT id, name, status FROM users WHERE id = ? LIMIT 1',
          [userId]
        );
        if (u.length) {
          if ((u[0].status || 'active') !== 'active') {
            return pinChallenge(res, `Linked user account for '${e[0].name}' is inactive.`, module);
          }
          userName = u[0].name;
        } else {
          userId = null;
        }
      }
      operator = {
        owner_type: 'employee',
        user_id: userId,
        employee_id: e[0].id,
        operator_name: e[0].name,
        name: e[0].name,
        user_name: userName,
      };
    }

    clearFailures(req, module);
    return res.json(serialize({
      valid: true,
      verified_via_pin: true,
      module,
      operator,
    }));
  } catch (e) { next(e); }
});

module.exports = router;
