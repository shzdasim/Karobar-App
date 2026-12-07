// Auth routes — mirrors Laravel AuthController + MeController.
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const { pool } = require('../db');
const {
  createTokenForUser,
  deleteUserTokens,
  findTokenRow,
  tokenExpired,
  loadUserWithAccess,
  publicUser,
  authMiddleware,
  REMEMBER_ME_MINUTES,
  DEFAULT_MINUTES,
} = require('../auth');
const { serialize, validationError } = require('../helpers');
const { sendMail } = require('../services/mailer');

const router = express.Router();

function iso(d) {
  return new Date(d).toISOString();
}

async function isSetupCompleted() {
  try {
    const [rows] = await pool.query('SELECT is_setup_completed, store_name FROM settings LIMIT 1');
    if (!rows.length) return false;
    const s = rows[0];
    if (s.is_setup_completed !== null && s.is_setup_completed !== undefined) {
      return !!Number(s.is_setup_completed);
    }
    return !!(s.store_name && s.store_name !== 'Karobar App');
  } catch {
    return true;
  }
}

// POST /api/login
router.post('/login', async (req, res, next) => {
  try {
    const { email, password } = req.body || {};
    const remember = req.body && (req.body.remember === true || req.body.remember === 'true' || req.body.remember === 1);
    if (!email || !password) {
      return validationError(res, {
        ...( !email ? { email: ['The email field is required.'] } : {}),
        ...( !password ? { password: ['The password field is required.'] } : {}),
      });
    }
    const [rows] = await pool.query('SELECT * FROM users WHERE email = ? LIMIT 1', [email]);
    const user = rows[0];
    if (!user || !(await bcrypt.compare(String(password), user.password))) {
      return res.status(401).json({ message: 'Invalid credentials' });
    }
    if ((user.status || 'active') !== 'active') {
      await deleteUserTokens(user.id);
      return res.status(403).json({ message: 'Your account has been deactivated. Please contact an administrator.' });
    }
    const minutes = remember ? REMEMBER_ME_MINUTES : DEFAULT_MINUTES;
    const expiresAt = new Date(Date.now() + minutes * 60 * 1000);
    await deleteUserTokens(user.id);
    const { plainText } = await createTokenForUser(user.id, minutes);
    await pool.query('UPDATE users SET remember_token_expires_at = ? WHERE id = ?', [expiresAt, user.id]);
    const full = await loadUserWithAccess(user.id);
    const done = await isSetupCompleted();
    return res.json({
      token: plainText,
      user: serialize(publicUser(full)),
      expires_at: iso(expiresAt),
      remember_me: !!remember,
      is_setup_completed: done,
    });
  } catch (e) { next(e); }
});

// POST /api/session/extend
router.post('/session/extend', async (req, res, next) => {
  try {
    const minutes = Math.max(1, Math.min(60, parseInt(req.body?.minutes, 10) || 10));
    const header = req.headers.authorization || '';
    const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    let user = null;
    let row = null;
    if (bearer) {
      row = await findTokenRow(bearer);
      if (row && tokenExpired(row)) {
        return res.status(401).json({ ok: false, message: 'Token has expired. Please log in again.' });
      }
      if (row) user = await loadUserWithAccess(row.tokenable_id);
    }
    if (!user && req.user) user = req.user;
    if (!user) {
      return res.status(401).json({ ok: false, message: 'Unable to extend session. Please log in again.' });
    }
    if ((user.status || 'active') !== 'active') {
      await deleteUserTokens(user.id);
      return res.status(403).json({ ok: false, message: 'Your account has been deactivated.' });
    }
    const expiresAt = new Date(Date.now() + minutes * 60 * 1000);
    if (row) {
      await pool.query('UPDATE personal_access_tokens SET created_at = NOW(), expires_at = ? WHERE id = ?', [expiresAt, row.id]);
    }
    await pool.query('UPDATE users SET remember_token_expires_at = ? WHERE id = ?', [expiresAt, user.id]);
    return res.json({ ok: true, expires_at: iso(expiresAt), wait_minutes: minutes });
  } catch (e) { next(e); }
});

// GET /api/user
router.get('/user', authMiddleware, async (req, res, next) => {
  try {
    res.json(serialize(publicUser(req.user)));
  } catch (e) { next(e); }
});

// PUT /api/profile
router.put('/profile', authMiddleware, async (req, res, next) => {
  try {
    const { name, email, current_password, password, password_confirmation } = req.body || {};
    const errors = {};
    if (!name) errors.name = ['The name field is required.'];
    if (!email) errors.email = ['The email field is required.'];
    if (name && String(name).length > 255) errors.name = ['The name field must not be greater than 255 characters.'];
    if (email && String(email).length > 255) errors.email = ['The email field must not be greater than 255 characters.'];
    if (Object.keys(errors).length) return validationError(res, errors);
    const user = req.user;
    const changingPassword = !!password;
    const changingEmail = email && email.toLowerCase() !== String(user.email).toLowerCase();
    if (changingPassword || changingEmail) {
      const [rows] = await pool.query('SELECT password FROM users WHERE id = ? LIMIT 1', [user.id]);
      if (!current_password || !(await bcrypt.compare(String(current_password), rows[0].password))) {
        return res.status(422).json({
          message: 'Current password is required and must be valid to change your email or password.',
          errors: { current_password: ['The provided current password is incorrect.'] },
        });
      }
    }
    if (changingPassword && password !== password_confirmation) {
      return validationError(res, { password: ['The password field confirmation does not match.'] });
    }
    // SQ7-BUG-01: password-change paths must enforce the same >= 6 minimum
    // as user create/update (users.js) — a 1-char password was accepted here.
    if (changingPassword && String(password).length < 6) {
      return validationError(res, { password: ['The password field must be at least 6 characters.'] });
    }
    // Email uniqueness
    if (changingEmail) {
      const [dup] = await pool.query('SELECT id FROM users WHERE email = ? AND id != ? LIMIT 1', [email, user.id]);
      if (dup.length) return validationError(res, { email: ['The email has already been taken.'] });
    }
    const updates = { name, email };
    if (changingPassword) updates.password = await bcrypt.hash(String(password), 12);
    const sets = Object.keys(updates).map((k) => `${k} = ?`).join(', ');
    await pool.query(`UPDATE users SET ${sets} WHERE id = ?`, [...Object.values(updates), user.id]);
    if (changingPassword) {
      await deleteUserTokens(user.id, req.tokenRow ? req.tokenRow.id : null);
    }
    const fresh = await loadUserWithAccess(user.id);
    res.json(serialize(publicUser(fresh)));
  } catch (e) { next(e); }
});

// POST /api/logout
router.post('/logout', authMiddleware, async (req, res, next) => {
  try {
    if (req.tokenRow) {
      await pool.query('DELETE FROM personal_access_tokens WHERE id = ?', [req.tokenRow.id]);
    }
    res.json({ message: 'Logged out' });
  } catch (e) { next(e); }
});

// POST /api/verify-password and POST /api/auth/confirm-password
async function confirmPassword(req, res, next) {
  try {
    const { password } = req.body || {};
    if (!password) return validationError(res, { password: ['The password field is required.'] });
    const [rows] = await pool.query('SELECT password FROM users WHERE id = ? LIMIT 1', [req.user.id]);
    if (!rows.length || !(await bcrypt.compare(String(password), rows[0].password))) {
      return res.status(422).json({ message: 'Invalid password' });
    }
    res.json({ ok: true });
  } catch (e) { next(e); }
}
router.post('/verify-password', authMiddleware, confirmPassword);
router.post('/auth/confirm-password', authMiddleware, confirmPassword);

// GET /api/me
router.get('/me', authMiddleware, async (req, res, next) => {
  try {
    const u = req.user;
    res.json({
      user: { id: u.id, name: u.name, email: u.email, status: u.status || 'active' },
      roles: (u.roles || []).map((r) => r.name),
      permissions: u.permissions || [],
    });
  } catch (e) { next(e); }
});

async function ensureResetTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      email VARCHAR(255) NOT NULL PRIMARY KEY,
      token VARCHAR(255) NOT NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
}

// POST /api/forgot-password
router.post('/forgot-password', async (req, res, next) => {
  try {
    const email = req.body?.email ? String(req.body.email).trim() : '';
    if (email) {
      const [rows] = await pool.query('SELECT id FROM users WHERE email = ? LIMIT 1', [email]);
      if (rows.length) {
        await ensureResetTable();
        const plain = crypto.randomBytes(32).toString('hex');
        const hashed = crypto.createHash('sha256').update(plain).digest('hex');
        await pool.query(
          'INSERT INTO password_reset_tokens (email, token, created_at) VALUES (?, ?, NOW()) ON DUPLICATE KEY UPDATE token = VALUES(token), created_at = NOW()',
          [email, hashed]
        );
        // SWEEP2-A1-BUG-02: the handler used to stop here — no mailer call
        // anywhere, so the reset link was undeliverable (and the plain token
        // was discarded). Send the link via the configured SMTP mailer.
        // The reset page route is /reset-password/:token/:email.
        const base = String(process.env.APP_URL || req.get('origin') || '').replace(/\/$/, '');
        if (!base) {
          return res.status(422).json({
            message: 'Password reset email could not be sent: the app URL is not configured.',
            errors: { email: ['Password reset email could not be sent: the app URL is not configured.'] },
          });
        }
        const resetUrl = `${base}/reset-password/${plain}/${encodeURIComponent(email)}`;
        const [setRows] = await pool.query('SELECT store_name FROM settings WHERE id = 1 LIMIT 1');
        const storeName = setRows[0]?.store_name || 'Karobar App';
        try {
          await sendMail({
            to: email,
            subject: `Reset your ${storeName} password`,
            text: `You requested a password reset for your ${storeName} account.\n\nReset your password using this link (valid for 1 hour):\n${resetUrl}\n\nIf you did not request this, you can safely ignore this email.`,
            html: `<p>You requested a password reset for your ${storeName} account.</p><p><a href="${resetUrl}">Reset your password</a> (valid for 1 hour).</p><p>If you did not request this, you can safely ignore this email.</p>`,
          });
        } catch (mailErr) {
          // No silent success and no 500: the token row stays valid for an
          // hour, so a retry (after SMTP is fixed) mints a fresh token —
          // but this request must not claim the email was sent.
          return res.status(422).json({
            message: `Password reset email could not be sent: ${mailErr.message}`,
            errors: { email: [`Password reset email could not be sent: ${mailErr.message}`] },
          });
        }
      }
    }
    res.json({ message: 'Password reset link sent to your email.', status: 'passwords.sent' });
  } catch (e) { next(e); }
});

// POST /api/reset-password
router.post('/reset-password', async (req, res, next) => {
  try {
    const { email, token, password, password_confirmation } = req.body || {};
    if (!email || !token || !password) {
      return validationError(res, {
        ...(!email ? { email: ['The email field is required.'] } : {}),
        ...(!token ? { token: ['The token field is required.'] } : {}),
        ...(!password ? { password: ['The password field is required.'] } : {}),
      });
    }
    if (password !== password_confirmation) {
      return validationError(res, { password: ['The password field confirmation does not match.'] });
    }
    // SQ7-BUG-01: same >= 6 minimum as user create/update (users.js).
    if (String(password).length < 6) {
      return validationError(res, { password: ['The password field must be at least 6 characters.'] });
    }
    await ensureResetTable();
    const hashedToken = crypto.createHash('sha256').update(String(token)).digest('hex');
    const [tRows] = await pool.query(
      'SELECT email, token, created_at FROM password_reset_tokens WHERE email = ? LIMIT 1',
      [email]
    );
    if (!tRows.length || tRows[0].token !== hashedToken) {
      return validationError(res, { token: ['This password reset token is invalid.'] });
    }
    if (tRows[0].created_at && Date.now() - new Date(tRows[0].created_at).getTime() > 60 * 60 * 1000) {
      await pool.query('DELETE FROM password_reset_tokens WHERE email = ?', [email]);
      return validationError(res, { token: ['This password reset token has expired.'] });
    }
    const [rows] = await pool.query('SELECT id FROM users WHERE email = ? LIMIT 1', [email]);
    if (!rows.length) {
      return res.status(422).json({ message: 'Unable to reset password.', errors: { email: ['We can\'t find a user with that email address.'] } });
    }
    const hash = await bcrypt.hash(String(password), 12);
    await pool.query('UPDATE users SET password = ? WHERE id = ?', [hash, rows[0].id]);
    await pool.query('DELETE FROM password_reset_tokens WHERE email = ?', [email]);
    await deleteUserTokens(rows[0].id);
    res.json({ message: 'Password has been reset successfully.', status: 'passwords.reset' });
  } catch (e) { next(e); }
});

module.exports = router;
