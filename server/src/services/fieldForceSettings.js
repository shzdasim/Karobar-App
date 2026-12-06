const { pool } = require('../db');

const DEFAULTS = {
  live_threshold_sec: 120,
  delayed_threshold_sec: 600,
  offline_threshold_sec: 1800,
  accuracy_warning_m: 50,
  geofence_distance_m: 100,
  retention_days: 90,
  update_frequency_sec: 15,
  default_center_lat: 31.5204,
  default_center_lng: 74.3587,
  default_zoom: 12,
  map_provider: 'openfreemap',
  map_style_key: 'liberty',
  map_style_url: 'https://tiles.openfreemap.org/styles/liberty',
  geocoding_provider: 'none',
};

function formatUtcDatetime(d = new Date()) {
  const date = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(date.getTime())) return null;
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}-${p(date.getUTCMonth() + 1)}-${p(date.getUTCDate())} ${p(date.getUTCHours())}:${p(date.getUTCMinutes())}:${p(date.getUTCSeconds())}`;
}

function parseUtcDatetime(s) {
  if (!s) return null;
  if (s instanceof Date) return s;
  const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})/);
  if (m) return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

async function getFieldForceSettings() {
  try {
    const [rows] = await pool.query('SELECT * FROM field_force_settings WHERE id = 1 LIMIT 1');
    if (!rows.length) return { ...DEFAULTS };
    const r = rows[0];
    return {
      live_threshold_sec: Number(r.live_threshold_sec ?? DEFAULTS.live_threshold_sec),
      delayed_threshold_sec: Number(r.delayed_threshold_sec ?? DEFAULTS.delayed_threshold_sec),
      offline_threshold_sec: Number(r.offline_threshold_sec ?? DEFAULTS.offline_threshold_sec),
      accuracy_warning_m: Number(r.accuracy_warning_m ?? DEFAULTS.accuracy_warning_m),
      geofence_distance_m: Number(r.geofence_distance_m ?? DEFAULTS.geofence_distance_m),
      retention_days: Number(r.retention_days ?? DEFAULTS.retention_days),
      update_frequency_sec: Number(r.update_frequency_sec ?? DEFAULTS.update_frequency_sec),
      default_center_lat: Number(r.default_center_lat ?? DEFAULTS.default_center_lat),
      default_center_lng: Number(r.default_center_lng ?? DEFAULTS.default_center_lng),
      default_zoom: Number(r.default_zoom ?? DEFAULTS.default_zoom),
      map_provider: r.map_provider || DEFAULTS.map_provider,
      map_style_key: r.map_style_key || DEFAULTS.map_style_key,
      map_style_url: r.map_style_url || DEFAULTS.map_style_url,
      geocoding_provider: r.geocoding_provider || DEFAULTS.geocoding_provider,
      updated_at: r.updated_at || null,
    };
  } catch {
    return { ...DEFAULTS };
  }
}

function computeTrackingStatus(session, settings, nowMs = Date.now()) {
  if (!session || session.status !== 'active') {
    return session && session.last_location_at ? 'offline' : 'unavailable';
  }
  const refTime = parseUtcDatetime(session.last_location_at || session.last_heartbeat_at || session.started_at);
  if (!refTime) return 'unavailable';
  const ageSec = Math.max(0, (nowMs - refTime.getTime()) / 1000);
  if (!session.last_latitude || !session.last_longitude) {
    return ageSec <= settings.delayed_threshold_sec ? 'delayed' : 'unavailable';
  }
  if (ageSec <= settings.live_threshold_sec) return 'live';
  if (ageSec <= settings.delayed_threshold_sec) return 'delayed';
  return 'offline';
}

module.exports = {
  DEFAULTS,
  formatUtcDatetime,
  parseUtcDatetime,
  getFieldForceSettings,
  computeTrackingStatus,
};
