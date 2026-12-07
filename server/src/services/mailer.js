// SMTP Mailer service using nodemailer + settings table configuration.
const nodemailer = require('nodemailer');
const { pool } = require('../db');

async function getSmtpConfig(overrides = {}) {
  const [rows] = await pool.query('SELECT * FROM settings WHERE id = 1 LIMIT 1');
  const s = rows[0] || {};
  const merged = { ...s, ...overrides };
  const host = String(merged.smtp_host || '').trim();
  const port = Number(merged.smtp_port || 587);
  const user = String(merged.smtp_username || '').trim();
  const pass = String(merged.smtp_password || '');
  const enc = String(merged.smtp_encryption || 'tls').toLowerCase();
  const fromEmail = String(merged.smtp_from_address || user || '').trim();
  const fromName = String(merged.smtp_from_name || merged.store_name || 'Karobar App').trim();
  return { host, port, user, pass, enc, fromEmail, fromName };
}

function createTransport(cfg) {
  if (!cfg.host) {
    throw Object.assign(new Error('SMTP host is not configured in Settings.'), { status: 422 });
  }
  // SWEEP2-A1-BUG-11: no timeouts — a slow/unreachable SMTP host left the
  // Settings "Test" button hanging for 60+ s (observed 66.78 s). Fail fast.
  return nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port || 587,
    secure: cfg.enc === 'ssl' || cfg.port === 465,
    auth: cfg.user ? { user: cfg.user, pass: cfg.pass } : undefined,
    tls: cfg.enc === 'none' ? { rejectUnauthorized: false } : undefined,
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
  });
}

async function sendMail({ to, subject, text, html, attachments = [], overrides = {} }) {
  const cfg = await getSmtpConfig(overrides);
  const transporter = createTransport(cfg);
  const from = cfg.fromEmail ? `"${cfg.fromName.replace(/"/g, '')}" <${cfg.fromEmail}>` : undefined;
  return transporter.sendMail({
    from,
    to,
    subject,
    text,
    html,
    attachments,
  });
}

async function testSmtp(overrides = {}, testRecipient = null) {
  const cfg = await getSmtpConfig(overrides);
  const transporter = createTransport(cfg);
  await transporter.verify();
  if (testRecipient) {
    await sendMail({
      to: testRecipient,
      subject: `${cfg.fromName} — SMTP Test`,
      text: 'Your Karobar App SMTP email configuration is working.',
      overrides,
    });
  }
  return { ok: true, message: 'SMTP connection verified successfully.' };
}

module.exports = { getSmtpConfig, sendMail, testSmtp };
