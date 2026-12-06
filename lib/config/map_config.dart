/// Centralized MapLibre + OpenFreeMap configuration.
///
/// Keeping style URL, attribution, and default camera settings in one place
/// lets the map provider or style be swapped without touching screen code.
class MapConfig {
  const MapConfig._();

  /// OpenFreeMap Liberty vector style (same geographic presentation as web).
  static const String defaultStyleUrl =
      'https://tiles.openfreemap.org/styles/liberty';

  static const String attributionText =
      '© OpenFreeMap · © OpenMapTiles · © OpenStreetMap contributors';

  static const double defaultLatitude = 31.5204;
  static const double defaultLongitude = 74.3587;
  static const double defaultZoom = 12.0;

  /// Accuracy threshold (meters) above which a GPS fix is flagged as poor.
  static const double poorAccuracyThresholdMeters = 50.0;

  /// Default geofence radius (meters) for shop arrival suggestion when
  /// server settings are not explicitly overridden.
  static const double defaultGeofenceMeters = 150.0;
}
