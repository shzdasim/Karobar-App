// LAN transport lifecycle (multi-terminal Phase 1B): ties the TLS
// listener (services/serverIdentity.js) and mDNS discovery
// (services/discovery.js) to the server-mode flag. Server mode ON =>
// TLS listener + discovery advertisement; OFF => both stopped and the
// PC is standalone exactly as before (existing HTTP listener
// untouched in both states).
//
// Called at boot and after every server-mode toggle / identity
// rotation. Failures are surfaced in status (Server Dashboard
// diagnostics), never fatal to the shop app.
const terminals = require('./terminals');
const serverIdentity = require('./serverIdentity');
const discovery = require('./discovery');
const pairing = require('./pairing');
const { pool } = require('../db');

let appRef = null;
let shopNameCache = null;

async function shopName() {
  try {
    const [rows] = await pool.query('SELECT store_name FROM settings ORDER BY id ASC LIMIT 1');
    shopNameCache = rows.length && rows[0].store_name ? String(rows[0].store_name) : 'Karobar Shop';
  } catch { shopNameCache = shopNameCache || 'Karobar Shop'; }
  return shopNameCache;
}

async function transportStatus() {
  const name = await shopName();
  return {
    server_mode: await terminals.isServerModeOn(),
    identity: serverIdentity.publicIdentity(name),
    tls: serverIdentity.tlsStatus(),
    discovery: discovery.discoveryStatus(),
    pairing_open: await pairing.pairingOpen(),
  };
}

// Mutable advertisement state read synchronously by the UDP handler;
// the pairing-open flag is refreshed on an interval while advertising.
const advertState = { pairingOpen: false };
let pairingFlagTimer = null;
function startPairingFlagPoll() {
  const refresh = () => pairing.pairingOpen()
    .then((open) => { advertState.pairingOpen = open; })
    .catch(() => {});
  refresh();
  if (!pairingFlagTimer) {
    pairingFlagTimer = setInterval(refresh, 5000);
    pairingFlagTimer.unref?.();
  }
}
function stopPairingFlagPoll() {
  if (pairingFlagTimer) { clearInterval(pairingFlagTimer); pairingFlagTimer = null; }
  advertState.pairingOpen = false;
}

async function syncLanTransport(app) {
  if (app) appRef = app;
  if (!appRef) return transportStatus();
  const on = await terminals.isServerModeOn();
  if (on) {
    await shopName();
    await serverIdentity.startTlsListener(appRef);
    await discovery.startDiscovery(() => ({
      identity: serverIdentity.publicIdentity(shopNameCache || 'Karobar Shop'),
      pairingOpen: advertState.pairingOpen,
    }));
    startPairingFlagPoll();
  } else {
    stopPairingFlagPoll();
    await discovery.stopDiscovery();
    await serverIdentity.stopTlsListener();
  }
  return transportStatus();
}

async function rotateIdentityAndRestart() {
  const identity = serverIdentity.rotateServerIdentity();
  if (appRef) await serverIdentity.restartTlsListener(appRef);
  return identity;
}

module.exports = {
  transportStatus,
  syncLanTransport,
  rotateIdentityAndRestart,
  shopName,
};
