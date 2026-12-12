'use strict';
// Per-terminal printer selection (Phase 1D). A counter terminal prints to
// the printer plugged into THAT counter, not the shop-wide Settings
// printer config (which stays authoritative on the server PC /
// standalone). The choice is shell-local state: a small JSON file in
// Electron userData — never the server DB, never synced to other
// counters. No secrets live here (printer names only).
//
// Routing rule (resolvePrinterRouting, pure + unit-tested):
//   - not a counter terminal  -> no deviceName; existing behaviour
//     (system default + Settings type/template) is untouched.
//   - counter, no choice      -> no deviceName (system default).
//   - counter, choice present in the enumerated printers -> deviceName.
//   - counter, choice MISSING from enumeration -> plain fallback: no
//     deviceName (system default) plus a fallback reason/message the
//     caller logs/shows. Never silently print to a different named
//     printer, and never fail the bill because a printer was unplugged.
//   - counter, enumeration failed (printers === null) -> still try the
//     chosen deviceName; a failed enumeration is not proof the printer
//     is gone. Flagged `unverified` so the caller can log it.
const fs = require('fs');
const path = require('path');

const MAX_DEVICE_NAME_LENGTH = 512;

// Normalise anything renderer/IPC-shaped into a choice or null.
// Accepts a bare deviceName string or { deviceName, displayName }.
function normalizePrinterChoice(raw) {
  if (!raw) return null;
  const deviceName = typeof raw === 'string' ? raw : raw.deviceName;
  if (typeof deviceName !== 'string') return null;
  const trimmed = deviceName.trim();
  if (!trimmed || trimmed.length > MAX_DEVICE_NAME_LENGTH) return null;
  // Printer names come from the OS; control characters mean a forged or
  // corrupted value, not a real device.
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  const displayName =
    typeof raw === 'object' && typeof raw.displayName === 'string'
      ? raw.displayName.trim().slice(0, MAX_DEVICE_NAME_LENGTH) || trimmed
      : trimmed;
  return { deviceName: trimmed, displayName };
}

// Electron PrinterInfo -> the only fields that cross to a renderer/menu.
// (PrinterInfo.options can carry driver internals; never expose it.)
function sanitizePrinterList(printers) {
  if (!Array.isArray(printers)) return [];
  const seen = new Set();
  const out = [];
  for (const p of printers) {
    const name = p && typeof p.name === 'string' ? p.name.trim() : '';
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push({
      name,
      displayName:
        typeof p.displayName === 'string' && p.displayName.trim()
          ? p.displayName.trim()
          : name,
      isDefault: p.isDefault === true,
    });
  }
  return out;
}

// Pure routing decision. `printers` is a sanitized list, or null when
// enumeration failed/was not attempted.
function resolvePrinterRouting({ isCounterTerminal, choice, printers } = {}) {
  const normalized = normalizePrinterChoice(choice);
  if (!isCounterTerminal) {
    return { deviceName: null, source: 'standalone-settings', fallback: null, message: null };
  }
  if (!normalized) {
    return { deviceName: null, source: 'system-default', fallback: null, message: null };
  }
  if (printers === null || printers === undefined) {
    return {
      deviceName: normalized.deviceName,
      source: 'terminal-choice',
      fallback: null,
      unverified: true,
      message: `Could not list printers on this counter; trying chosen printer "${normalized.displayName}".`,
    };
  }
  const found = sanitizePrinterList(printers).some((p) => p.name === normalized.deviceName);
  if (found) {
    return { deviceName: normalized.deviceName, source: 'terminal-choice', fallback: null, message: null };
  }
  return {
    deviceName: null,
    source: 'system-default',
    fallback: 'chosen-printer-missing',
    message: `Chosen printer "${normalized.displayName}" was not found on this counter; printing to the system default printer instead.`,
  };
}

// Validate a requested choice against the printers actually present.
// Clearing (null/empty) is always allowed. When enumeration failed
// (printers === null) a well-formed name is accepted unverified — the
// routing fallback above still protects print time.
function validatePrinterChoice(raw, printers) {
  if (raw === null || raw === undefined || raw === '') {
    return { ok: true, choice: null };
  }
  const normalized = normalizePrinterChoice(raw);
  if (!normalized) {
    return { ok: false, error: 'invalid_printer', message: 'That printer name is not valid.' };
  }
  if (printers === null || printers === undefined) {
    return { ok: true, choice: normalized, unverified: true };
  }
  const match = sanitizePrinterList(printers).find((p) => p.name === normalized.deviceName);
  if (!match) {
    return {
      ok: false,
      error: 'printer_not_found',
      message: `Printer "${normalized.displayName}" was not found on this counter.`,
    };
  }
  return { ok: true, choice: { deviceName: match.name, displayName: match.displayName } };
}

// Shell-side store: userData JSON, atomic replace, owner-only perms
// (same pattern as terminalStore/pendingOps).
function createPrinterChoiceStore({ filePath }) {
  if (!filePath) throw new Error('printerChoiceStore: filePath required');
  function read() {
    try {
      return normalizePrinterChoice(JSON.parse(fs.readFileSync(filePath, 'utf8')));
    } catch {
      return null;
    }
  }
  function write(choice) {
    const normalized = normalizePrinterChoice(choice);
    if (!normalized) {
      try { fs.unlinkSync(filePath); } catch {}
      return null;
    }
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({ ...normalized, updatedAt: new Date().toISOString() }, null, 2),
      { mode: 0o600 }
    );
    fs.renameSync(tmp, filePath);
    try { fs.chmodSync(filePath, 0o600); } catch {}
    return normalized;
  }
  return { read, write, clear: () => write(null) };
}

module.exports = {
  normalizePrinterChoice,
  sanitizePrinterList,
  resolvePrinterRouting,
  validatePrinterChoice,
  createPrinterChoiceStore,
};
