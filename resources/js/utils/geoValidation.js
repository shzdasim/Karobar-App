// Client-side WGS84 GeoJSON validation helpers (mirrors server/src/services/geo.js)

function pointsEqual(a, b) {
  return Math.abs(a[0] - b[0]) < 1e-9 && Math.abs(a[1] - b[1]) < 1e-9;
}

function ccw(p1, p2, p3) {
  return (p3[1] - p1[1]) * (p2[0] - p1[0]) > (p2[1] - p1[1]) * (p3[0] - p1[0]);
}

function segmentsIntersect(a1, a2, b1, b2) {
  if (pointsEqual(a1, b1) || pointsEqual(a1, b2) || pointsEqual(a2, b1) || pointsEqual(a2, b2)) {
    return false;
  }
  return ccw(a1, b1, b2) !== ccw(a2, b1, b2) && ccw(a1, a2, b1) !== ccw(a1, a2, b2);
}

export function hasSelfIntersection(ring) {
  const segCount = ring.length - 1;
  if (segCount < 3) return true;
  for (let i = 0; i < segCount; i++) {
    for (let j = i + 2; j < segCount; j++) {
      if (i === 0 && j === segCount - 1) continue;
      if (segmentsIntersect(ring[i], ring[i + 1], ring[j], ring[j + 1])) {
        return true;
      }
    }
  }
  return false;
}

export function validatePolygonFeature(feature) {
  if (!feature || !feature.geometry) return { valid: false, error: 'Draw a polygon on the map first.' };
  const geom = feature.geometry;
  if (geom.type !== 'Polygon' && geom.type !== 'MultiPolygon') {
    return { valid: false, error: 'Only Polygon or MultiPolygon boundaries are supported.' };
  }
  const polygons = geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates;
  for (const poly of polygons) {
    for (const ring of poly) {
      if (!Array.isArray(ring) || ring.length < 4) {
        return { valid: false, error: 'Polygon must have at least 3 distinct vertices.' };
      }
      if (!pointsEqual(ring[0], ring[ring.length - 1])) {
        return { valid: false, error: 'Polygon ring must be closed.' };
      }
      if (hasSelfIntersection(ring)) {
        return { valid: false, error: 'Polygon edges cannot self-intersect.' };
      }
    }
  }
  return { valid: true };
}
