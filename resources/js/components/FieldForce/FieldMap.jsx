import React, { useEffect, useRef, useState } from 'react';
import * as maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { TerraDraw, TerraDrawPolygonMode, TerraDrawSelectMode } from 'terra-draw';
import { TerraDrawMapLibreGLAdapter } from 'terra-draw-maplibre-gl-adapter';
import { DEFAULT_MAP_CONFIG, ensureMapLibreWorker, resolveMapStyleUrl } from '@/config/mapConfig.js';
import { useTheme } from '@/context/ThemeContext.jsx';

const STATUS_COLORS = {
  live: '#16A34A',
  delayed: '#D97706',
  offline: '#64748B',
  unavailable: '#94A3B8',
};

function checkWebGLSupported() {
  try {
    const canvas = document.createElement('canvas');
    return !!(window.WebGLRenderingContext && (canvas.getContext('webgl2') || canvas.getContext('webgl') || canvas.getContext('experimental-webgl')));
  } catch {
    return false;
  }
}

function buildTerritoriesFeatureCollection(territories = []) {
  return {
    type: 'FeatureCollection',
    features: territories
      .filter((t) => t.boundary_geojson && (t.boundary_geojson.geometry || t.boundary_geojson.type === 'Polygon' || t.boundary_geojson.type === 'MultiPolygon'))
      .map((t) => {
        const geom = t.boundary_geojson.type === 'Feature' ? t.boundary_geojson.geometry : t.boundary_geojson;
        return {
          type: 'Feature',
          id: t.id,
          properties: {
            id: t.id,
            name: t.name,
            code: t.code || '',
            color: t.color || '#0F766E',
          },
          geometry: geom,
        };
      }),
  };
}

function buildRouteFeatureCollection(routePoints = []) {
  if (!routePoints || routePoints.length < 2) {
    return { type: 'FeatureCollection', features: [] };
  }
  return {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        properties: {},
        geometry: {
          type: 'LineString',
          coordinates: routePoints.map((p) => [Number(p.longitude), Number(p.latitude)]),
        },
      },
    ],
  };
}

export default function FieldMap({
  className = 'w-full h-[520px] rounded-xl overflow-hidden',
  settings = null,
  territories = [],
  shops = [],
  bookers = [],
  routePoints = [],
  selectedBookerId = null,
  followBooker = false,
  selectedShopId = null,
  showTerritories = true,
  showShops = true,
  showBookers = true,
  shopPcPin = null, // { lat, lng, label }
  showShopPc = true,
  onSelectShopPc = null,
  onSelectBooker = null,
  onSelectShop = null,
  onMapClick = null,
  draggablePin = null, // { lat, lng, label }
  onDraggablePinChange = null,
  // Terra Draw props (for Territory Management)
  drawEnabled = false,
  drawMode = 'select', // 'polygon' | 'select' | 'static'
  initialDrawGeoJson = null,
  onDrawChange = null,
  focusBounds = null, // [[minLng, minLat], [maxLng, maxLat]] or { lng, lat, zoom }
}) {
  const { isDark } = useTheme();
  const containerRef = useRef(null);
  const mapRef = useRef(null);
  const mapReadyRef = useRef(false);
  const drawRef = useRef(null);
  const bookerMarkersRef = useRef(new Map());
  const shopMarkersRef = useRef(new Map());
  const pinMarkerRef = useRef(null);
  const shopPcMarkerRef = useRef(null);
  const styleUrlRef = useRef(null);
  const [webglError, setWebglError] = useState(null);

  const onMapClickRef = useRef(onMapClick);
  const onSelectBookerRef = useRef(onSelectBooker);
  const onSelectShopRef = useRef(onSelectShop);
  const onSelectShopPcRef = useRef(onSelectShopPc);
  const onDraggablePinChangeRef = useRef(onDraggablePinChange);
  const onDrawChangeRef = useRef(onDrawChange);
  onMapClickRef.current = onMapClick;
  onSelectBookerRef.current = onSelectBooker;
  onSelectShopRef.current = onSelectShop;
  onSelectShopPcRef.current = onSelectShopPc;
  onDraggablePinChangeRef.current = onDraggablePinChange;
  onDrawChangeRef.current = onDrawChange;

  const styleUrl = resolveMapStyleUrl(settings, isDark);

  const ensureLayers = (map) => {
    if (!map.getSource('ff-territories')) {
      map.addSource('ff-territories', {
        type: 'geojson',
        data: buildTerritoriesFeatureCollection(territories),
      });
      map.addLayer({
        id: 'ff-territories-fill',
        type: 'fill',
        source: 'ff-territories',
        paint: {
          'fill-color': ['coalesce', ['get', 'color'], '#0F766E'],
          'fill-opacity': 0.16,
        },
      });
      map.addLayer({
        id: 'ff-territories-line',
        type: 'line',
        source: 'ff-territories',
        paint: {
          'line-color': ['coalesce', ['get', 'color'], '#0F766E'],
          'line-width': 2,
          'line-opacity': 0.85,
        },
      });
      map.addLayer({
        id: 'ff-territories-label',
        type: 'symbol',
        source: 'ff-territories',
        layout: {
          'text-field': ['get', 'name'],
          'text-size': 12,
          'text-anchor': 'center',
        },
        paint: {
          'text-color': isDark ? '#E2E8F0' : '#0F172A',
          'text-halo-color': isDark ? '#0F172A' : '#FFFFFF',
          'text-halo-width': 1.5,
        },
      });
    }

    if (!map.getSource('ff-route')) {
      map.addSource('ff-route', {
        type: 'geojson',
        data: buildRouteFeatureCollection(routePoints),
      });
      map.addLayer({
        id: 'ff-route-line',
        type: 'line',
        source: 'ff-route',
        layout: {
          'line-join': 'round',
          'line-cap': 'round',
        },
        paint: {
          'line-color': '#2563EB',
          'line-width': 4,
          'line-opacity': 0.85,
        },
      });
    }
  };

  // Initialize MapLibre once on mount
  useEffect(() => {
    if (!containerRef.current) return undefined;
    if (!checkWebGLSupported()) {
      setWebglError('WebGL is disabled or unavailable in this browser. Please enable hardware acceleration or use a WebGL-capable browser to view the map.');
      return undefined;
    }

    const center = settings
      ? [Number(settings.default_center_lng ?? DEFAULT_MAP_CONFIG.defaultCenter[0]), Number(settings.default_center_lat ?? DEFAULT_MAP_CONFIG.defaultCenter[1])]
      : DEFAULT_MAP_CONFIG.defaultCenter;
    const zoom = settings ? Number(settings.default_zoom ?? DEFAULT_MAP_CONFIG.defaultZoom) : DEFAULT_MAP_CONFIG.defaultZoom;

    let map;
    try {
      ensureMapLibreWorker();
      styleUrlRef.current = styleUrl;
      map = new maplibregl.Map({
        container: containerRef.current,
        style: styleUrl,
        center,
        zoom,
        minZoom: DEFAULT_MAP_CONFIG.minZoom,
        maxZoom: DEFAULT_MAP_CONFIG.maxZoom,
        attributionControl: true,
      });
      map.addControl(new maplibregl.NavigationControl({ showCompass: true }), 'top-right');
      map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-left');
    } catch (err) {
      setWebglError(err?.message || 'Failed to initialize MapLibre GL.');
      return undefined;
    }

    mapRef.current = map;

    map.on('load', () => {
      mapReadyRef.current = true;
      ensureLayers(map);
    });

    map.on('style.load', () => {
      mapReadyRef.current = true;
      ensureLayers(map);
    });

    map.on('click', (e) => {
      if (onMapClickRef.current) {
        onMapClickRef.current({ lng: Number(e.lngLat.lng.toFixed(7)), lat: Number(e.lngLat.lat.toFixed(7)) });
      }
    });

    map.on('error', (e) => {
      if (e?.error?.message && /webgl/i.test(e.error.message)) {
        setWebglError(e.error.message);
      }
    });

    const resizeObserver = new ResizeObserver(() => {
      if (mapRef.current) {
        try { mapRef.current.resize(); } catch { /* ignore */ }
      }
    });
    resizeObserver.observe(containerRef.current);

    return () => {
      resizeObserver.disconnect();
      if (drawRef.current) {
        try { drawRef.current.stop(); } catch { /* ignore */ }
        drawRef.current = null;
      }
      for (const m of bookerMarkersRef.current.values()) m.remove();
      bookerMarkersRef.current.clear();
      for (const m of shopMarkersRef.current.values()) m.remove();
      shopMarkersRef.current.clear();
      if (pinMarkerRef.current) {
        pinMarkerRef.current.remove();
        pinMarkerRef.current = null;
      }
      if (shopPcMarkerRef.current) {
        shopPcMarkerRef.current.remove();
        shopPcMarkerRef.current = null;
      }
      mapReadyRef.current = false;
      map.remove();
      mapRef.current = null;
    };
  }, []);

  // Update style dynamically if theme or settings style changes
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !styleUrl || styleUrlRef.current === styleUrl) return;
    styleUrlRef.current = styleUrl;
    mapReadyRef.current = false;
    map.setStyle(styleUrl);
  }, [styleUrl]);

  // Update Territory GeoJSON source without reconstructing map
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReadyRef.current) return;
    const src = map.getSource('ff-territories');
    if (src) {
      src.setData(buildTerritoriesFeatureCollection(showTerritories ? territories : []));
    }
  }, [territories, showTerritories]);

  // Update Route GeoJSON source
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReadyRef.current) return;
    const src = map.getSource('ff-route');
    if (src) {
      src.setData(buildRouteFeatureCollection(routePoints));
    }
  }, [routePoints]);

  // Incremental Booker Markers (smoothly updates coordinates without recreating markers)
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const existing = bookerMarkersRef.current;
    const activeIds = new Set();

    if (showBookers) {
      for (const b of bookers) {
        const lat = b.session?.latitude;
        const lng = b.session?.longitude;
        if (lat === null || lat === undefined || lng === null || lng === undefined) continue;
        const id = Number(b.id);
        activeIds.add(id);
        const color = STATUS_COLORS[b.tracking_status] || STATUS_COLORS.unavailable;
        const isSelected = Number(selectedBookerId) === id;

        let entry = existing.get(id);
        if (!entry) {
          const el = document.createElement('button');
          el.type = 'button';
          el.className = 'ff-booker-marker';
          el.style.cssText = 'display:flex;align-items:center;gap:4px;padding:3px 8px;border-radius:9999px;color:#fff;font-size:11px;font-weight:700;box-shadow:0 2px 8px rgba(0,0,0,0.3);border:2px solid #fff;cursor:pointer;white-space:nowrap;transition:transform 0.15s ease;';
          el.addEventListener('click', (ev) => {
            ev.stopPropagation();
            if (onSelectBookerRef.current) onSelectBookerRef.current(id);
          });
          const marker = new maplibregl.Marker({ element: el, anchor: 'center' })
            .setLngLat([Number(lng), Number(lat)])
            .addTo(map);
          entry = marker;
          existing.set(id, entry);
        } else {
          entry.setLngLat([Number(lng), Number(lat)]);
        }

        const el = entry.getElement();
        el.style.backgroundColor = color;
        el.style.transform = isSelected ? 'scale(1.15)' : 'scale(1)';
        el.style.zIndex = isSelected ? '20' : '10';
        const initials = String(b.name || 'B').split(' ').map((w) => w[0]).join('').slice(0, 2).toUpperCase();
        el.textContent = `${initials} · ${b.name?.split(' ')[0] || 'Booker'}`;
        el.title = `${b.name} (${b.tracking_status})`;
      }
    }

    for (const [id, marker] of existing.entries()) {
      if (!activeIds.has(id)) {
        marker.remove();
        existing.delete(id);
      }
    }
  }, [bookers, showBookers, selectedBookerId]);

  // Follow selected booker smoothly
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !followBooker || !selectedBookerId) return;
    const target = bookers.find((b) => Number(b.id) === Number(selectedBookerId));
    if (target?.session?.latitude != null && target?.session?.longitude != null) {
      map.easeTo({
        center: [Number(target.session.longitude), Number(target.session.latitude)],
        duration: 600,
      });
    }
  }, [bookers, followBooker, selectedBookerId]);

  // Incremental Shop Markers
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const existing = shopMarkersRef.current;
    const activeIds = new Set();

    if (showShops) {
      for (const s of shops) {
        if (s.latitude == null || s.longitude == null) continue;
        const id = Number(s.id);
        activeIds.add(id);
        const isSelected = Number(selectedShopId) === id;
        const fill = s.location_verified ? (s.area_color || '#0F766E') : '#F59E0B';

        let marker = existing.get(id);
        if (!marker) {
          const el = document.createElement('button');
          el.type = 'button';
          el.style.cssText = 'width:14px;height:14px;border-radius:9999px;border:2px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,0.35);cursor:pointer;';
          el.addEventListener('click', (ev) => {
            ev.stopPropagation();
            if (onSelectShopRef.current) onSelectShopRef.current(s);
          });
          marker = new maplibregl.Marker({ element: el, anchor: 'center' })
            .setLngLat([Number(s.longitude), Number(s.latitude)])
            .addTo(map);
          existing.set(id, marker);
        } else {
          marker.setLngLat([Number(s.longitude), Number(s.latitude)]);
        }

        const el = marker.getElement();
        el.style.backgroundColor = fill;
        el.style.width = isSelected ? '18px' : '13px';
        el.style.height = isSelected ? '18px' : '13px';
        el.title = `${s.name}${s.area_name ? ` (${s.area_name})` : ''}${s.location_verified ? '' : ' [Unverified]'}`;
      }
    }

    for (const [id, marker] of existing.entries()) {
      if (!activeIds.has(id)) {
        marker.remove();
        existing.delete(id);
      }
    }
  }, [shops, showShops, selectedShopId]);

  // Draggable placement pin (for Shop Locations / Add Shop)
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (!draggablePin || draggablePin.lat == null || draggablePin.lng == null) {
      if (pinMarkerRef.current) {
        pinMarkerRef.current.remove();
        pinMarkerRef.current = null;
      }
      return;
    }

    if (!pinMarkerRef.current) {
      const m = new maplibregl.Marker({ color: '#DC2626', draggable: true })
        .setLngLat([Number(draggablePin.lng), Number(draggablePin.lat)])
        .addTo(map);
      m.on('dragend', () => {
        const ll = m.getLngLat();
        if (onDraggablePinChangeRef.current) {
          onDraggablePinChangeRef.current({ lat: Number(ll.lat.toFixed(7)), lng: Number(ll.lng.toFixed(7)) });
        }
      });
      pinMarkerRef.current = m;
    } else {
      pinMarkerRef.current.setLngLat([Number(draggablePin.lng), Number(draggablePin.lat)]);
    }
  }, [draggablePin]);

  // Shop PC / Base Office location pin (easy to locate on the map)
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (!showShopPc || !shopPcPin || shopPcPin.lat == null || shopPcPin.lng == null) {
      if (shopPcMarkerRef.current) {
        shopPcMarkerRef.current.remove();
        shopPcMarkerRef.current = null;
      }
      return;
    }

    if (!shopPcMarkerRef.current) {
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'ff-shop-pc-marker';
      el.style.cssText = 'display:inline-flex;align-items:center;gap:5px;padding:4px 10px;border-radius:9999px;background:#4F46E5;color:#fff;font-size:11px;font-weight:700;border:2px solid #fff;box-shadow:0 0 0 4px rgba(79,70,229,0.28),0 4px 12px rgba(0,0,0,0.3);cursor:pointer;white-space:nowrap;z-index:25;';
      el.innerHTML = '<span style="width:8px;height:8px;border-radius:9999px;background:#A5B4FC;display:inline-block;"></span><span class="ff-pc-label"></span>';
      el.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (onSelectShopPcRef.current) onSelectShopPcRef.current(shopPcPin);
      });
      shopPcMarkerRef.current = new maplibregl.Marker({ element: el, anchor: 'center' })
        .setLngLat([Number(shopPcPin.lng), Number(shopPcPin.lat)])
        .addTo(map);
    } else {
      shopPcMarkerRef.current.setLngLat([Number(shopPcPin.lng), Number(shopPcPin.lat)]);
    }

    const el = shopPcMarkerRef.current.getElement();
    const labelEl = el.querySelector('.ff-pc-label');
    const text = shopPcPin.label || 'Shop PC';
    if (labelEl) labelEl.textContent = text;
    el.title = `${text} (${shopPcPin.lat}, ${shopPcPin.lng})`;
  }, [shopPcPin, showShopPc]);

  // Focus bounds / point when requested
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !focusBounds) return;
    if (Array.isArray(focusBounds) && focusBounds.length === 2) {
      map.fitBounds(focusBounds, { padding: 48, maxZoom: 15, duration: 500 });
    } else if (focusBounds.lng != null && focusBounds.lat != null) {
      map.easeTo({ center: [Number(focusBounds.lng), Number(focusBounds.lat)], zoom: focusBounds.zoom || 15, duration: 500 });
    }
  }, [focusBounds]);

  // Terra Draw integration for Territory Polygon drawing & editing
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !drawEnabled) {
      if (drawRef.current) {
        try { drawRef.current.stop(); } catch { /* ignore */ }
        drawRef.current = null;
      }
      return undefined;
    }

    const startDraw = () => {
      if (drawRef.current) return;
      const draw = new TerraDraw({
        adapter: new TerraDrawMapLibreGLAdapter({ map }),
        modes: [
          new TerraDrawPolygonMode(),
          new TerraDrawSelectMode({
            flags: {
              polygon: {
                feature: {
                  draggable: true,
                  coordinates: {
                    midpoints: true,
                    draggable: true,
                    deletable: true,
                  },
                },
              },
            },
          }),
        ],
      });
      draw.start();
      draw.setMode(drawMode === 'polygon' ? 'polygon' : 'select');

      if (initialDrawGeoJson) {
        try {
          const geom = initialDrawGeoJson.type === 'Feature' ? initialDrawGeoJson.geometry : initialDrawGeoJson;
          if (geom?.type === 'Polygon') {
            draw.addFeatures([{ type: 'Feature', geometry: geom, properties: { mode: 'polygon' } }]);
          }
        } catch {
          // ignore invalid initial geometry
        }
      }

      draw.on('change', () => {
        if (!onDrawChangeRef.current) return;
        const snapshot = draw.getSnapshot();
        const polygons = snapshot.filter((f) => f.geometry?.type === 'Polygon');
        onDrawChangeRef.current(polygons.length ? polygons[polygons.length - 1] : null);
      });

      drawRef.current = draw;
    };

    if (mapReadyRef.current) {
      startDraw();
    } else {
      map.once('load', startDraw);
    }

    return () => {
      if (drawRef.current) {
        try { drawRef.current.stop(); } catch { /* ignore */ }
        drawRef.current = null;
      }
    };
  }, [drawEnabled, initialDrawGeoJson]);

  // Sync Terra Draw mode
  useEffect(() => {
    if (!drawRef.current) return;
    try {
      drawRef.current.setMode(drawMode === 'polygon' ? 'polygon' : 'select');
    } catch {
      // ignore
    }
  }, [drawMode]);

  if (webglError) {
    return (
      <div className={`${className} flex flex-col items-center justify-center bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 p-6 text-center`}>
        <div className="text-base font-semibold text-slate-800 dark:text-slate-100 mb-2">
          Map Renderer Unavailable
        </div>
        <p className="text-sm text-slate-600 dark:text-slate-400 max-w-md">
          {webglError}
        </p>
      </div>
    );
  }

  return <div ref={containerRef} className={className} />;
}
