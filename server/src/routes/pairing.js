// Pairing + server identity API (multi-terminal Phase 1B).
//
// Mounted BEFORE the /api-wide auth routers (like booker/whatsapp):
// the counter-facing join/claim endpoints are unauthenticated by
// design — the 6-digit code + admin approval + pairing secret are
// the credentials — so they must never reach the web authMiddleware.
// Admin endpoints here carry authMiddleware + permissions themselves.
//
// Transport rule: join/claim/credential-confirm are accepted only
// over the TLS listener or from loopback (server PC itself). A
// credential is therefore only ever delivered over authenticated TLS
// (pinned fingerprint, 1C) or never leaves the machine. Plain-HTTP
// LAN callers get 403 with a plain explanation — no HTTP fallback.
const express = require('express');
const { pool } = require('../db');
const { authMiddleware, requirePerm, resolveTerminalCredential } = require('../auth');
const { serialize } = require('../helpers');
const { emitActorEvent } = require('../services/actorContext');
const terminals = require('../services/terminals');
const pairing = require('../services/pairing');
const serverIdentity = require('../services/serverIdentity');
const lanTransport = require('../services/lanTransport');

const router = express.Router();

function isLoopback(req) {
  const ip = String(req.ip || req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  return ip === '127.0.0.1' || ip === '::1' || ip.startsWith('127.');
}
function requireSecureTransport(req, res, next) {
  if (req.socket && req.socket.encrypted) return next();
  if (isLoopback(req)) return next();
  return res.status(403).json({
    message: 'Pairing only works over the secure connection to the shop server. '
      + 'Reconnect through the discovered shop server and try again.',
    code: 'pairing_requires_tls',
  });
}
function handleTerminalError(e, res, next) {
  if (e instanceof terminals.TerminalError) {
    return res.status(e.status).json({ message: e.message });
  }
  return next(e);
}

// --- Counter-facing (unauthenticated, TLS/loopback only) ---

// POST /api/pairing/join { code, name, uuid, hostname, shell_version }
// Correct code => pending terminal + pairing request; response carries
// the pairing secret (once) and the server identity to pin. No
// permanent credential exists yet.
router.post('/pairing/join', requireSecureTransport, async (req, res, next) => {
  try {
    const b = req.body || {};
    const result = await pairing.joinPairing({
      code: b.code,
      name: b.name,
      uuid: b.uuid,
      hostname: b.hostname,
      shellVersion: b.shell_version,
      deviceInfo: b.device_info,
      ip: req.ip,
    });
    const identity = serverIdentity.publicIdentity(await lanTransport.shopName());
    await emitActorEvent(pool, {
      action: 'terminal_pairing_requested', entityType: 'terminal',
      entityId: result.terminal_id,
      detail: { name: b.name, request_id: result.request_id },
    }).catch(() => {});
    res.status(201).json(serialize({
      message: 'Pairing request sent. Ask the shop admin to approve this counter on the server PC.',
      ...result,
      server: identity,
    }));
  } catch (e) { handleTerminalError(e, res, next); }
});

// POST /api/pairing/claim { request_id, pairing_secret }
// Poll until approved; credential delivered exactly once over TLS.
router.post('/pairing/claim', requireSecureTransport, async (req, res, next) => {
  try {
    const b = req.body || {};
    const result = await pairing.claimPairing({
      requestId: b.request_id,
      pairingSecret: b.pairing_secret,
    });
    const identity = serverIdentity.publicIdentity(await lanTransport.shopName());
    res.json(serialize({ ...result, server: identity }));
  } catch (e) { handleTerminalError(e, res, next); }
});

// POST /api/terminals/credential/confirm — rotation confirm-transition:
// the terminal presents the NEW credential in X-Terminal-Credential;
// only then does it become current and the old one die.
router.post('/terminals/credential/confirm', requireSecureTransport, async (req, res, next) => {
  try {
    const header = req.headers['x-terminal-credential'] || '';
    const [idPart, secret] = String(header).split('|', 2);
    const resolved = await resolveTerminalCredential(header);
    if (!resolved || resolved.invalid || resolved.refused || !resolved.rotation_pending) {
      return res.status(403).json({
        message: 'No pending credential rotation matches the credential presented.',
      });
    }
    const { terminal } = await terminals.confirmCredentialRotation(Number(idPart), secret);
    await emitActorEvent(pool, {
      action: 'terminal_credential_rotation_confirmed', entityType: 'terminal',
      entityId: terminal.id,
      detail: { name: terminal.name, credential_version: terminal.credential_version },
    }).catch(() => {});
    res.json(serialize({
      message: 'New credential confirmed. The old credential no longer works.',
      terminal,
    }));
  } catch (e) { handleTerminalError(e, res, next); }
});

// --- Admin (authenticated) ---

// GET /api/server-identity — fingerprint, TLS + discovery state,
// pairing-open flag. Dashboard diagnostics.
router.get('/server-identity', authMiddleware, requirePerm('server.view'), async (req, res, next) => {
  try {
    res.json(serialize(await lanTransport.transportStatus()));
  } catch (e) { next(e); }
});

// POST /api/server-identity/rotate — legitimate cert rotation.
// Counters pinned to the old fingerprint refuse until the new one is
// confirmed on each counter or it re-pairs (no silent trust).
router.post('/server-identity/rotate', authMiddleware, requirePerm('server.manage'), async (req, res, next) => {
  try {
    const before = serverIdentity.ensureServerIdentity().fingerprint;
    const identity = await lanTransport.rotateIdentityAndRestart();
    await emitActorEvent(pool, {
      action: 'server_identity_rotated', entityType: 'terminal', entityId: null,
      detail: { previous_fingerprint: before, fingerprint: identity.fingerprint },
    }).catch(() => {});
    res.json(serialize({
      message: 'Server identity rotated. Counters will refuse the new certificate until '
        + 'you confirm the new fingerprint on each counter or re-pair it.',
      identity: serverIdentity.publicIdentity(await lanTransport.shopName()),
      transport: await lanTransport.transportStatus(),
    }));
  } catch (e) { next(e); }
});

// POST /api/pairing/code — admin opens pairing, code shown once.
router.post('/pairing/code', authMiddleware, requirePerm('server.manage'), async (req, res, next) => {
  try {
    const result = await pairing.createPairingCode({ createdBy: req.user && req.user.id });
    await emitActorEvent(pool, {
      action: 'terminal_pairing_opened', entityType: 'terminal', entityId: null,
      detail: { expires_at: result.expires_at },
    }).catch(() => {});
    res.json(serialize({
      message: 'Pairing is open for 5 minutes. Enter this code on the counter.',
      ...result,
      server: serverIdentity.publicIdentity(await lanTransport.shopName()),
    }));
  } catch (e) { handleTerminalError(e, res, next); }
});

// GET /api/pairing/requests — pending/recent pairing requests.
router.get('/pairing/requests', authMiddleware, requirePerm('server.view'), async (req, res, next) => {
  try {
    res.json(serialize({ requests: await pairing.listPairingRequests() }));
  } catch (e) { next(e); }
});

router.post('/pairing/requests/:id/approve', authMiddleware, requirePerm('server.manage'), async (req, res, next) => {
  try {
    const { request, terminal } = await pairing.approvePairingRequest(req.params.id);
    await emitActorEvent(pool, {
      action: 'terminal_pairing_approved', entityType: 'terminal', entityId: terminal.id,
      detail: { name: terminal.name, request_id: request.id },
    }).catch(() => {});
    res.json(serialize({
      message: `"${terminal.name}" approved. It holds a seat; its credential is delivered to the counter over the secure connection.`,
      request,
      terminal,
    }));
  } catch (e) { handleTerminalError(e, res, next); }
});

router.post('/pairing/requests/:id/reject', authMiddleware, requirePerm('server.manage'), async (req, res, next) => {
  try {
    const { request } = await pairing.rejectPairingRequest(req.params.id);
    await emitActorEvent(pool, {
      action: 'terminal_pairing_rejected', entityType: 'terminal',
      entityId: request.terminal_id,
      detail: { name: request.name, request_id: request.id },
    }).catch(() => {});
    res.json(serialize({
      message: `"${request.name}" was not approved and cannot connect.`,
      request,
    }));
  } catch (e) { handleTerminalError(e, res, next); }
});

// POST /api/terminals/:id/rotate-credential/confirm-transition — begin
// routine rotation: new secret shown once (to store on the counter /
// deliver over its TLS session in 1C), old keeps working until the
// counter confirms. Immediate rotation stays at
// POST /api/terminals/:id/rotate-credential (compromise path).
router.post('/terminals/:id/rotate-credential/confirm-transition',
  authMiddleware, requirePerm('server.manage'), async (req, res, next) => {
    try {
      const result = await terminals.beginCredentialRotation(req.params.id);
      await emitActorEvent(pool, {
        action: 'terminal_credential_rotation_started', entityType: 'terminal',
        entityId: result.terminal.id,
        detail: { name: result.terminal.name, confirm_by: result.confirm_by },
      }).catch(() => {});
      res.json(serialize({
        message: 'New credential issued. The old credential keeps working until the counter '
          + 'confirms it stored the new one (within 10 minutes).',
        ...result,
      }));
    } catch (e) { handleTerminalError(e, res, next); }
  });

module.exports = router;
