'use strict';
// HTTPS listener for QR phone capture only.
//
// Why: iPhone Safari with HTTPS-Only / "Not Secure Connection
// Warning" enabled refuses plain http://<LAN-IP> QR codes before the
// page can load (Malik's iPhone, 2026-12-23: "Navigation failed
// because the request was for an HTTP URL with HTTPS-Only enabled").
// Android Chrome warns but proceeds; Safari does not offer a
// fallback for local IPs. So the QR now points at
// https://<LAN-IP>:3444/... served with this PC's local CA leaf
// (services/serverIdentity.js ensureCaptureCertificates).
//
// The listener starts on demand (first Scan with Phone / iPhone
// setup click), never at boot, so a standalone shop that never uses
// phone capture opens no extra port. It serves ONLY the phone
// capture + setup routes (whitelist in routes/purchaseOcr.js) —
// never the whole app. Port 3444 is separate from the multi-
// terminal TLS listener (3443, server mode, pinned identity cert).
const https = require('https');
const serverIdentity = require('../serverIdentity');

const CAPTURE_HTTPS_PORT = process.env.KAROBAR_CAPTURE_HTTPS_PORT !== undefined
  ? parseInt(process.env.KAROBAR_CAPTURE_HTTPS_PORT, 10)
  : 3444;

let server = null;
let state = { listening: false, port: CAPTURE_HTTPS_PORT, ipsKey: null, error: null };
let starting = null;

function captureHttpsStatus() {
  return { ...state };
}

async function stopCaptureHttps() {
  if (!server) {
    state = { listening: false, port: CAPTURE_HTTPS_PORT, ipsKey: null, error: null };
    return captureHttpsStatus();
  }
  const srv = server;
  server = null;
  await new Promise((resolve) => {
    try { srv.closeAllConnections?.(); } catch { /* ignore */ }
    srv.close(() => resolve());
    setTimeout(resolve, 1500).unref();
  });
  state = { listening: false, port: CAPTURE_HTTPS_PORT, ipsKey: null, error: null };
  return captureHttpsStatus();
}

// Ensure the listener is up with a leaf covering these LAN IPs.
// Restarts only when the IP set changed (DHCP), which reissues the
// leaf under the same CA, so a phone that trusted the CA once keeps
// working with no warning. Throws on bind failure; the caller then
// falls back to the plain-HTTP QR with an honest note.
async function ensureCaptureHttps(handler, ipAddresses = [], { port = CAPTURE_HTTPS_PORT } = {}) {
  const certs = serverIdentity.ensureCaptureCertificates(ipAddresses);
  const ipsKey = certs.ips.join(',');
  if (server && state.listening && state.ipsKey === ipsKey) {
    return { ...captureHttpsStatus(), certs };
  }
  if (starting) await starting.catch(() => {});
  if (server && state.listening && state.ipsKey === ipsKey) {
    return { ...captureHttpsStatus(), certs };
  }
  starting = (async () => {
    if (server) await stopCaptureHttps();
    await new Promise((resolve, reject) => {
      const srv = https.createServer(
        { key: certs.keyPem, cert: certs.certPem, minVersion: 'TLSv1.2' },
        handler,
      );
      srv.unref(); // main HTTP listener owns process lifetime
      // Safari reuses keep-alive connections aggressively; a long
      // timeout avoids "network connection was lost" between the
      // approval poll and the photo upload.
      srv.keepAliveTimeout = 120000;
      srv.headersTimeout = 130000;
      srv.on('tlsClientError', (err, socket) => {
        // Plain HTTP hitting this port (old QR, port scan) lands
        // here as ERR_SSL_HTTP_REQUEST — log one plain line, never
        // crash, never serve anything.
        console.warn(`[capture-https] TLS handshake failed from `
          + `${socket?.remoteAddress ?? '?'}: ${err.code || err.message}`);
      });
      srv.once('error', (e) => {
        state = { listening: false, port, ipsKey: null, error: e.message };
        reject(e);
      });
      srv.listen(port, '0.0.0.0', () => {
        server = srv;
        state = {
          listening: true,
          port: srv.address().port,
          ipsKey,
          error: null,
        };
        console.log(`[capture-https] phone capture on https://0.0.0.0:${state.port} `
          + `(CA ${certs.caFingerprint})`);
        resolve();
      });
    });
    return { ...captureHttpsStatus(), certs };
  })();
  try {
    return await starting;
  } finally {
    starting = null;
  }
}

// Start (or reuse) the capture HTTPS listener for the current LAN
// IPs, serving the shared phone-capture app (invoice + document
// routes, whitelist inside it). Returns {port, certs, addresses};
// throws when the port cannot bind (caller falls back to HTTP QR).
async function ensureCaptureListener(handler) {
  const capture = require('./captureSessions');
  const addresses = capture.lanAddresses();
  const out = await ensureCaptureHttps(handler, addresses.map((a) => a.ip));
  return { ...out, addresses };
}

module.exports = {
  CAPTURE_HTTPS_PORT,
  ensureCaptureHttps,
  ensureCaptureListener,
  stopCaptureHttps,
  captureHttpsStatus,
};
