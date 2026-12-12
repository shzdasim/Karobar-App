// LAN discovery (multi-terminal Phase 1B): mDNS / DNS-SD advertisement
// of the shop server so a counter finds it with NO typed address, ever
// (standing rule: the product never asks the shop user for
// infrastructure — "Uber never asks you for one").
//
// Implemented with Node stdlib only (dgram + manual DNS packet
// encode/decode) — no new dependency, patch territory. Service:
//   _karobar._tcp.local  PTR -> <server_uuid>._karobar._tcp.local
//                        SRV -> <hostname>.local : <tls_port>
//                        TXT -> shop name, server uuid, cert fingerprint,
//                               protocol version, pairing-open flag
//                        A   -> this PC's LAN IPv4 addresses
//
// Selection contract (two servers discovered — the key ChatGPT test):
// the client (1C shell) MUST list every discovered server with shop
// name + fingerprint and let the human pick the correct shop; it must
// NEVER auto-pick the first responder. The TXT payload carries exactly
// the fields that selection needs. Pairing then binds to the chosen
// server_uuid + fingerprint, and the 6-digit code + admin approval on
// THAT server complete the join — discovering a neighbour's server
// gains an attacker nothing without the code and the approval tap.
//
// The responder runs only while server mode is ON. Bind failure (port
// 5353 taken, multicast unavailable) is non-fatal and surfaced in the
// Server Dashboard diagnostics; pairing by code still works once the
// counter can reach the server, and 1C will carry a QR fallback.
const dgram = require('dgram');
const os = require('os');

const SERVICE_NAME = '_karobar._tcp.local';
const MDNS_ADDR = '224.0.0.251';
const MDNS_PORT = parseInt(process.env.KAROBAR_DISCOVERY_PORT, 10) || 5353;
const TTL = 120;

const TYPE = { A: 1, PTR: 12, TXT: 16, SRV: 33 };
const CLASS_IN = 1;
const CLASS_FLUSH = 0x8001; // cache-flush bit + IN

function encodeName(name) {
  const parts = String(name).replace(/\.$/, '').split('.').filter(Boolean);
  const chunks = parts.map((p) => {
    const b = Buffer.from(p, 'utf8');
    return Buffer.concat([Buffer.from([b.length]), b]);
  });
  chunks.push(Buffer.from([0]));
  return Buffer.concat(chunks);
}

function decodeName(buf, offset) {
  const labels = [];
  let jumped = false;
  let next = offset;
  let guard = 0;
  for (;;) {
    if (offset >= buf.length || guard++ > 64) throw new Error('bad dns name');
    const len = buf[offset];
    if (len === 0) { if (!jumped) next = offset + 1; break; }
    if ((len & 0xc0) === 0xc0) {
      const ptr = ((len & 0x3f) << 8) | buf[offset + 1];
      if (!jumped) next = offset + 2;
      jumped = true;
      offset = ptr;
      continue;
    }
    labels.push(buf.subarray(offset + 1, offset + 1 + len).toString('utf8'));
    offset += 1 + len;
  }
  return { name: labels.join('.'), next };
}

function parseQuestions(buf) {
  if (buf.length < 12) return [];
  const qd = buf.readUInt16BE(4);
  const questions = [];
  let offset = 12;
  for (let i = 0; i < qd; i++) {
    const { name, next } = decodeName(buf, offset);
    if (next + 4 > buf.length) break;
    questions.push({
      name: name.toLowerCase(),
      type: buf.readUInt16BE(next),
      unicast: (buf.readUInt16BE(next + 2) & 0x8000) !== 0,
    });
    offset = next + 4;
  }
  return questions;
}

function record(name, type, klass, rdata) {
  const head = Buffer.alloc(10);
  head.writeUInt16BE(type, 0);
  head.writeUInt16BE(klass, 2);
  head.writeUInt32BE(TTL, 4);
  head.writeUInt16BE(rdata.length, 8);
  return Buffer.concat([encodeName(name), head, rdata]);
}

function txtRdata(pairs) {
  const chunks = pairs.map(([k, v]) => {
    const s = Buffer.from(`${k}=${v}`, 'utf8').subarray(0, 255);
    return Buffer.concat([Buffer.from([s.length]), s]);
  });
  return Buffer.concat(chunks.length ? chunks : [Buffer.from([0])]);
}

function lanIpv4Addresses() {
  const out = [];
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) out.push(a.address);
    }
  }
  return out;
}

// The identity payload a discovering counter sees. Pure function of
// the public identity so tests can pin the selection contract: shop
// name + server uuid + fingerprint are ALWAYS present (the human
// identifies the correct shop by these), and nothing secret is in it.
function discoveryPayload(identity, { pairingOpen = false } = {}) {
  return {
    service: SERVICE_NAME,
    instance: `${identity.server_uuid}.${SERVICE_NAME}`,
    host: `${String(identity.hostname || 'karobar-server').replace(/[^a-zA-Z0-9-]/g, '-')}.local`,
    port: identity.tls_port,
    txt: {
      v: String(identity.protocol_version || 1),
      shop: identity.shop_name || 'Karobar Shop',
      uuid: identity.server_uuid,
      fp: identity.fingerprint,
      pairing: pairingOpen ? 'open' : 'closed',
    },
  };
}

function buildResponse(identity, opts = {}) {
  const payload = discoveryPayload(identity, opts);
  const answers = [];
  const additionals = [];
  answers.push(record(SERVICE_NAME, TYPE.PTR, CLASS_IN, encodeName(payload.instance)));
  const srv = Buffer.alloc(6);
  srv.writeUInt16BE(0, 0); // priority
  srv.writeUInt16BE(0, 2); // weight
  srv.writeUInt16BE(payload.port, 4);
  additionals.push(record(payload.instance, TYPE.SRV, CLASS_FLUSH,
    Buffer.concat([srv, encodeName(payload.host)])));
  additionals.push(record(payload.instance, TYPE.TXT, CLASS_FLUSH,
    txtRdata(Object.entries(payload.txt))));
  for (const ip of lanIpv4Addresses()) {
    additionals.push(record(payload.host, TYPE.A, CLASS_FLUSH,
      Buffer.from(ip.split('.').map(Number))));
  }
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0); // id 0 for mDNS
  header.writeUInt16BE(0x8400, 2); // response + authoritative
  header.writeUInt16BE(0, 4);
  header.writeUInt16BE(answers.length, 6);
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(additionals.length, 10);
  return Buffer.concat([header, ...answers, ...additionals]);
}

let socket = null;
let state = { advertising: false, port: MDNS_PORT, error: null, started_at: null };
let identityProvider = null;

function discoveryStatus() { return { ...state, service: SERVICE_NAME }; }

function startDiscovery(getIdentity) {
  if (socket) return Promise.resolve(discoveryStatus());
  identityProvider = getIdentity;
  return new Promise((resolve) => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    sock.unref(); // HTTP listener owns process lifetime
    let settled = false;
    const fail = (e) => {
      state = { advertising: false, port: MDNS_PORT, error: e.message, started_at: null };
      console.error(`[discovery] mDNS responder unavailable: ${e.message}`);
      try { sock.close(); } catch { /* ignore */ }
      if (!settled) { settled = true; resolve(discoveryStatus()); }
    };
    sock.once('error', fail);
    sock.on('message', (msg, rinfo) => {
      let questions;
      try { questions = parseQuestions(msg); } catch { return; }
      const wanted = questions.some((q) =>
        q.name === SERVICE_NAME && (q.type === TYPE.PTR || q.type === 255));
      if (!wanted || !identityProvider) return;
      let identity;
      try { identity = identityProvider(); } catch { return; }
      if (!identity) return;
      const response = buildResponse(identity.identity, { pairingOpen: identity.pairingOpen });
      const unicast = questions.some((q) => q.unicast);
      if (unicast) {
        sock.send(response, rinfo.port, rinfo.address, () => {});
      } else {
        sock.send(response, MDNS_PORT, MDNS_ADDR, () => {});
      }
    });
    sock.bind(MDNS_PORT, () => {
      try {
        sock.addMembership(MDNS_ADDR);
        sock.setMulticastTTL(255);
      } catch (e) {
        // Multicast membership can fail on odd networks; unicast
        // queries still get answered. Surface, don't die.
        state = { advertising: true, port: MDNS_PORT, error: `multicast: ${e.message}`, started_at: new Date().toISOString() };
        socket = sock;
        if (!settled) { settled = true; resolve(discoveryStatus()); }
        return;
      }
      socket = sock;
      state = { advertising: true, port: MDNS_PORT, error: null, started_at: new Date().toISOString() };
      console.log(`[discovery] advertising ${SERVICE_NAME} on mDNS ${MDNS_ADDR}:${MDNS_PORT}`);
      // Unsolicited announcement so already-listening counters see us.
      try {
        const identity = identityProvider && identityProvider();
        if (identity) {
          sock.send(buildResponse(identity.identity, { pairingOpen: identity.pairingOpen }),
            MDNS_PORT, MDNS_ADDR, () => {});
        }
      } catch { /* announcement is best-effort */ }
      if (!settled) { settled = true; resolve(discoveryStatus()); }
    });
  });
}

function stopDiscovery() {
  if (!socket) {
    state = { advertising: false, port: MDNS_PORT, error: null, started_at: null };
    return Promise.resolve(discoveryStatus());
  }
  const sock = socket;
  socket = null;
  identityProvider = null;
  return new Promise((resolve) => {
    try {
      sock.close(() => {
        state = { advertising: false, port: MDNS_PORT, error: null, started_at: null };
        resolve(discoveryStatus());
      });
    } catch {
      state = { advertising: false, port: MDNS_PORT, error: null, started_at: null };
      resolve(discoveryStatus());
    }
  });
}

module.exports = {
  SERVICE_NAME,
  MDNS_PORT,
  discoveryPayload,
  buildResponse,
  parseQuestions,
  encodeName,
  decodeName,
  discoveryStatus,
  startDiscovery,
  stopDiscovery,
};
