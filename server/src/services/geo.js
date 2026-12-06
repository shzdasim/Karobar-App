// Pure-JS WGS84 geospatial utilities (no PostGIS or native GIS dependency).
// Supports coordinate validation, Haversine distance, GeoJSON Polygon /
// MultiPolygon validation (closed rings, coordinate bounds, self-intersection),
// and ray-casting point-in-polygon checks for territory matching.

const EARTH_RADIUS_M = 6371000;

function toRadians(deg) {
  return (deg * Math.PI) / 180;
}

function validateCoordinates(lat, lng) {
  const latNum = Number(lat);
  const lngNum = Number(lng);
  if (!Number.isFinite(latNum) || !Number.isFinite(lngNum)) {
    return { valid: false, error: 'Latitude and longitude must be finite numbers.' };
  }
  if (latNum < -90 || latNum > 90) {
    return { valid: false, error: 'Latitude must be between -90 and 90.' };
  }
  if (lngNum < -180 || lngNum > 180) {
    return { valid: false, error: 'Longitude must be between -180 and 180.' };
  }
  return { valid: true, latitude: Number(latNum.toFixed(7)), longitude: Number(lngNum.toFixed(7)) };
}

function haversineMeters(lat1, lng1, lat2, lng2) {
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_M * c;
}

function pointsEqual(a, b) {
  return Math.abs(a[0] - b[0]) < 1e-9 && Math.abs(a[1] - b[1]) < 1e-9;
}

// Orientation test for 2D segment intersection
function ccw(p1, p2, p3) {
  return (p3[1] - p1[1]) * (p2[0] - p1[0]) > (p2[1] - p1[1]) * (p3[0] - p1[0]);
}

function segmentsIntersect(a1, a2, b1, b2) {
  // Ignore shared endpoints
  if (pointsEqual(a1, b1) || pointsEqual(a1, b2) || pointsEqual(a2, b1) || pointsEqual(a2, b2)) {
    return false;
  }
  return ccw(a1, b1, b2) !== ccw(a2, b1, b2) && ccw(a1, a2, b1) !== ccw(a1, a2, b2);
}

function hasSelfIntersection(ring) {
  // Ring has N points where ring[0] == ring[N-1], so N-1 segments
  const segCount = ring.length - 1;
  if (segCount < 3) return true;
  for (let i = 0; i < segCount; i++) {
    const a1 = ring[i];
    const a2 = ring[i + 1];
    for (let j = i + 2; j < segCount; j++) {
      // Skip adjacent closing segment (first and last)
      if (i === 0 && j === segCount - 1) continue;
      const b1 = ring[j];
      const b2 = ring[j + 1];
      if (segmentsIntersect(a1, a2, b1, b2)) {
        return true;
      }
    }
  }
  return false;
}

function validateRing(ring, ringIndex) {
  if (!Array.isArray(ring) || ring.length < 4) {
    return `Ring ${ringIndex} must have at least 4 positions (closed polygon).`;
  }
  for (let i = 0; i < ring.length; i++) {
    const pt = ring[i];
    if (!Array.isArray(pt) || pt.length < 2) {
      return `Ring ${ringIndex} position ${i} must be [longitude, latitude].`;
    }
    const lng = Number(pt[0]);
    const lat = Number(pt[1]);
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) {
      return `Ring ${ringIndex} position ${i} has non-numeric coordinates.`;
    }
    if (lng < -180 || lng > 180 || lat < -90 || lat > 90) {
      return `Ring ${ringIndex} position ${i} is out of WGS84 bounds.`;
    }
  }
  if (!pointsEqual(ring[0], ring[ring.length - 1])) {
    return `Ring ${ringIndex} is not closed (first and last position must match).`;
  }
  if (hasSelfIntersection(ring)) {
    return `Ring ${ringIndex} has self-intersecting edges.`;
  }
  return null;
}

function extractGeometry(input) {
  if (!input) return null;
  let obj = input;
  if (typeof obj === 'string') {
    try {
      obj = JSON.parse(obj);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object') return null;
  if (obj.type === 'Feature') return obj.geometry || null;
  if (obj.type === 'FeatureCollection' && Array.isArray(obj.features) && obj.features.length > 0) {
    return obj.features[0].geometry || null;
  }
  return obj;
}

function validatePolygonGeoJSON(input) {
  if (input === null || input === undefined || input === '') {
    return { valid: true, geojson: null };
  }
  const geom = extractGeometry(input);
  if (!geom || !['Polygon', 'MultiPolygon'].includes(geom.type)) {
    return { valid: false, error: 'Boundary must be a GeoJSON Polygon or MultiPolygon.' };
  }
  if (!Array.isArray(geom.coordinates) || geom.coordinates.length === 0) {
    return { valid: false, error: 'Boundary coordinates are empty.' };
  }

  const polygons = geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates;
  for (let p = 0; p < polygons.length; p++) {
    const poly = polygons[p];
    if (!Array.isArray(poly) || poly.length === 0) {
      return { valid: false, error: `Polygon ${p} has no rings.` };
    }
    for (let r = 0; r < poly.length; r++) {
      const err = validateRing(poly[r], r);
      if (err) return { valid: false, error: err };
    }
  }

  return {
    valid: true,
    geojson: {
      type: 'Feature',
      properties: {},
      geometry: {
        type: geom.type,
        coordinates: geom.coordinates,
      },
    },
  };
}

function pointInRing(lng, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = Number(ring[i][0]);
    const yi = Number(ring[i][1]);
    const xj = Number(ring[j][0]);
    const yj = Number(ring[j][1]);

    const intersect =
      yi > lat !== yj > lat &&
      lng < ((xj - xi) * (lat - yi)) / (yj - yi + 0.0) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function pointInPolygonRings(lng, lat, rings) {
  if (!Array.isArray(rings) || rings.length === 0) return false;
  if (!pointInRing(lng, lat, rings[0])) return false;
  // Exclude holes
  for (let i = 1; i < rings.length; i++) {
    if (pointInRing(lng, lat, rings[i])) return false;
  }
  return true;
}

function pointInGeoJSON(lng, lat, geojsonInput) {
  const geom = extractGeometry(geojsonInput);
  if (!geom) return false;
  if (geom.type === 'Polygon') {
    return pointInPolygonRings(lng, lat, geom.coordinates);
  }
  if (geom.type === 'MultiPolygon') {
    return geom.coordinates.some((poly) => pointInPolygonRings(lng, lat, poly));
  }
  return false;
}

function matchPointToAreas(lng, lat, areas) {
  const matchedAreas = [];
  for (const area of areas) {
    if (!area.is_active && area.is_active !== undefined) continue;
    if (!area.boundary_geojson) continue;
    if (pointInGeoJSON(lng, lat, area.boundary_geojson)) {
      matchedAreas.push({ id: area.id, name: area.name, code: area.code || null, color: area.color || '#0F766E' });
    }
  }
  return {
    matchedAreas,
    suggestedArea: matchedAreas.length === 1 ? matchedAreas[0] : null,
    hasConflict: matchedAreas.length > 1,
  };
}

module.exports = {
  validateCoordinates,
  haversineMeters,
  validatePolygonGeoJSON,
  pointInGeoJSON,
  matchPointToAreas,
};
