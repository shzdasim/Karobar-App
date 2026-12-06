'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');

let cachedMachineId = null;

function readRawHardwareId() {
  if (process.env.KAROBAR_MACHINE_ID && process.env.KAROBAR_MACHINE_ID.trim()) {
    return process.env.KAROBAR_MACHINE_ID.trim();
  }

  const platform = process.platform;

  try {
    if (platform === 'darwin') {
      const out = execFileSync('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], {
        encoding: 'utf8',
        timeout: 3000,
      });
      const m = out.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/);
      if (m && m[1]) return `darwin:${m[1].trim()}`;
    } else if (platform === 'win32') {
      const out = execFileSync(
        'reg',
        ['query', 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
        { encoding: 'utf8', timeout: 3000 }
      );
      const m = out.match(/MachineGuid\s+REG_SZ\s+([^\r\n]+)/i);
      if (m && m[1]) return `win32:${m[1].trim()}`;
    } else {
      for (const p of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
        if (fs.existsSync(p)) {
          const val = fs.readFileSync(p, 'utf8').trim();
          if (val) return `linux:${val}`;
        }
      }
    }
  } catch (_) {
    // Fall through to deterministic network/OS fallback
  }

  const ifaces = os.networkInterfaces();
  const macs = [];
  for (const list of Object.values(ifaces)) {
    if (!Array.isArray(list)) continue;
    for (const iface of list) {
      if (!iface.internal && iface.mac && iface.mac !== '00:00:00:00:00:00') {
        macs.push(iface.mac);
      }
    }
  }
  macs.sort();
  return `fallback:${platform}:${os.arch()}:${os.hostname()}:${macs[0] || 'nomac'}`;
}

function formatMachineId(raw) {
  const hash = crypto
    .createHash('sha256')
    .update(`karobar-machine-id-v1:${raw}`)
    .digest('hex')
    .toUpperCase()
    .slice(0, 16);
  return `KRB-${hash.slice(0, 4)}-${hash.slice(4, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}`;
}

function getMachineId() {
  if (cachedMachineId) return cachedMachineId;
  const raw = readRawHardwareId();
  // If KAROBAR_MACHINE_ID is already formatted as KRB-..., keep it normalized
  if (/^KRB-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}$/i.test(raw)) {
    cachedMachineId = raw.toUpperCase();
  } else {
    cachedMachineId = formatMachineId(raw);
  }
  return cachedMachineId;
}

function normalizeMachineId(id) {
  return String(id || '').trim().toUpperCase();
}

module.exports = { getMachineId, normalizeMachineId };
