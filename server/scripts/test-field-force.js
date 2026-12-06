// Integration & unit tests for Field Force geo utilities, API auth, and endpoints.
const assert = require('assert');
const geo = require('../src/services/geo');
const { computeTrackingStatus } = require('../src/services/fieldForceSettings');

// 1. Coordinate validation
assert.strictEqual(geo.validateCoordinates(31.5204, 74.3587).valid, true);
assert.strictEqual(geo.validateCoordinates(91, 74.3587).valid, false);
assert.strictEqual(geo.validateCoordinates(31.5204, 181).valid, false);
assert.strictEqual(geo.validateCoordinates('abc', 74.3587).valid, false);

// 2. Haversine distance (~0m for identical points, ~111km per degree lat)
assert.strictEqual(Math.round(geo.haversineMeters(31.5, 74.3, 31.5, 74.3)), 0);
const d1deg = geo.haversineMeters(31.0, 74.0, 32.0, 74.0);
assert(d1deg > 110000 && d1deg < 112000, `Expected ~111km, got ${d1deg}`);

// 3. Polygon validation (valid, unclosed, self-intersecting)
const validPoly = {
  type: 'Feature',
  geometry: {
    type: 'Polygon',
    coordinates: [[[74.30, 31.50], [74.40, 31.50], [74.40, 31.60], [74.30, 31.60], [74.30, 31.50]]],
  },
};
assert.strictEqual(geo.validatePolygonGeoJSON(validPoly).valid, true);

const unclosedPoly = {
  type: 'Polygon',
  coordinates: [[[74.30, 31.50], [74.40, 31.50], [74.40, 31.60], [74.30, 31.60]]],
};
assert.strictEqual(geo.validatePolygonGeoJSON(unclosedPoly).valid, false);

const bowtiePoly = {
  type: 'Polygon',
  coordinates: [[[74.30, 31.50], [74.40, 31.60], [74.40, 31.50], [74.30, 31.60], [74.30, 31.50]]],
};
assert.strictEqual(geo.validatePolygonGeoJSON(bowtiePoly).valid, false);

// 4. Point-in-polygon & overlap conflict detection
const areaA = { id: 1, name: 'Zone A', is_active: 1, boundary_geojson: validPoly };
const areaB = {
  id: 2,
  name: 'Zone B',
  is_active: 1,
  boundary_geojson: {
    type: 'Polygon',
    coordinates: [[[74.35, 31.50], [74.45, 31.50], [74.45, 31.60], [74.35, 31.60], [74.35, 31.50]]],
  },
};
const mSingle = geo.matchPointToAreas(74.32, 31.55, [areaA, areaB]);
assert.strictEqual(mSingle.hasConflict, false);
assert.strictEqual(mSingle.suggestedArea.id, 1);

const mConflict = geo.matchPointToAreas(74.37, 31.55, [areaA, areaB]);
assert.strictEqual(mConflict.hasConflict, true);
assert.strictEqual(mConflict.suggestedArea, null);
assert.strictEqual(mConflict.matchedAreas.length, 2);

const mOutside = geo.matchPointToAreas(74.10, 31.10, [areaA, areaB]);
assert.strictEqual(mOutside.matchedAreas.length, 0);

// 5. Tracking status threshold calculation
const cfg = { live_threshold_sec: 120, delayed_threshold_sec: 600, offline_threshold_sec: 1800 };
const now = Date.UTC(2026, 11, 6, 12, 0, 0);
assert.strictEqual(
  computeTrackingStatus({ status: 'active', last_latitude: 31.5, last_longitude: 74.3, last_location_at: '2026-12-06 11:59:00' }, cfg, now),
  'live'
);
assert.strictEqual(
  computeTrackingStatus({ status: 'active', last_latitude: 31.5, last_longitude: 74.3, last_location_at: '2026-12-06 11:55:00' }, cfg, now),
  'delayed'
);
assert.strictEqual(
  computeTrackingStatus({ status: 'active', last_latitude: 31.5, last_longitude: 74.3, last_location_at: '2026-12-06 11:30:00' }, cfg, now),
  'offline'
);
assert.strictEqual(computeTrackingStatus(null, cfg, now), 'unavailable');

console.log('ALL GEO & TRACKING STATUS TESTS PASSED');
