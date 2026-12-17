// Short-TTL cache for the single settings row, for read-hot paths
// (document share/print resolve the full row on every request).
//
// Correctness: every in-app writer of share/print-relevant settings
// calls invalidateSettingsCache() after its UPDATE (routes/settings.js
// POST /settings + /setup/complete, routes/printTemplates.js,
// services/whatsappAgent.js setWhatsappEnabled), so a Settings change
// applies to the very next share/print. The TTL only bounds staleness
// for out-of-band writes (direct DB edits). Callers must treat the
// returned row as READ-ONLY — it is shared between requests.
const TTL_MS = Math.max(0, Number(process.env.KAROBAR_SETTINGS_CACHE_MS ?? 5000) || 0);

let cached = null; // { row, at }
let inflight = null;

async function getCachedSettings(pool) {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.row;
  if (!inflight) {
    inflight = (async () => {
      const [rows] = await pool.query('SELECT * FROM settings ORDER BY id LIMIT 1');
      const row = rows[0] || {};
      cached = { row, at: Date.now() };
      return row;
    })().finally(() => { inflight = null; });
  }
  return inflight;
}

function invalidateSettingsCache() {
  cached = null;
}

module.exports = { getCachedSettings, invalidateSettingsCache };
