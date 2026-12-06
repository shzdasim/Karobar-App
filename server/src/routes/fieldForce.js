// Field Force Management & Live Tracking Desk APIs.
// Mounted at /api/field-force in server/src/index.js.
// Protected by web authMiddleware + field_force.* / booker.* permissions.
const express = require('express');
const { pool } = require('../db');
const { authMiddleware, requirePerm } = require('../auth');
const { serialize, pageParams, paginate } = require('../helpers');
const { audit } = require('../services/bookerPairing');
const {
  validateCoordinates,
  validatePolygonGeoJSON,
  matchPointToAreas,
} = require('../services/geo');
const {
  getFieldForceSettings,
  computeTrackingStatus,
  formatUtcDatetime,
} = require('../services/fieldForceSettings');

const router = express.Router();
router.use(authMiddleware);

const VIEW_PERMS = ['field_force.view', 'field_force.manage', 'field_force.tracking.view', 'booker.routes.view', 'booker.routes.manage', 'booker.manage'];
const MANAGE_PERMS = ['field_force.manage', 'booker.routes.manage', 'booker.manage'];

function parseJsonSafe(str, fallback = null) {
  if (!str) return fallback;
  if (typeof str === 'object') return str;
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

const APPROVED_SHOP_SQL = `(
  EXISTS (SELECT 1 FROM booker_shop_assignments bsa WHERE bsa.customer_id = c.id)
  OR EXISTS (SELECT 1 FROM booker_area_shops bas2 WHERE bas2.customer_id = c.id)
  OR EXISTS (SELECT 1 FROM shop_approval_requests sar WHERE sar.customer_id = c.id AND sar.status = 'approved')
  OR c.location_source IS NOT NULL
)
AND NOT EXISTS (
  SELECT 1 FROM shop_approval_requests sar_p
  WHERE sar_p.customer_id = c.id AND sar_p.status IN ('pending', 'rejected')
    AND NOT EXISTS (SELECT 1 FROM booker_shop_assignments bsa2 WHERE bsa2.customer_id = c.id)
    AND NOT EXISTS (SELECT 1 FROM booker_area_shops bas3 WHERE bas3.customer_id = c.id)
)`;

function todayUtcRange() {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  return {
    start: `${y}-${m}-${d} 00:00:00`,
    end: `${y}-${m}-${d} 23:59:59`,
    date: `${y}-${m}-${d}`,
  };
}

// ---- Settings -------------------------------------------------------------

router.get('/settings', requirePerm(...VIEW_PERMS), async (req, res, next) => {
  try {
    const settings = await getFieldForceSettings();
    res.json({ data: settings });
  } catch (e) { next(e); }
});

router.put('/settings', requirePerm('field_force.settings.manage', ...MANAGE_PERMS), async (req, res, next) => {
  try {
    const b = req.body || {};
    const current = await getFieldForceSettings();
    const live = Math.max(10, Math.min(3600, Number(b.live_threshold_sec ?? current.live_threshold_sec)));
    const delayed = Math.max(live + 10, Math.min(7200, Number(b.delayed_threshold_sec ?? current.delayed_threshold_sec)));
    const offline = Math.max(delayed + 10, Math.min(86400, Number(b.offline_threshold_sec ?? current.offline_threshold_sec)));
    const accuracy = Math.max(5, Math.min(1000, Number(b.accuracy_warning_m ?? current.accuracy_warning_m)));
    const geofence = Math.max(10, Math.min(5000, Number(b.geofence_distance_m ?? current.geofence_distance_m)));
    const retention = Math.max(1, Math.min(3650, Number(b.retention_days ?? current.retention_days)));
    const freq = Math.max(5, Math.min(600, Number(b.update_frequency_sec ?? current.update_frequency_sec)));
    const zoom = Math.max(1, Math.min(20, Number(b.default_zoom ?? current.default_zoom)));
    const coordCheck = validateCoordinates(
      b.default_center_lat ?? current.default_center_lat,
      b.default_center_lng ?? current.default_center_lng
    );
    if (!coordCheck.valid) {
      return res.status(422).json({ message: coordCheck.error });
    }
    const mapProvider = String(b.map_provider ?? current.map_provider).trim() || 'openfreemap';
    const mapStyleKey = String(b.map_style_key ?? current.map_style_key).trim() || 'liberty';
    const mapStyleUrl = String(b.map_style_url ?? current.map_style_url).trim() || 'https://tiles.openfreemap.org/styles/liberty';
    const geocodingProvider = String(b.geocoding_provider ?? current.geocoding_provider).trim() || 'none';

    await pool.query(
      `UPDATE field_force_settings SET
         live_threshold_sec = ?, delayed_threshold_sec = ?, offline_threshold_sec = ?,
         accuracy_warning_m = ?, geofence_distance_m = ?, retention_days = ?, update_frequency_sec = ?,
         default_center_lat = ?, default_center_lng = ?, default_zoom = ?,
         map_provider = ?, map_style_key = ?, map_style_url = ?, geocoding_provider = ?,
         updated_by_user_id = ?, updated_at = ?
       WHERE id = 1`,
      [
        live, delayed, offline, accuracy, geofence, retention, freq,
        coordCheck.latitude, coordCheck.longitude, zoom,
        mapProvider, mapStyleKey, mapStyleUrl, geocodingProvider,
        req.user.id, formatUtcDatetime(),
      ]
    );
    await audit('field_force.settings.update', { actorUserId: req.user.id, detail: { mapStyleKey, geofence, live, delayed } });
    res.json({ data: await getFieldForceSettings() });
  } catch (e) { next(e); }
});

// ---- Live Tracking Dashboard ---------------------------------------------

router.get('/live', requirePerm('field_force.tracking.view', ...VIEW_PERMS), async (req, res, next) => {
  try {
    const settings = await getFieldForceSettings();
    const { start: todayStart, end: todayEnd } = todayUtcRange();

    // Load all active Booker users
    const [bookerUsers] = await pool.query(
      `SELECT DISTINCT u.id, u.name, u.email, u.status
       FROM users u
       JOIN model_has_roles mhr ON mhr.model_id = u.id AND mhr.model_type IN ('App\\\\Models\\\\User', 'AppModelsUser')
       JOIN roles r ON r.id = mhr.role_id AND r.name = 'Booker'
       WHERE u.status = 'active'
       ORDER BY u.name ASC`
    );

    // Latest session per booker (active preferred, else most recent)
    const [sessions] = await pool.query(
      `SELECT s.*
       FROM booker_tracking_sessions s
       INNER JOIN (
         SELECT booker_user_id, MAX(id) AS max_id
         FROM booker_tracking_sessions
         GROUP BY booker_user_id
       ) latest ON latest.max_id = s.id`
    );
    const sessionByBooker = new Map(sessions.map((s) => [Number(s.booker_user_id), s]));

    // Assigned areas per booker
    const [areaAssigns] = await pool.query(
      `SELECT baa.booker_user_id, baa.area_id, ba.name AS area_name, ba.code AS area_code, ba.color AS area_color
       FROM booker_area_assignments baa
       JOIN booker_areas ba ON ba.id = baa.area_id
       WHERE COALESCE(baa.is_active, 1) = 1 AND COALESCE(ba.is_active, 1) = 1`
    );
    const areasByBooker = new Map();
    for (const row of areaAssigns) {
      const uid = Number(row.booker_user_id);
      if (!areasByBooker.has(uid)) areasByBooker.set(uid, []);
      areasByBooker.get(uid).push({
        id: row.area_id,
        name: row.area_name,
        code: row.area_code,
        color: row.area_color || '#0F766E',
      });
    }

    // Today's shop visits count per booker
    const [visitCounts] = await pool.query(
      `SELECT booker_user_id, COUNT(DISTINCT customer_id) AS shops_visited, COUNT(*) AS visits_count
       FROM booker_shop_visits
       WHERE arrived_at >= ? AND arrived_at <= ? AND status != 'cancelled'
       GROUP BY booker_user_id`,
      [todayStart, todayEnd]
    );
    const visitsByBooker = new Map(visitCounts.map((v) => [Number(v.booker_user_id), v]));

    // Today's orders booked per booker (actual order_requests)
    const [orderStats] = await pool.query(
      `SELECT booker_user_id, COUNT(*) AS orders_count, COALESCE(SUM(estimated_total), 0) AS orders_total
       FROM order_requests
       WHERE received_at >= ? AND received_at <= ? AND status != 'cancelled'
       GROUP BY booker_user_id`,
      [todayStart, todayEnd]
    );
    const ordersByBooker = new Map(orderStats.map((o) => [Number(o.booker_user_id), o]));

    const nowMs = Date.now();
    const bookers = bookerUsers.map((u) => {
      const uid = Number(u.id);
      const session = sessionByBooker.get(uid) || null;
      const trackingStatus = computeTrackingStatus(session, settings, nowMs);
      const visits = visitsByBooker.get(uid);
      const orders = ordersByBooker.get(uid);
      return {
        id: uid,
        name: u.name,
        email: u.email,
        tracking_status: trackingStatus,
        session: session ? {
          id: session.id,
          status: session.status,
          started_at: session.started_at,
          ended_at: session.ended_at,
          last_heartbeat_at: session.last_heartbeat_at,
          last_location_at: session.last_location_at,
          latitude: session.last_latitude !== null ? Number(session.last_latitude) : null,
          longitude: session.last_longitude !== null ? Number(session.last_longitude) : null,
          accuracy: session.last_accuracy !== null ? Number(session.last_accuracy) : null,
          speed: session.last_speed !== null ? Number(session.last_speed) : null,
          heading: session.last_heading !== null ? Number(session.last_heading) : null,
          points_count: Number(session.points_count || 0),
        } : null,
        areas: areasByBooker.get(uid) || [],
        today: {
          shops_visited: visits ? Number(visits.shops_visited) : 0,
          visits_count: visits ? Number(visits.visits_count) : 0,
          orders_count: orders ? Number(orders.orders_count) : 0,
          orders_total: orders ? Number(orders.orders_total) : 0,
        },
      };
    });

    // Active territories with boundaries
    const [areas] = await pool.query(
      `SELECT id, name, code, color, description, boundary_geojson, is_active
       FROM booker_areas
       WHERE COALESCE(is_active, 1) = 1
       ORDER BY name ASC`
    );
    const territories = areas.map((a) => ({
      id: a.id,
      name: a.name,
      code: a.code || null,
      color: a.color || '#0F766E',
      description: a.description || null,
      boundary_geojson: parseJsonSafe(a.boundary_geojson, null),
    }));

    // Geolocated approved/route shops (bounded for map display; excludes walk-in customers & pending/rejected requests)
    const [shops] = await pool.query(
      `SELECT c.id, c.name, c.phone, c.address, c.latitude, c.longitude,
              c.location_verified, c.location_source, c.location_updated_at,
              bas.area_id, ba.name AS area_name, ba.color AS area_color
       FROM customers c
       LEFT JOIN booker_area_shops bas ON bas.customer_id = c.id
       LEFT JOIN booker_areas ba ON ba.id = bas.area_id
       WHERE c.latitude IS NOT NULL AND c.longitude IS NOT NULL
         AND ${APPROVED_SHOP_SQL}
       ORDER BY c.name ASC
       LIMIT 2000`
    );

    const [[storeRow]] = await pool.query('SELECT store_name, address FROM settings WHERE id = 1 LIMIT 1').catch(() => [[null]]);

    res.json(serialize({
      bookers,
      territories,
      shops: shops.map((s) => ({
        id: s.id,
        name: s.name,
        phone: s.phone,
        address: s.address,
        latitude: Number(s.latitude),
        longitude: Number(s.longitude),
        location_verified: Boolean(s.location_verified),
        location_source: s.location_source || null,
        location_updated_at: s.location_updated_at || null,
        area_id: s.area_id || null,
        area_name: s.area_name || null,
        area_color: s.area_color || '#0F766E',
      })),
      shop_pc: {
        name: (storeRow && storeRow.store_name) || 'Shop PC',
        address: (storeRow && storeRow.address) || null,
        latitude: settings.default_center_lat,
        longitude: settings.default_center_lng,
      },
      settings,
      server_time: new Date().toISOString(),
    }));
  } catch (e) { next(e); }
});

// ---- Territories (GeoJSON polygons on booker_areas) ----------------------

async function listTerritoriesFull() {
  const [areas] = await pool.query('SELECT * FROM booker_areas ORDER BY name ASC');
  const [assigns] = await pool.query(
    `SELECT baa.*, u.name AS booker_name, u.email AS booker_email
     FROM booker_area_assignments baa
     JOIN users u ON u.id = baa.booker_user_id
     ORDER BY u.name ASC`
  );
  const [shopCounts] = await pool.query(
    'SELECT area_id, COUNT(*) AS shop_count FROM booker_area_shops GROUP BY area_id'
  );
  const countMap = new Map(shopCounts.map((r) => [Number(r.area_id), Number(r.shop_count)]));
  const assignMap = new Map();
  for (const a of assigns) {
    const aid = Number(a.area_id);
    if (!assignMap.has(aid)) assignMap.set(aid, []);
    assignMap.get(aid).push({
      assignment_id: a.id,
      booker_user_id: a.booker_user_id,
      booker_name: a.booker_name,
      booker_email: a.booker_email,
      booking_days: parseJsonSafe(a.booking_days, []),
      effective_from: a.effective_from || null,
      effective_to: a.effective_to || null,
      is_active: a.is_active === undefined ? true : Boolean(a.is_active),
    });
  }

  return areas.map((a) => ({
    id: a.id,
    name: a.name,
    code: a.code || null,
    description: a.description || null,
    color: a.color || '#0F766E',
    boundary_geojson: parseJsonSafe(a.boundary_geojson, null),
    is_active: a.is_active === undefined ? true : Boolean(a.is_active),
    delivery_days: parseJsonSafe(a.delivery_days, []),
    delivery_user_id: a.delivery_user_id || null,
    assigned_bookers: assignMap.get(Number(a.id)) || [],
    shop_count: countMap.get(Number(a.id)) || 0,
    created_at: a.created_at,
    updated_at: a.updated_at,
  }));
}

router.get('/territories', requirePerm(...VIEW_PERMS), async (req, res, next) => {
  try {
    const list = await listTerritoriesFull();
    res.json(serialize({ data: list, total: list.length }));
  } catch (e) { next(e); }
});

router.post('/territories', requirePerm(...MANAGE_PERMS), async (req, res, next) => {
  try {
    const b = req.body || {};
    const name = String(b.name || '').trim();
    const code = b.code ? String(b.code).trim().toUpperCase() : null;
    const description = b.description ? String(b.description).trim() : null;
    const color = /^#[0-9A-Fa-f]{6}$/.test(String(b.color || '')) ? String(b.color) : '#0F766E';
    const isActive = b.is_active === undefined ? 1 : (b.is_active ? 1 : 0);

    if (!name) return res.status(422).json({ message: 'Territory name is required.' });
    if (name.length > 100) return res.status(422).json({ message: 'Territory name is too long (max 100).' });
    if (code && code.length > 64) return res.status(422).json({ message: 'Territory code is too long (max 64).' });

    const polyCheck = validatePolygonGeoJSON(b.boundary_geojson);
    if (!polyCheck.valid) {
      return res.status(422).json({ message: polyCheck.error });
    }

    const boundaryText = polyCheck.geojson ? JSON.stringify(polyCheck.geojson) : null;
    let ins;
    try {
      [ins] = await pool.query(
        `INSERT INTO booker_areas (name, code, description, color, boundary_geojson, is_active, created_by_user_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [name, code, description, color, boundaryText, isActive, req.user.id]
      );
    } catch (e) {
      if (e.code === 'ER_DUP_ENTRY' || /UNIQUE constraint failed/i.test(e.message)) {
        return res.status(422).json({ message: 'Territory name or code already exists.' });
      }
      throw e;
    }

    await audit('field_force.territory.create', { actorUserId: req.user.id, detail: { area_id: ins.insertId, name, code } });
    const all = await listTerritoriesFull();
    const created = all.find((t) => Number(t.id) === Number(ins.insertId));
    res.status(201).json({ data: created });
  } catch (e) { next(e); }
});

router.put('/territories/:id', requirePerm(...MANAGE_PERMS), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ message: 'Territory not found.' });
    const [existingRows] = await pool.query('SELECT * FROM booker_areas WHERE id = ? LIMIT 1', [id]);
    if (!existingRows.length) return res.status(404).json({ message: 'Territory not found.' });
    const existing = existingRows[0];

    const b = req.body || {};
    const name = b.name !== undefined ? String(b.name || '').trim() : existing.name;
    if (!name) return res.status(422).json({ message: 'Territory name is required.' });
    const code = b.code !== undefined ? (b.code ? String(b.code).trim().toUpperCase() : null) : existing.code;
    const description = b.description !== undefined ? (b.description ? String(b.description).trim() : null) : existing.description;
    const color = b.color !== undefined && /^#[0-9A-Fa-f]{6}$/.test(String(b.color)) ? String(b.color) : (existing.color || '#0F766E');
    const isActive = b.is_active !== undefined ? (b.is_active ? 1 : 0) : (existing.is_active ?? 1);

    let boundaryText = existing.boundary_geojson;
    if (b.boundary_geojson !== undefined) {
      const polyCheck = validatePolygonGeoJSON(b.boundary_geojson);
      if (!polyCheck.valid) return res.status(422).json({ message: polyCheck.error });
      boundaryText = polyCheck.geojson ? JSON.stringify(polyCheck.geojson) : null;
    }

    try {
      await pool.query(
        `UPDATE booker_areas
         SET name = ?, code = ?, description = ?, color = ?, boundary_geojson = ?, is_active = ?, updated_at = ?
         WHERE id = ?`,
        [name, code, description, color, boundaryText, isActive, formatUtcDatetime(), id]
      );
    } catch (e) {
      if (e.code === 'ER_DUP_ENTRY' || /UNIQUE constraint failed/i.test(e.message)) {
        return res.status(422).json({ message: 'Territory name or code already exists.' });
      }
      throw e;
    }

    await audit('field_force.territory.update', { actorUserId: req.user.id, detail: { area_id: id, name, code } });
    const all = await listTerritoriesFull();
    res.json({ data: all.find((t) => Number(t.id) === id) });
  } catch (e) { next(e); }
});

router.delete('/territories/:id', requirePerm(...MANAGE_PERMS), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ message: 'Territory not found.' });
    const [existingRows] = await pool.query('SELECT * FROM booker_areas WHERE id = ? LIMIT 1', [id]);
    if (!existingRows.length) return res.status(404).json({ message: 'Territory not found.' });

    // Safe delete: unassign shops & booker assignments; never delete customers/shops
    await pool.query('DELETE FROM booker_area_shops WHERE area_id = ?', [id]);
    await pool.query('DELETE FROM booker_area_assignments WHERE area_id = ?', [id]);
    await pool.query('DELETE FROM booker_areas WHERE id = ?', [id]);

    await audit('field_force.territory.delete', { actorUserId: req.user.id, detail: { area_id: id, name: existingRows[0].name } });
    res.json({ message: 'Territory deleted safely (shops preserved).' });
  } catch (e) { next(e); }
});

// ---- Shop Locations & Automatic Area Matching --------------------------

router.get('/shops', requirePerm(...VIEW_PERMS), async (req, res, next) => {
  try {
    const search = String(req.query.search || '').trim();
    const filter = String(req.query.filter || 'all');
    const areaIdFilter = req.query.area_id ? Number(req.query.area_id) : null;
    const includeCustomers = req.query.include_customers === '1' || req.query.include_customers === 'true';

    const [areas] = await pool.query('SELECT id, name, code, color, boundary_geojson, is_active FROM booker_areas');
    const parsedAreas = areas.map((a) => ({
      ...a,
      boundary_geojson: parseJsonSafe(a.boundary_geojson, null),
    }));

    const where = ['1=1'];
    const params = [];
    if (!includeCustomers) {
      where.push(APPROVED_SHOP_SQL);
    }
    if (search) {
      where.push('(LOWER(c.name) LIKE ? OR LOWER(COALESCE(c.phone, \'\')) LIKE ? OR LOWER(COALESCE(c.address, \'\')) LIKE ?)');
      const like = `%${search.toLowerCase()}%`;
      params.push(like, like, like);
    }
    if (areaIdFilter) {
      where.push('bas.area_id = ?');
      params.push(areaIdFilter);
    }

    const [rows] = await pool.query(
      `SELECT c.id, c.name, c.phone, c.email, c.address,
              c.latitude, c.longitude, c.location_verified, c.location_source, c.location_updated_at,
              bas.area_id, ba.name AS area_name, ba.color AS area_color,
              (SELECT u.name FROM booker_shop_assignments bsa
               JOIN users u ON u.id = bsa.booker_user_id
               WHERE bsa.customer_id = c.id LIMIT 1) AS assigned_booker_name
       FROM customers c
       LEFT JOIN booker_area_shops bas ON bas.customer_id = c.id
       LEFT JOIN booker_areas ba ON ba.id = bas.area_id
       WHERE ${where.join(' AND ')}
       ORDER BY c.name ASC`,
      params
    );

    let items = rows.map((r) => {
      const hasCoords = r.latitude !== null && r.longitude !== null;
      const lat = hasCoords ? Number(r.latitude) : null;
      const lng = hasCoords ? Number(r.longitude) : null;
      let match = { matchedAreas: [], suggestedArea: null, hasConflict: false };
      if (hasCoords) {
        match = matchPointToAreas(lng, lat, parsedAreas);
      }
      return {
        id: r.id,
        name: r.name,
        phone: r.phone,
        email: r.email,
        address: r.address,
        latitude: lat,
        longitude: lng,
        location_verified: Boolean(r.location_verified),
        location_source: r.location_source || null,
        location_updated_at: r.location_updated_at || null,
        area_id: r.area_id || null,
        area_name: r.area_name || null,
        area_color: r.area_color || '#0F766E',
        assigned_booker_name: r.assigned_booker_name || null,
        matched_areas: match.matchedAreas,
        suggested_area: match.suggestedArea,
        has_overlap_conflict: match.hasConflict,
      };
    });

    if (filter === 'missing_coords') items = items.filter((s) => s.latitude === null || s.longitude === null);
    else if (filter === 'unverified') items = items.filter((s) => s.latitude !== null && !s.location_verified);
    else if (filter === 'unassigned') items = items.filter((s) => !s.area_id);
    else if (filter === 'conflict') items = items.filter((s) => s.has_overlap_conflict);

    const counts = {
      total: rows.length,
      geolocated: rows.filter((r) => r.latitude !== null && r.longitude !== null).length,
      missing_coords: rows.filter((r) => r.latitude === null || r.longitude === null).length,
      unverified: rows.filter((r) => r.latitude !== null && !r.location_verified).length,
      unassigned: rows.filter((r) => !r.area_id).length,
    };

    res.json(serialize({ data: items, counts }));
  } catch (e) { next(e); }
});

router.post('/shops', requirePerm(...MANAGE_PERMS), async (req, res, next) => {
  try {
    const b = req.body || {};
    const name = String(b.name || '').trim();
    if (!name) return res.status(422).json({ message: 'Shop name is required.' });
    const phone = b.phone ? String(b.phone).trim() : null;
    const email = b.email ? String(b.email).trim() : null;
    const address = b.address ? String(b.address).trim() : null;

    let lat = null;
    let lng = null;
    if (b.latitude !== undefined && b.latitude !== null && b.longitude !== undefined && b.longitude !== null) {
      const check = validateCoordinates(b.latitude, b.longitude);
      if (!check.valid) return res.status(422).json({ message: check.error });
      lat = check.latitude;
      lng = check.longitude;
    }

    const [dupName] = await pool.query('SELECT id FROM customers WHERE name = ? LIMIT 1', [name]);
    if (dupName.length) return res.status(422).json({ message: 'A customer/shop with this name already exists.' });
    if (email) {
      const [dupEmail] = await pool.query('SELECT id FROM customers WHERE email = ? LIMIT 1', [email]);
      if (dupEmail.length) return res.status(422).json({ message: 'A customer/shop with this email already exists.' });
    }

    const now = formatUtcDatetime();
    const locationVerified = lat !== null && b.location_verified ? 1 : 0;
    const locationSource = lat !== null ? (String(b.location_source || 'manual_map')) : null;

    const [ins] = await pool.query(
      `INSERT INTO customers (name, phone, email, address, latitude, longitude, location_verified, location_source, location_updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [name, phone, email, address, lat, lng, locationVerified, locationSource, lat !== null ? now : null]
    );
    const customerId = ins.insertId;

    // Optional area assignment
    let assignedAreaId = b.area_id ? Number(b.area_id) : null;
    let conflictAreas = [];
    if (!assignedAreaId && lat !== null && b.auto_match !== false) {
      const [areas] = await pool.query('SELECT id, name, code, color, boundary_geojson, is_active FROM booker_areas');
      const parsedAreas = areas.map((a) => ({ ...a, boundary_geojson: parseJsonSafe(a.boundary_geojson, null) }));
      const match = matchPointToAreas(lng, lat, parsedAreas);
      if (match.hasConflict) {
        conflictAreas = match.matchedAreas;
      } else if (match.suggestedArea) {
        assignedAreaId = match.suggestedArea.id;
      }
    }

    if (assignedAreaId) {
      await pool.query(
        'INSERT INTO booker_area_shops (area_id, customer_id, assigned_by_user_id) VALUES (?, ?, ?)',
        [assignedAreaId, customerId, req.user.id]
      );
    }

    await audit('field_force.shop.create', { actorUserId: req.user.id, detail: { customer_id: customerId, name, assignedAreaId } });
    res.status(201).json({
      data: {
        id: customerId,
        name,
        phone,
        email,
        address,
        latitude: lat,
        longitude: lng,
        location_verified: Boolean(locationVerified),
        location_source: locationSource,
        area_id: assignedAreaId,
        conflict_areas: conflictAreas,
      },
    });
  } catch (e) { next(e); }
});

router.put('/shops/:id/location', requirePerm(...MANAGE_PERMS), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ message: 'Shop not found.' });
    const [rows] = await pool.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [id]);
    if (!rows.length) return res.status(404).json({ message: 'Shop not found.' });

    const b = req.body || {};
    const check = validateCoordinates(b.latitude, b.longitude);
    if (!check.valid) return res.status(422).json({ message: check.error });

    const address = b.address !== undefined ? (String(b.address || '').trim() || null) : rows[0].address;
    const verified = b.location_verified !== undefined ? (b.location_verified ? 1 : 0) : 1;
    const source = String(b.location_source || 'manual_map').slice(0, 32);
    const now = formatUtcDatetime();

    await pool.query(
      `UPDATE customers
       SET latitude = ?, longitude = ?, address = ?, location_verified = ?, location_source = ?, location_updated_at = ?
       WHERE id = ?`,
      [check.latitude, check.longitude, address, verified, source, now, id]
    );

    // Re-validate area assignment
    const [areas] = await pool.query('SELECT id, name, code, color, boundary_geojson, is_active FROM booker_areas');
    const parsedAreas = areas.map((a) => ({ ...a, boundary_geojson: parseJsonSafe(a.boundary_geojson, null) }));
    const match = matchPointToAreas(check.longitude, check.latitude, parsedAreas);

    if (b.area_id !== undefined) {
      await pool.query('DELETE FROM booker_area_shops WHERE customer_id = ?', [id]);
      if (b.area_id) {
        await pool.query(
          'INSERT INTO booker_area_shops (area_id, customer_id, assigned_by_user_id) VALUES (?, ?, ?)',
          [Number(b.area_id), id, req.user.id]
        );
      }
    }

    const [currentAssign] = await pool.query('SELECT area_id FROM booker_area_shops WHERE customer_id = ? LIMIT 1', [id]);
    const currentAreaId = currentAssign.length ? Number(currentAssign[0].area_id) : null;
    const currentAreaValid = currentAreaId
      ? match.matchedAreas.some((m) => Number(m.id) === currentAreaId) || match.matchedAreas.length === 0
      : true;

    await audit('field_force.shop.location_update', {
      actorUserId: req.user.id,
      detail: { customer_id: id, latitude: check.latitude, longitude: check.longitude, verified },
    });

    res.json({
      data: {
        id,
        latitude: check.latitude,
        longitude: check.longitude,
        address,
        location_verified: Boolean(verified),
        location_source: source,
        location_updated_at: now,
        area_id: currentAreaId,
        current_area_matches_polygon: currentAreaValid,
        matched_areas: match.matchedAreas,
        suggested_area: match.suggestedArea,
        has_overlap_conflict: match.hasConflict,
      },
    });
  } catch (e) { next(e); }
});

router.post('/shops/auto-match', requirePerm(...MANAGE_PERMS), async (req, res, next) => {
  try {
    const apply = Boolean((req.body || {}).apply);
    const [areas] = await pool.query('SELECT id, name, code, color, boundary_geojson, is_active FROM booker_areas WHERE COALESCE(is_active, 1) = 1');
    const parsedAreas = areas
      .map((a) => ({ ...a, boundary_geojson: parseJsonSafe(a.boundary_geojson, null) }))
      .filter((a) => a.boundary_geojson);

    const [shops] = await pool.query(
      `SELECT c.id, c.name, c.latitude, c.longitude, bas.area_id
       FROM customers c
       LEFT JOIN booker_area_shops bas ON bas.customer_id = c.id
       WHERE c.latitude IS NOT NULL AND c.longitude IS NOT NULL
         AND ${APPROVED_SHOP_SQL}`
    );

    const matched = [];
    const conflicts = [];
    const unmatched = [];
    let appliedCount = 0;

    for (const s of shops) {
      const m = matchPointToAreas(Number(s.longitude), Number(s.latitude), parsedAreas);
      if (m.hasConflict) {
        conflicts.push({ customer_id: s.id, name: s.name, matched_areas: m.matchedAreas });
      } else if (m.suggestedArea) {
        matched.push({ customer_id: s.id, name: s.name, current_area_id: s.area_id || null, suggested_area: m.suggestedArea });
        if (apply && !s.area_id) {
          await pool.query(
            'INSERT INTO booker_area_shops (area_id, customer_id, assigned_by_user_id) VALUES (?, ?, ?)',
            [m.suggestedArea.id, s.id, req.user.id]
          );
          appliedCount++;
        }
      } else {
        unmatched.push({ customer_id: s.id, name: s.name });
      }
    }

    res.json({
      applied_count: appliedCount,
      matched_count: matched.length,
      conflict_count: conflicts.length,
      unmatched_count: unmatched.length,
      conflicts,
      matched,
    });
  } catch (e) { next(e); }
});

// ---- Booker Assignments --------------------------------------------------

router.get('/assignments', requirePerm(...VIEW_PERMS), async (req, res, next) => {
  try {
    const [bookers] = await pool.query(
      `SELECT DISTINCT u.id, u.name, u.email, u.status
       FROM users u
       JOIN model_has_roles mhr ON mhr.model_id = u.id AND mhr.model_type IN ('App\\\\Models\\\\User', 'AppModelsUser')
       JOIN roles r ON r.id = mhr.role_id AND r.name = 'Booker'
       ORDER BY u.name ASC`
    );
    const territories = await listTerritoriesFull();
    const [assignments] = await pool.query(
      `SELECT baa.*, u.name AS booker_name, u.email AS booker_email,
              ba.name AS area_name, ba.code AS area_code, ba.color AS area_color
       FROM booker_area_assignments baa
       JOIN users u ON u.id = baa.booker_user_id
       JOIN booker_areas ba ON ba.id = baa.area_id
       ORDER BY ba.name ASC, u.name ASC`
    );

    const assignedAreaIds = new Set(assignments.filter((a) => a.is_active !== 0).map((a) => Number(a.area_id)));
    const assignedBookerIds = new Set(assignments.filter((a) => a.is_active !== 0).map((a) => Number(a.booker_user_id)));

    const areaAssignCounts = new Map();
    for (const a of assignments) {
      if (a.is_active === 0) continue;
      areaAssignCounts.set(Number(a.area_id), (areaAssignCounts.get(Number(a.area_id)) || 0) + 1);
    }

    const unassignedTerritories = territories.filter((t) => !assignedAreaIds.has(Number(t.id)));
    const unassignedBookers = bookers.filter((b) => !assignedBookerIds.has(Number(b.id)));
    const multiBookerTerritories = territories.filter((t) => (areaAssignCounts.get(Number(t.id)) || 0) > 1);

    res.json(serialize({
      bookers,
      territories,
      assignments: assignments.map((a) => ({
        ...a,
        booking_days: parseJsonSafe(a.booking_days, []),
        is_active: a.is_active === undefined ? true : Boolean(a.is_active),
      })),
      summary: {
        unassigned_territories: unassignedTerritories,
        unassigned_bookers: unassignedBookers,
        multi_booker_territories: multiBookerTerritories,
      },
    }));
  } catch (e) { next(e); }
});

router.post('/assignments', requirePerm(...MANAGE_PERMS), async (req, res, next) => {
  try {
    const b = req.body || {};
    const areaId = Number(b.area_id);
    const bookerUserId = Number(b.booker_user_id);
    if (!areaId || !bookerUserId) return res.status(422).json({ message: 'Territory and booker are required.' });

    const [area] = await pool.query('SELECT id FROM booker_areas WHERE id = ? LIMIT 1', [areaId]);
    if (!area.length) return res.status(404).json({ message: 'Territory not found.' });
    const [user] = await pool.query('SELECT id FROM users WHERE id = ? LIMIT 1', [bookerUserId]);
    if (!user.length) return res.status(404).json({ message: 'Booker not found.' });

    const bookingDays = Array.isArray(b.booking_days) ? JSON.stringify(b.booking_days) : null;
    const effectiveFrom = b.effective_from ? String(b.effective_from).slice(0, 10) : null;
    const effectiveTo = b.effective_to ? String(b.effective_to).slice(0, 10) : null;
    const isActive = b.is_active === undefined ? 1 : (b.is_active ? 1 : 0);

    let ins;
    try {
      [ins] = await pool.query(
        `INSERT INTO booker_area_assignments
           (area_id, booker_user_id, booking_days, effective_from, effective_to, is_active, assigned_by_user_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [areaId, bookerUserId, bookingDays, effectiveFrom, effectiveTo, isActive, req.user.id]
      );
    } catch (e) {
      if (e.code === 'ER_DUP_ENTRY' || /UNIQUE constraint failed/i.test(e.message)) {
        return res.status(422).json({ message: 'This booker is already assigned to this territory.' });
      }
      throw e;
    }

    await audit('field_force.assignment.create', {
      actorUserId: req.user.id,
      bookerUserId,
      detail: { assignment_id: ins.insertId, area_id: areaId, effective_from: effectiveFrom, effective_to: effectiveTo },
    });
    res.status(201).json({ data: { id: ins.insertId, area_id: areaId, booker_user_id: bookerUserId, is_active: Boolean(isActive) } });
  } catch (e) { next(e); }
});

router.put('/assignments/:id', requirePerm(...MANAGE_PERMS), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const [rows] = await pool.query('SELECT * FROM booker_area_assignments WHERE id = ? LIMIT 1', [id]);
    if (!rows.length) return res.status(404).json({ message: 'Assignment not found.' });
    const existing = rows[0];
    const b = req.body || {};

    const bookingDays = b.booking_days !== undefined ? JSON.stringify(b.booking_days || []) : existing.booking_days;
    const effectiveFrom = b.effective_from !== undefined ? (b.effective_from ? String(b.effective_from).slice(0, 10) : null) : existing.effective_from;
    const effectiveTo = b.effective_to !== undefined ? (b.effective_to ? String(b.effective_to).slice(0, 10) : null) : existing.effective_to;
    const isActive = b.is_active !== undefined ? (b.is_active ? 1 : 0) : (existing.is_active ?? 1);

    await pool.query(
      `UPDATE booker_area_assignments
       SET booking_days = ?, effective_from = ?, effective_to = ?, is_active = ?, updated_at = ?
       WHERE id = ?`,
      [bookingDays, effectiveFrom, effectiveTo, isActive, formatUtcDatetime(), id]
    );
    await audit('field_force.assignment.update', { actorUserId: req.user.id, bookerUserId: existing.booker_user_id, detail: { assignment_id: id, isActive } });
    res.json({ message: 'Assignment updated.' });
  } catch (e) { next(e); }
});

router.delete('/assignments/:id', requirePerm(...MANAGE_PERMS), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const [rows] = await pool.query('SELECT * FROM booker_area_assignments WHERE id = ? LIMIT 1', [id]);
    if (!rows.length) return res.status(404).json({ message: 'Assignment not found.' });
    await pool.query('DELETE FROM booker_area_assignments WHERE id = ?', [id]);
    await audit('field_force.assignment.delete', { actorUserId: req.user.id, bookerUserId: rows[0].booker_user_id, detail: { assignment_id: id, area_id: rows[0].area_id } });
    res.json({ message: 'Assignment removed.' });
  } catch (e) { next(e); }
});

// ---- Historical Tracking & Visits ----------------------------------------

router.get('/history/sessions', requirePerm('field_force.tracking.view', ...VIEW_PERMS), async (req, res, next) => {
  try {
    const { perPage, page, offset } = pageParams(req, 20, 100);
    const where = ['1=1'];
    const params = [];
    if (req.query.booker_user_id) {
      where.push('s.booker_user_id = ?');
      params.push(Number(req.query.booker_user_id));
    }
    if (req.query.date) {
      const d = String(req.query.date).slice(0, 10);
      where.push('s.started_at >= ? AND s.started_at <= ?');
      params.push(`${d} 00:00:00`, `${d} 23:59:59`);
    }
    if (req.query.status) {
      where.push('s.status = ?');
      params.push(String(req.query.status));
    }
    const whereSql = where.join(' AND ');
    const [[cnt]] = await pool.query(`SELECT COUNT(*) AS n FROM booker_tracking_sessions s WHERE ${whereSql}`, params);
    const [rows] = await pool.query(
      `SELECT s.*, u.name AS booker_name
       FROM booker_tracking_sessions s
       JOIN users u ON u.id = s.booker_user_id
       WHERE ${whereSql}
       ORDER BY s.started_at DESC
       LIMIT ? OFFSET ?`,
      [...params, perPage, offset]
    );
    res.json(paginate(req, Number(cnt.n), rows, perPage, page));
  } catch (e) { next(e); }
});

router.get('/history/sessions/:id/points', requirePerm('field_force.tracking.view', ...VIEW_PERMS), async (req, res, next) => {
  try {
    const sessionId = Number(req.params.id);
    const [sessions] = await pool.query(
      `SELECT s.*, u.name AS booker_name
       FROM booker_tracking_sessions s
       JOIN users u ON u.id = s.booker_user_id
       WHERE s.id = ? LIMIT 1`,
      [sessionId]
    );
    if (!sessions.length) return res.status(404).json({ message: 'Tracking session not found.' });

    const { perPage, page, offset } = pageParams(req, 500, 1000);
    const [[cnt]] = await pool.query('SELECT COUNT(*) AS n FROM booker_location_points WHERE session_id = ?', [sessionId]);
    const [points] = await pool.query(
      `SELECT id, latitude, longitude, accuracy, speed, heading, sequence_no, captured_at, received_at
       FROM booker_location_points
       WHERE session_id = ?
       ORDER BY captured_at ASC, id ASC
       LIMIT ? OFFSET ?`,
      [sessionId, perPage, offset]
    );
    const [visits] = await pool.query(
      `SELECT v.*, c.name AS shop_name, c.address AS shop_address, ba.name AS area_name
       FROM booker_shop_visits v
       JOIN customers c ON c.id = v.customer_id
       LEFT JOIN booker_areas ba ON ba.id = v.area_id
       WHERE v.session_id = ?
       ORDER BY v.arrived_at ASC`,
      [sessionId]
    );

    res.json({
      session: sessions[0],
      visits,
      ...paginate(req, Number(cnt.n), points.map((p) => ({
        ...p,
        latitude: Number(p.latitude),
        longitude: Number(p.longitude),
        accuracy: p.accuracy !== null ? Number(p.accuracy) : null,
        speed: p.speed !== null ? Number(p.speed) : null,
        heading: p.heading !== null ? Number(p.heading) : null,
      })), perPage, page),
    });
  } catch (e) { next(e); }
});

router.get('/visits', requirePerm(...VIEW_PERMS), async (req, res, next) => {
  try {
    const { perPage, page, offset } = pageParams(req, 25, 100);
    const where = ['1=1'];
    const params = [];
    if (req.query.booker_user_id) {
      where.push('v.booker_user_id = ?');
      params.push(Number(req.query.booker_user_id));
    }
    if (req.query.customer_id) {
      where.push('v.customer_id = ?');
      params.push(Number(req.query.customer_id));
    }
    if (req.query.area_id) {
      where.push('v.area_id = ?');
      params.push(Number(req.query.area_id));
    }
    if (req.query.status) {
      where.push('v.status = ?');
      params.push(String(req.query.status));
    }
    if (req.query.date_from) {
      where.push('v.arrived_at >= ?');
      params.push(`${String(req.query.date_from).slice(0, 10)} 00:00:00`);
    }
    if (req.query.date_to) {
      where.push('v.arrived_at <= ?');
      params.push(`${String(req.query.date_to).slice(0, 10)} 23:59:59`);
    }
    const whereSql = where.join(' AND ');
    const [[cnt]] = await pool.query(`SELECT COUNT(*) AS n FROM booker_shop_visits v WHERE ${whereSql}`, params);
    const [rows] = await pool.query(
      `SELECT v.*, u.name AS booker_name, c.name AS shop_name, c.address AS shop_address,
              ba.name AS area_name, o.reference AS order_reference, o.estimated_total AS order_total
       FROM booker_shop_visits v
       JOIN users u ON u.id = v.booker_user_id
       JOIN customers c ON c.id = v.customer_id
       LEFT JOIN booker_areas ba ON ba.id = v.area_id
       LEFT JOIN order_requests o ON o.id = v.order_request_id
       WHERE ${whereSql}
       ORDER BY v.arrived_at DESC
       LIMIT ? OFFSET ?`,
      [...params, perPage, offset]
    );
    res.json(paginate(req, Number(cnt.n), rows, perPage, page));
  } catch (e) { next(e); }
});

module.exports = router;
