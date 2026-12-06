import 'dart:convert';

import 'package:material_ui/material_ui.dart';
import 'package:maplibre_gl/maplibre_gl.dart';

import '../config/map_config.dart';
import '../models.dart';
import '../utils/test_environment.dart';

/// Centralized MapLibre GL + OpenFreeMap Liberty map widget.
///
/// Renders territory GeoJSON polygons, shop markers (visited / active check-in /
/// unvisited / selected), current GPS marker + accuracy circle, and recorded
/// route polyline. Gracefully falls back to a lightweight test representation
/// under `flutter test` where platform views are unavailable.
class KarobarMapView extends StatefulWidget {
  const KarobarMapView({
    super.key,
    this.shops = const [],
    this.territories = const [],
    this.routePoints = const [],
    this.visitedShopIds = const {},
    this.activeVisitShopId,
    this.selectedShopId,
    this.currentLat,
    this.currentLng,
    this.currentAccuracyMeters,
    this.pinnedLat,
    this.pinnedLng,
    this.initialLat,
    this.initialLng,
    this.initialZoom = MapConfig.defaultZoom,
    this.onShopTap,
    this.onMapTap,
    this.showControls = true,
  });

  final List<Shop> shops;
  final List<TrackingTerritory> territories;
  final List<TrackingPoint> routePoints;
  final Set<String> visitedShopIds;
  final String? activeVisitShopId;
  final String? selectedShopId;
  final double? currentLat;
  final double? currentLng;
  final double? currentAccuracyMeters;
  final double? pinnedLat;
  final double? pinnedLng;
  final double? initialLat;
  final double? initialLng;
  final double initialZoom;
  final void Function(Shop shop)? onShopTap;
  final void Function(double lat, double lng)? onMapTap;
  final bool showControls;

  @override
  State<KarobarMapView> createState() => _KarobarMapViewState();
}

class _KarobarMapViewState extends State<KarobarMapView> {
  MapLibreMapController? _controller;
  bool _styleLoaded = false;
  final Map<String, Shop> _circleShopMap = {};

  @override
  void didUpdateWidget(covariant KarobarMapView oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (_styleLoaded && _controller != null) {
      _syncOverlays();
    }
  }

  @override
  void dispose() {
    _controller = null;
    super.dispose();
  }

  LatLng _initialTarget() {
    if (widget.initialLat != null && widget.initialLng != null) {
      return LatLng(widget.initialLat!, widget.initialLng!);
    }
    if (widget.currentLat != null && widget.currentLng != null) {
      return LatLng(widget.currentLat!, widget.currentLng!);
    }
    final located = widget.shops.where((s) => s.hasLocation).toList();
    if (located.isNotEmpty) {
      return LatLng(located.first.latitude!, located.first.longitude!);
    }
    return const LatLng(MapConfig.defaultLatitude, MapConfig.defaultLongitude);
  }

  Future<void> _onStyleLoaded() async {
    _styleLoaded = true;
    await _syncOverlays();
    await _fitInitialBounds();
  }

  Future<void> _syncOverlays() async {
    final c = _controller;
    if (c == null || !_styleLoaded) return;

    await c.clearFills();
    await c.clearLines();
    await c.clearCircles();
    _circleShopMap.clear();

    // 1. Territory GeoJSON boundaries
    for (final t in widget.territories) {
      final geo = t.boundaryGeoJson;
      if (geo == null) continue;
      final rings = _extractPolygonRings(geo);
      for (final ring in rings) {
        if (ring.length < 3) continue;
        await c.addFill(
          FillOptions(
            geometry: [ring],
            fillColor: t.color,
            fillOpacity: 0.16,
            fillOutlineColor: t.color,
          ),
        );
        await c.addLine(
          LineOptions(
            geometry: ring,
            lineColor: t.color,
            lineWidth: 2.0,
            lineOpacity: 0.85,
          ),
        );
      }
    }

    // 2. Recorded GPS route polyline
    if (widget.routePoints.length >= 2) {
      final lineCoords = widget.routePoints
          .map((p) => LatLng(p.latitude, p.longitude))
          .toList();
      await c.addLine(
        LineOptions(
          geometry: lineCoords,
          lineColor: '#0F766E',
          lineWidth: 3.5,
          lineOpacity: 0.85,
        ),
      );
    }

    // 3. Current GPS position + accuracy ring
    if (widget.currentLat != null && widget.currentLng != null) {
      final pos = LatLng(widget.currentLat!, widget.currentLng!);
      await c.addCircle(
        CircleOptions(
          geometry: pos,
          circleRadius: 20,
          circleColor: '#2563EB',
          circleOpacity: 0.15,
          circleStrokeWidth: 1.5,
          circleStrokeColor: '#2563EB',
        ),
      );
      await c.addCircle(
        CircleOptions(
          geometry: pos,
          circleRadius: 7,
          circleColor: '#2563EB',
          circleStrokeWidth: 2,
          circleStrokeColor: '#FFFFFF',
        ),
      );
    }

    // 4. Shop markers (visited / active / unvisited / selected)
    for (final shop in widget.shops) {
      if (!shop.hasLocation) continue;
      final isSelected = shop.id == widget.selectedShopId;
      final isActiveVisit = shop.id == widget.activeVisitShopId;
      final isVisited = widget.visitedShopIds.contains(shop.id);
      final color = isSelected
          ? '#D97706'
          : isActiveVisit
              ? '#2563EB'
              : isVisited
                  ? '#15803D'
                  : '#0F766E';
      final circle = await c.addCircle(
        CircleOptions(
          geometry: LatLng(shop.latitude!, shop.longitude!),
          circleRadius: isSelected ? 11 : 8,
          circleColor: color,
          circleStrokeWidth: 2.5,
          circleStrokeColor: '#FFFFFF',
        ),
      );
      _circleShopMap[circle.id] = shop;
    }

    // 5. Manual pin marker (e.g. Add Shop location picker)
    if (widget.pinnedLat != null && widget.pinnedLng != null) {
      await c.addCircle(
        CircleOptions(
          geometry: LatLng(widget.pinnedLat!, widget.pinnedLng!),
          circleRadius: 10,
          circleColor: '#DC2626',
          circleStrokeWidth: 2.5,
          circleStrokeColor: '#FFFFFF',
        ),
      );
    }
  }

  List<List<LatLng>> _extractPolygonRings(Map<String, dynamic> geo) {
    final result = <List<LatLng>>[];
    final type = geo['type']?.toString();
    if (type == 'FeatureCollection') {
      final features = geo['features'];
      if (features is List) {
        for (final f in features) {
          if (f is Map<String, dynamic>) {
            result.addAll(_extractPolygonRings(f));
          }
        }
      }
      return result;
    }
    if (type == 'Feature') {
      final geom = geo['geometry'];
      if (geom is Map<String, dynamic>) {
        return _extractPolygonRings(geom);
      }
      return result;
    }
    final coords = geo['coordinates'];
    if (type == 'Polygon' && coords is List && coords.isNotEmpty) {
      final ring = _parseRing(coords.first);
      if (ring.isNotEmpty) result.add(ring);
    } else if (type == 'MultiPolygon' && coords is List) {
      for (final poly in coords) {
        if (poly is List && poly.isNotEmpty) {
          final ring = _parseRing(poly.first);
          if (ring.isNotEmpty) result.add(ring);
        }
      }
    }
    return result;
  }

  List<LatLng> _parseRing(dynamic rawRing) {
    if (rawRing is! List) return const [];
    final out = <LatLng>[];
    for (final pt in rawRing) {
      if (pt is List && pt.length >= 2) {
        final lng = (pt[0] as num?)?.toDouble();
        final lat = (pt[1] as num?)?.toDouble();
        if (lat != null && lng != null) {
          out.add(LatLng(lat, lng));
        }
      }
    }
    return out;
  }

  Future<void> _fitInitialBounds() async {
    final points = <LatLng>[
      for (final s in widget.shops)
        if (s.hasLocation) LatLng(s.latitude!, s.longitude!),
      for (final p in widget.routePoints) LatLng(p.latitude, p.longitude),
      if (widget.currentLat != null && widget.currentLng != null)
        LatLng(widget.currentLat!, widget.currentLng!),
    ];
    if (points.length >= 2) {
      await _fitPoints(points);
    }
  }

  Future<void> _fitPoints(List<LatLng> points) async {
    final c = _controller;
    if (c == null || points.isEmpty) return;
    if (points.length == 1) {
      await c.animateCamera(CameraUpdate.newLatLngZoom(points.first, 15));
      return;
    }
    var minLat = points.first.latitude;
    var maxLat = points.first.latitude;
    var minLng = points.first.longitude;
    var maxLng = points.first.longitude;
    for (final p in points) {
      if (p.latitude < minLat) minLat = p.latitude;
      if (p.latitude > maxLat) maxLat = p.latitude;
      if (p.longitude < minLng) minLng = p.longitude;
      if (p.longitude > maxLng) maxLng = p.longitude;
    }
    await c.animateCamera(
      CameraUpdate.newLatLngBounds(
        LatLngBounds(
          southwest: LatLng(minLat, minLng),
          northeast: LatLng(maxLat, maxLng),
        ),
        left: 48,
        top: 48,
        right: 48,
        bottom: 48,
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final target = _initialTarget();
    return Stack(
      children: [
        if (isFlutterTest)
          _TestMapPlaceholder(
            shops: widget.shops,
            territories: widget.territories,
            routePoints: widget.routePoints,
            pinnedLat: widget.pinnedLat,
            pinnedLng: widget.pinnedLng,
            onShopTap: widget.onShopTap,
            onMapTap: widget.onMapTap,
          )
        else
          MapLibreMap(
            styleString: MapConfig.defaultStyleUrl,
            initialCameraPosition: CameraPosition(
              target: target,
              zoom: widget.initialZoom,
            ),
            onMapCreated: (controller) {
              _controller = controller;
              controller.onCircleTapped.add((circle) {
                final shop = _circleShopMap[circle.id];
                if (shop != null) widget.onShopTap?.call(shop);
              });
            },
            onStyleLoadedCallback: _onStyleLoaded,
            onMapClick: (point, latLng) {
              widget.onMapTap?.call(latLng.latitude, latLng.longitude);
            },
            attributionButtonPosition: AttributionButtonPosition.bottomLeft,
          ),
        if (widget.showControls)
          Positioned(
            right: 12,
            top: 12,
            child: Column(
              children: [
                if (widget.currentLat != null && widget.currentLng != null)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 8),
                    child: FloatingActionButton.small(
                      heroTag: 'map_center_me',
                      tooltip: 'Center on my location',
                      onPressed: () {
                        _controller?.animateCamera(
                          CameraUpdate.newLatLngZoom(
                            LatLng(widget.currentLat!, widget.currentLng!),
                            15.5,
                          ),
                        );
                      },
                      child: const Icon(Icons.my_location),
                    ),
                  ),
                FloatingActionButton.small(
                  heroTag: 'map_zoom_in',
                  tooltip: 'Zoom in',
                  onPressed: () =>
                      _controller?.animateCamera(CameraUpdate.zoomIn()),
                  child: const Icon(Icons.add),
                ),
                const SizedBox(height: 6),
                FloatingActionButton.small(
                  heroTag: 'map_zoom_out',
                  tooltip: 'Zoom out',
                  onPressed: () =>
                      _controller?.animateCamera(CameraUpdate.zoomOut()),
                  child: const Icon(Icons.remove),
                ),
                const SizedBox(height: 6),
                FloatingActionButton.small(
                  heroTag: 'map_fit_all',
                  tooltip: 'Show all shops & areas',
                  onPressed: _fitInitialBounds,
                  child: const Icon(Icons.fit_screen),
                ),
              ],
            ),
          ),
        Positioned(
          right: 8,
          bottom: 8,
          child: Container(
            padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 3),
            decoration: BoxDecoration(
              color: Colors.white.withValues(alpha: 0.85),
              borderRadius: BorderRadius.circular(4),
            ),
            child: Text(
              jsonDecode('{"a":"${MapConfig.attributionText}"}')['a'] as String,
              style: const TextStyle(fontSize: 10, color: Colors.black87),
            ),
          ),
        ),
      ],
    );
  }
}

class _TestMapPlaceholder extends StatelessWidget {
  const _TestMapPlaceholder({
    required this.shops,
    required this.territories,
    required this.routePoints,
    this.pinnedLat,
    this.pinnedLng,
    this.onShopTap,
    this.onMapTap,
  });

  final List<Shop> shops;
  final List<TrackingTerritory> territories;
  final List<TrackingPoint> routePoints;
  final double? pinnedLat;
  final double? pinnedLng;
  final void Function(Shop shop)? onShopTap;
  final void Function(double lat, double lng)? onMapTap;

  @override
  Widget build(BuildContext context) {
    final located = shops.where((s) => s.hasLocation).toList();
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: onMapTap == null ? null : () => onMapTap!(33.6844, 73.0479),
      child: Container(
        color: const Color(0xFFE5ECE9),
        child: Center(
          child: Wrap(
            spacing: 8,
            runSpacing: 8,
            alignment: WrapAlignment.center,
            children: [
              if (pinnedLat != null && pinnedLng != null)
                const Icon(Icons.location_on, color: Colors.red, size: 36),
              for (final s in located)
                ActionChip(
                  avatar: const Icon(Icons.location_on, size: 16),
                  label: Text(s.name),
                  onPressed: () => onShopTap?.call(s),
                ),
            ],
          ),
        ),
      ),
    );
  }
}
