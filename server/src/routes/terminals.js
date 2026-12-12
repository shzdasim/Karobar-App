// Terminal registry API (multi-terminal Phase 1A — identity/licensing).
//
// Replaces the old hardcoded fake GET /api/terminals (one invented
// "WEB-SERVER" terminal) with the real registry: canonical statuses
// pending/authorized/blocked/revoked, server row as first-class seat,
// seat usage vs licence entitlement, server-mode toggle. Pairing /
// discovery / TLS are Phase 1B — pending rows are created here by an
// admin for now and hold NO credential (correction 3); authorization
// generates the permanent credential and returns it exactly once
// (only its hash is stored). 1B's join handshake will drive the same
// service, delivering that credential only after admin approval over
// the authenticated TLS pairing session.
//
// Permissions: server.view reads the registry; server.manage creates
// terminals, authorizes/blocks/unblocks/revokes, and toggles server
// mode. Admin bypasses via can(), as everywhere. Credential hashes are
// NEVER returned by any endpoint.
const express = require('express');
const os = require('os');
const { pool } = require('../db');
const { authMiddleware, requirePerm } = require('../auth');
const { serialize, validationError } = require('../helpers');
const { emitActorEvent } = require('../services/actorContext');
const terminals = require('../services/terminals');

const router = express.Router();
router.use(authMiddleware);

const PORT = process.env.PORT || 3001;
const DB_DRIVER = terminals.DB_DRIVER;

async function storeName() {
  try {
    const [rows] = await pool.query('SELECT store_name FROM settings ORDER BY id ASC LIMIT 1');
    return rows.length && rows[0].store_name ? rows[0].store_name : 'Karobar App';
  } catch { return 'Karobar App'; }
}

async function todaySales() {
  try {
    const [rows] = await pool.query(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(total), 0) AS tot
         FROM sale_invoices
        WHERE DATE(date) = CURDATE() AND (status IS NULL OR status != 'reversed')`);
    return { count: Number(rows[0].cnt || 0), total: Number(rows[0].tot || 0) };
  } catch { return { count: 0, total: 0 }; }
}

async function openDrawer() {
  try {
    const [rows] = await pool.query(
      `SELECT id, opening_balance, closing_balance_expected AS expected_balance, opened_at
         FROM cash_drawer_sessions WHERE status = 'open' ORDER BY opened_at ASC, id ASC LIMIT 1`);
    return rows.length ? serialize(rows[0]) : null;
  } catch { return null; }
}

function isOnline(t) {
  if (t.is_server) return true;
  if (!t.last_seen_at) return false;
  return Date.now() - new Date(t.last_seen_at).getTime() < 5 * 60 * 1000;
}

// GET /api/terminals — registry + seats + server mode. Keeps the old
// response shape ({server, current_terminal, terminals}) as a superset
// so the Server Dashboard keeps working: current_terminal is the
// server row (or a synthetic standalone entry before server mode has
// ever been enabled), terminals[0] is the server row when it exists.
router.get('/terminals', requirePerm('server.view'), async (req, res, next) => {
  try {
    const summary = await terminals.registrySummary();
    const hostname = os.hostname();
    const today = await todaySales();
    const drawer = await openDrawer();
    const decorated = summary.terminals.map((t) => ({
      ...t,
      terminal_uid: t.uuid,
      mode: t.is_server ? 'server' : 'counter',
      is_authorized: t.status === 'authorized',
      is_online: isOnline(t),
      ip_address: t.last_ip || (t.is_server ? '127.0.0.1' : null),
      os_platform: t.is_server ? `${os.platform()} ${os.arch()}` : null,
      app_version: t.shell_version || (t.is_server ? `Node ${process.version}` : null),
      hostname: t.hostname || (t.is_server ? hostname : null),
    }));
    const serverRow = decorated.find((t) => t.is_server) || null;
    const currentTerminal = {
      ...(serverRow || {
        id: null, uuid: null, name: `${hostname} (Standalone)`, kind: 'server',
        is_server: true, status: 'authorized', mode: 'server',
        is_authorized: true, is_online: true, hostname,
        ip_address: '127.0.0.1', os_platform: `${os.platform()} ${os.arch()}`,
        app_version: `Node ${process.version}`, last_seen_at: new Date().toISOString(),
      }),
      current_user: req.user ? { id: req.user.id, name: req.user.name, email: req.user.email } : null,
      open_drawer: drawer,
      today_invoices_count: today.count,
      today_sales_total: Math.round(today.total * 100) / 100,
    };
    res.json(serialize({
      server_mode: summary.server_mode,
      seats: summary.seats,
      entitlement: summary.entitlement,
      server: {
        hostname,
        os_family: os.platform(),
        os_release: os.release(),
        node_version: process.version,
        db_driver: DB_DRIVER,
        port: PORT,
        store_name: await storeName(),
        recommended_url: `http://127.0.0.1:${PORT}`,
        online_terminals_count: decorated.filter((t) => t.is_online && t.status === 'authorized').length,
        total_terminals_count: decorated.length,
        authorized_count: decorated.filter((t) => t.status === 'authorized').length,
        services: { database: true, cache: true },
      },
      current_terminal: currentTerminal,
      terminals: decorated,
    }));
  } catch (e) { next(e); }
});

// POST /api/terminals — create a pending counter terminal. It holds
// NO credential (correction 3): the permanent credential is generated
// at authorize time and shown exactly once then. Phase 1B pairing will
// drive creation from the join handshake (discovery + short-lived
// pairing challenge + admin approval); in 1A an admin creates the row.
router.post('/terminals', requirePerm('server.manage'), async (req, res, next) => {
  try {
    const b = req.body || {};
    if (!String(b.name || '').trim()) {
      return validationError(res, { name: ['The terminal name field is required.'] });
    }
    const { terminal } = await terminals.createPendingTerminal({
      name: b.name,
      uuid: b.uuid,
      hostname: b.hostname,
      shellVersion: b.shell_version,
      deviceInfo: b.device_info,
    });
    await emitActorEvent(pool, {
      action: 'terminal_created', entityType: 'terminal', entityId: terminal.id,
      detail: { name: terminal.name, status: terminal.status },
    });
    res.status(201).json(serialize({
      message: 'Terminal created as pending. It has no credential yet and cannot sell. '
        + 'Authorize it to consume a seat — authorization issues its credential, shown only once.',
      terminal,
    }));
  } catch (e) {
    if (e instanceof terminals.TerminalError) return res.status(e.status).json({ message: e.message });
    next(e);
  }
});

// POST /api/terminals/:id/authorize|block|unblock|revoke
for (const action of ['authorize', 'block', 'unblock', 'revoke']) {
  router.post(`/terminals/:id/${action}`, requirePerm('server.manage'), async (req, res, next) => {
    try {
      const { terminal, credential } = await terminals.transitionTerminal(req.params.id, action);
      await emitActorEvent(pool, {
        action: `terminal_${action === 'authorize' ? 'authorized' : action === 'block' ? 'blocked' : action === 'unblock' ? 'unblocked' : 'revoked'}`,
        entityType: 'terminal', entityId: terminal.id,
        detail: { name: terminal.name, status: terminal.status },
      });
      const messages = {
        authorize: 'Terminal authorized. It now holds a seat and can sell. Store the credential on the counter now — it is shown only once.',
        block: 'Terminal blocked. It keeps its seat but cannot move money until unblocked.',
        unblock: 'Terminal unblocked. It can sell again with its existing credential.',
        revoke: 'Terminal revoked. Its credential is permanently invalidated and its seat released; it must pair again to return.',
      };
      res.json(serialize({
        message: messages[action],
        terminal,
        ...(credential ? { credential } : {}),
      }));
    } catch (e) {
      if (e instanceof terminals.TerminalError) return res.status(e.status).json({ message: e.message });
      next(e);
    }
  });
}

// POST /api/terminals/:id/rotate-credential — admin issue/rotation of
// an authorized terminal's permanent credential (corrections 1+3).
// This is also how the server row receives its credential: the server
// is a first-class terminal, and in server mode its local requests
// must present this credential (the 1C shell holds it in safeStorage)
// — there is no NULL-attribution exception. Immediate transition: the
// old secret stops working at commit (see service for the 1B
// confirm-based rotation contract). Returned exactly once.
router.post('/terminals/:id/rotate-credential', requirePerm('server.manage'), async (req, res, next) => {
  try {
    const { terminal, credential } = await terminals.rotateTerminalCredential(req.params.id);
    await emitActorEvent(pool, {
      action: 'terminal_credential_rotated',
      entityType: 'terminal', entityId: terminal.id,
      detail: { name: terminal.name, status: terminal.status, credential_version: terminal.credential_version },
    });
    res.json(serialize({
      message: terminal.is_server
        ? 'Server credential issued. Store it in the shop server shell now — it is shown only once, and any previous server credential no longer works.'
        : 'Terminal credential rotated. Store the new credential on the counter now — it is shown only once, and the old credential no longer works.',
      terminal,
      credential,
    }));
  } catch (e) {
    if (e instanceof terminals.TerminalError) return res.status(e.status).json({ message: e.message });
    next(e);
  }
});

// POST /api/server-mode — { enabled: true|false }
// Enabling is gated: Platinum server_terminals licence required, and
// refused outright on the MySQL driver (multi-terminal requires
// SQLite until MySQL is independently tested). Creates the server
// registry row (seat 1) on first enable. Disabling retains the whole
// registry — re-enabling restores pairings.
router.post('/server-mode', requirePerm('server.manage'), async (req, res, next) => {
  try {
    const enabled = req.body && (req.body.enabled === true || req.body.enabled === 1 || req.body.enabled === '1');
    const result = await terminals.setServerMode(enabled);
    // Phase 1B: TLS listener + discovery follow the flag immediately.
    await require('../services/lanTransport').syncLanTransport().catch((e) => {
      console.error('[lan-transport] sync after server-mode toggle failed:', e.message);
    });
    await emitActorEvent(pool, {
      action: enabled ? 'server_mode_enabled' : 'server_mode_disabled',
      entityType: 'terminal',
      entityId: result.server_terminal ? result.server_terminal.id : null,
      detail: { server_mode: enabled },
    });
    res.json(serialize({
      message: enabled
        ? 'Server mode is on. This PC is the shop server; counters connect to it. Keep this PC on during shop hours.'
        : 'Server mode is off. This PC is standalone again; terminal pairings are kept for when you turn it back on.',
      ...result,
    }));
  } catch (e) {
    if (e instanceof terminals.TerminalError) return res.status(e.status).json({ message: e.message });
    next(e);
  }
});

module.exports = router;
