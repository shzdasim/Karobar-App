'use strict';
// mDNS discovery client (Phase 1C). Lists ALL Karobar servers on the
// LAN; the human picks by shop name + fingerprint — never first
// responder (ChatGPT two-servers test). Stdlib only.
const dgram = require('dgram');

const SERVICE_NAME = '_karobar._tcp.local';
const MDNS_ADDR = '224.0.0.251';
const MDNS_PORT = 5353;
const TYPE = { A: 1, PTR: 12, TXT: 16, SRV: 33 };

function encodeName(name) {
  const chunks = String(name).replace(/\.$/, '').split('.').filter(Boolean)
    .map((p) => { const b = Buffer.from(p, 'utf8'); return Buffer.concat([Buffer.from([b.length]), b]); });
  chunks.push(Buffer.from([0]));
  return Buffer.concat(chunks);
}
function decodeName(buf, offset) {
  const labels = []; let jumped = false; let next = offset; let guard = 0;
  for (;;) {
    if (offset >= buf.length || guard++ > 64) throw new Error('bad dns name');
    const len = buf[offset];
    if (len === 0) { if (!jumped) next = offset + 1; break; }
    if ((len & 0xc0) === 0xc0) {
      const ptr = ((len & 0x3f) << 8) | buf[offset + 1];
      if (!jumped) next = offset + 2;
      jumped = true; offset = ptr; continue;
    }
    labels.push(buf.subarray(offset + 1, offset + 1 + len).toString('utf8'));
    offset += 1 + len;
  }
  return { name: labels.join('.'), next };
}
function buildQuery() {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(1, 4); // qdcount
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(TYPE.PTR, 0);
  tail.writeUInt16BE(0x8001, 2); // unicast-response + IN
  return Buffer.concat([header, encodeName(SERVICE_NAME), tail]);
}
// Parse a DNS-SD response into server entries keyed by instance name.
function parseResponse(buf, sourceAddress) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return [];
  const qd = buf.readUInt16BE(4);
  const counts = buf.readUInt16BE(6) + buf.readUInt16BE(8) + buf.readUInt16BE(10);
  let offset = 12;
  for (let i = 0; i < qd; i++) { const { next } = decodeName(buf, offset); offset = next + 4; }
  const instances = new Map();
  const hosts = new Map();
  const get = (name) => {
    if (!instances.has(name)) instances.set(name, { instance: name, txt: {} });
    return instances.get(name);
  };
  for (let i = 0; i < counts && offset < buf.length; i++) {
    const { name, next } = decodeName(buf, offset);
    if (next + 10 > buf.length) break;
    const type = buf.readUInt16BE(next);
    const rdlen = buf.readUInt16BE(next + 8);
    const rdata = next + 10;
    if (type === TYPE.PTR) get(decodeName(buf, rdata).name);
    else if (type === TYPE.SRV) {
      const e = get(name);
      e.port = buf.readUInt16BE(rdata + 4);
      e.host = decodeName(buf, rdata + 6).name;
    } else if (type === TYPE.TXT) {
      const e = get(name); let p = rdata; const end = rdata + rdlen;
      while (p < end) {
        const l = buf[p]; const s = buf.subarray(p + 1, p + 1 + l).toString('utf8');
        const eq = s.indexOf('=');
        if (eq > 0) e.txt[s.slice(0, eq)] = s.slice(eq + 1);
        p += 1 + l;
      }
    } else if (type === TYPE.A && rdlen === 4) {
      hosts.set(name, [...buf.subarray(rdata, rdata + 4)].join('.'));
    }
    offset = rdata + rdlen;
  }
  const out = [];
  for (const e of instances.values()) {
    if (!e.txt.uuid || !e.txt.fp || !e.port) continue; // incomplete: not selectable
    out.push({
      serverUuid: e.txt.uuid,
      shopName: e.txt.shop || 'Karobar Shop',
      fingerprint: e.txt.fp,
      pairingOpen: e.txt.pairing === 'open',
      protocolVersion: e.txt.v || '1',
      host: (e.host && hosts.get(e.host)) || sourceAddress || null,
      hostname: e.host || null,
      port: e.port,
    });
  }
  return out;
}
// Dedupe by server UUID (same server may answer on several addresses);
// keep every distinct server — selection is the human's.
function mergeServers(existing, incoming) {
  const byUuid = new Map(existing.map((s) => [s.serverUuid, s]));
  for (const s of incoming) byUuid.set(s.serverUuid, { ...byUuid.get(s.serverUuid), ...s });
  return [...byUuid.values()].sort((a, b) => a.shopName.localeCompare(b.shopName));
}
function discoverServers({ timeoutMs = 3000, socketFactory } = {}) {
  return new Promise((resolve) => {
    let servers = [];
    const sock = socketFactory ? socketFactory() : dgram.createSocket({ type: 'udp4', reuseAddr: true });
    let done = false;
    const finish = () => { if (done) return; done = true; try { sock.close(); } catch {} resolve(servers); };
    sock.on('message', (msg, rinfo) => {
      try { servers = mergeServers(servers, parseResponse(msg, rinfo && rinfo.address)); } catch {}
    });
    sock.on('error', finish);
    try {
      sock.bind(0, () => {
        try { sock.addMembership(MDNS_ADDR); } catch {}
        sock.send(buildQuery(), MDNS_PORT, MDNS_ADDR, () => {});
      });
    } catch { finish(); return; }
    setTimeout(finish, timeoutMs).unref?.();
  });
}
module.exports = { SERVICE_NAME, buildQuery, parseResponse, mergeServers, discoverServers, encodeName, decodeName };
