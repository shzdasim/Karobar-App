import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/foundation.dart' show TargetPlatform, defaultTargetPlatform, kIsWeb;
import 'package:geolocator/geolocator.dart';
import 'package:uuid/uuid.dart';

import '../config/map_config.dart';
import '../models.dart';
import '../utils/test_environment.dart';
import 'api_contract.dart';
import 'booker_api_client.dart';
import 'booker_http.dart';
import 'sync_store.dart';

/// Location provider abstraction so tests can drive [TrackingService]
/// without platform GPS bindings, while production uses `Geolocator`.
abstract class LocationProvider {
  Future<bool> isLocationServiceEnabled();
  Future<LocationPermission> checkPermission();
  Future<LocationPermission> requestPermission();
  Future<Position> getCurrentPosition();
  Stream<Position> getPositionStream({required bool activeForeground});
}

class GeolocatorLocationProvider implements LocationProvider {
  @override
  Future<bool> isLocationServiceEnabled() =>
      Geolocator.isLocationServiceEnabled();

  @override
  Future<LocationPermission> checkPermission() => Geolocator.checkPermission();

  @override
  Future<LocationPermission> requestPermission() =>
      Geolocator.requestPermission();

  @override
  Future<Position> getCurrentPosition() => Geolocator.getCurrentPosition(
        locationSettings: const LocationSettings(
          accuracy: LocationAccuracy.high,
          timeLimit: Duration(seconds: 20),
        ),
      );

  @override
  Stream<Position> getPositionStream({required bool activeForeground}) {
    if (!kIsWeb && defaultTargetPlatform == TargetPlatform.android) {
      return Geolocator.getPositionStream(
        locationSettings: AndroidSettings(
          accuracy: LocationAccuracy.high,
          distanceFilter: 15,
          intervalDuration: const Duration(seconds: 20),
          foregroundNotificationConfig: activeForeground
              ? const ForegroundNotificationConfig(
                  notificationTitle: 'Karobar-App Work Session Active',
                  notificationText:
                      'Sharing your work location during the active session.',
                  notificationChannelName: 'Karobar Field Tracking',
                  enableWakeLock: true,
                  setOngoing: true,
                )
              : null,
        ),
      );
    }
    return Geolocator.getPositionStream(
      locationSettings: const LocationSettings(
        accuracy: LocationAccuracy.high,
        distanceFilter: 15,
      ),
    );
  }
}

/// Manages the booker's working session, Android foreground location stream,
/// heartbeat, and durable offline GPS queue.
///
/// Strictly tracks ONLY while an explicit server-confirmed [TrackingSession]
/// is active. Never fabricates coordinates or creates artificial movement.
class TrackingService {
  TrackingService({
    required this.api,
    required this.store,
    LocationProvider? locationProvider,
    this.onStateChanged,
    this.onSessionRevoked,
  }) : _location = locationProvider ?? GeolocatorLocationProvider();

  final BookerApiClient api;
  final SyncStore store;
  final LocationProvider _location;
  final void Function()? onStateChanged;
  final Future<void> Function()? onSessionRevoked;

  static const _uuid = Uuid();
  static const int maxBatchSize = 500;
  static const Duration _movingMinInterval = Duration(seconds: 15);
  static const Duration _stationaryHeartbeatInterval = Duration(minutes: 3);

  TrackingSession? _session;
  final List<TrackingPoint> _queue = [];
  final List<TrackingPoint> _sessionRoute = [];

  Position? _lastPosition;
  DateTime? _lastRecordedAt;
  DateTime? _lastUploadAt;
  String? _lastSyncError;
  String _gpsStatus = 'Idle';
  bool _starting = false;
  bool _stopping = false;
  bool _flushing = false;
  int _sequenceNo = 0;
  int _backoffAttempts = 0;

  StreamSubscription<Position>? _positionSub;
  Timer? _heartbeatTimer;
  Timer? _backoffTimer;

  TrackingSession? get session => _session;
  bool get isWorking => _session != null && _session!.isActive;
  bool get isStarting => _starting;
  bool get isStopping => _stopping;
  Position? get lastPosition => _lastPosition;
  double? get lastAccuracy => _lastPosition?.accuracy ?? _session?.lastAccuracy;
  bool get isPoorAccuracy =>
      lastAccuracy != null &&
      lastAccuracy! > MapConfig.poorAccuracyThresholdMeters;
  int get pendingCount => _queue.length;
  DateTime? get lastUploadAt => _lastUploadAt;
  String? get lastSyncError => _lastSyncError;
  String get gpsStatus => _gpsStatus;
  List<TrackingPoint> get sessionRoute => List.unmodifiable(_sessionRoute);

  void _notify() => onStateChanged?.call();

  /// Restores persisted session + durable GPS queue across app restarts.
  Future<void> restore() async {
    _session = await store.loadTrackingSession();
    final savedQueue = await store.loadTrackingQueue();
    _queue
      ..clear()
      ..addAll(savedQueue);
    for (final p in _queue) {
      if ((p.sequenceNo ?? 0) > _sequenceNo) {
        _sequenceNo = p.sequenceNo!;
      }
    }
    if (isWorking && !isFlutterTest) {
      _gpsStatus = 'Restoring tracking…';
      await _beginLocationCollection();
      unawaited(flushQueue());
    } else if (_queue.isNotEmpty) {
      _gpsStatus = 'Pending GPS sync';
    }
    _notify();
  }

  /// Checks/requests location permissions and returns a user-friendly
  /// error message if unavailable, or `null` when ready.
  Future<String?> ensureLocationReady() async {
    final serviceEnabled = await _location.isLocationServiceEnabled();
    if (!serviceEnabled) {
      _gpsStatus = 'GPS off';
      _notify();
      return 'Location services are turned off on this device. Turn on GPS '
          'and try again.';
    }
    var permission = await _location.checkPermission();
    if (permission == LocationPermission.denied) {
      permission = await _location.requestPermission();
    }
    if (permission == LocationPermission.denied ||
        permission == LocationPermission.deniedForever) {
      _gpsStatus = 'Permission denied';
      _notify();
      return 'Location permission is required to start a working session.';
    }
    return null;
  }

  /// Starts a working session:
  /// 1. Validates GPS service + permissions
  /// 2. Obtains a real device fix
  /// 3. Calls `POST /api/booker/tracking/sessions/start`
  /// 4. Stores server-confirmed session ID before starting background stream
  Future<TrackingSession> startWorking({String? notes}) async {
    if (_starting) {
      throw BookerHttpFailure(
        BookerErrorCodes.validationFailed,
        'Starting working session already in progress.',
      );
    }
    _starting = true;
    _lastSyncError = null;
    _gpsStatus = 'Checking GPS…';
    _notify();

    try {
      final permissionError = await ensureLocationReady();
      if (permissionError != null) {
        throw BookerHttpFailure(
          BookerErrorCodes.validationFailed,
          permissionError,
        );
      }
      _gpsStatus = 'Acquiring GPS fix…';
      _notify();

      final pos = await _location.getCurrentPosition();
      _lastPosition = pos;

      final started = await api.startTrackingSession(
        latitude: pos.latitude,
        longitude: pos.longitude,
        notes: notes,
      );
      _session = started.session;
      _sequenceNo = _session!.pointsCount;
      _sessionRoute.clear();
      await store.saveTrackingSession(_session);

      await _enqueuePosition(pos, sessionId: _session!.id);
      await _beginLocationCollection();
      unawaited(flushQueue());
      return _session!;
    } catch (e) {
      if (_session == null) {
        _gpsStatus = 'Idle';
      }
      rethrow;
    } finally {
      _starting = false;
      _notify();
    }
  }

  /// Ends the active working session:
  /// 1. Stops GPS collection and timers
  /// 2. Attempts to flush pending GPS points
  /// 3. Calls `POST /api/booker/tracking/sessions/stop`
  /// 4. Clears active session (preserving any unsynced points if offline)
  Future<void> endWorking() async {
    if (_stopping || _session == null) return;
    _stopping = true;
    _gpsStatus = 'Stopping…';
    _notify();

    final activeSession = _session!;
    await _stopLocationCollection();

    Position? endPos = _lastPosition;
    try {
      endPos ??= await _location.getCurrentPosition();
    } catch (_) {
      // Keep last known position if fresh fix fails at end of day.
    }

    try {
      await flushQueue();
    } catch (_) {
      // Unsynced points remain safely in tracking_queue.json.
    }

    try {
      await api.stopTrackingSession(
        sessionId: activeSession.id,
        latitude: endPos?.latitude,
        longitude: endPos?.longitude,
      );
      _session = null;
      await store.saveTrackingSession(null);
      _gpsStatus = _queue.isEmpty ? 'Completed' : 'Completed · sync pending';
      _lastSyncError = null;
    } on BookerHttpFailure catch (e) {
      if (e.code == BookerErrorCodes.notFound) {
        // Already stopped server-side.
        _session = null;
        await store.saveTrackingSession(null);
        _gpsStatus = 'Completed';
      } else if (e.code == BookerErrorCodes.sessionExpired) {
        _session = null;
        await store.saveTrackingSession(null);
        await onSessionRevoked?.call();
        rethrow;
      } else {
        _lastSyncError = e.message;
        _gpsStatus = 'Stop pending sync';
        rethrow;
      }
    } finally {
      _stopping = false;
      _notify();
    }
  }

  Future<void> _beginLocationCollection() async {
    await _positionSub?.cancel();
    _heartbeatTimer?.cancel();

    _gpsStatus = 'Active';
    _positionSub = _location
        .getPositionStream(activeForeground: true)
        .listen(
      (pos) => unawaited(_handlePositionUpdate(pos)),
      onError: (_) {
        _gpsStatus = 'GPS signal lost';
        _notify();
      },
    );

    _heartbeatTimer = Timer.periodic(
      _stationaryHeartbeatInterval,
      (_) => unawaited(_sendHeartbeatAndFlush()),
    );
    _notify();
  }

  Future<void> _stopLocationCollection() async {
    await _positionSub?.cancel();
    _positionSub = null;
    _heartbeatTimer?.cancel();
    _heartbeatTimer = null;
    _backoffTimer?.cancel();
    _backoffTimer = null;
  }

  Future<void> _handlePositionUpdate(Position pos) async {
    if (!isWorking) return;
    _lastPosition = pos;
    _gpsStatus = pos.accuracy > MapConfig.poorAccuracyThresholdMeters
        ? 'Low GPS accuracy (${pos.accuracy.round()} m)'
        : 'Active';

    final now = DateTime.now().toUtc();
    if (_lastRecordedAt != null &&
        now.difference(_lastRecordedAt!) < _movingMinInterval) {
      _notify();
      return;
    }
    await _enqueuePosition(pos, sessionId: _session!.id);
    unawaited(flushQueue());
  }

  Future<void> _enqueuePosition(Position pos, {required int sessionId}) async {
    _sequenceNo++;
    final capturedAt = DateTime.now().toUtc().toIso8601String();
    final point = TrackingPoint(
      clientEventId: _uuid.v4(),
      sessionId: sessionId,
      latitude: pos.latitude,
      longitude: pos.longitude,
      accuracy: pos.accuracy,
      speed: pos.speed.isFinite && pos.speed >= 0 ? pos.speed : null,
      heading: pos.heading.isFinite && pos.heading >= 0 ? pos.heading : null,
      sequenceNo: _sequenceNo,
      capturedAt: capturedAt,
      poorAccuracy: pos.accuracy > MapConfig.poorAccuracyThresholdMeters,
    );
    _lastRecordedAt = DateTime.now().toUtc();
    _queue.add(point);
    _sessionRoute.add(point);
    await store.saveTrackingQueue(_queue);
    _notify();
  }

  Future<void> _sendHeartbeatAndFlush() async {
    if (!isWorking) return;
    try {
      await api.heartbeatTrackingSession(_session!.id);
    } on BookerHttpFailure catch (e) {
      if (e.code == BookerErrorCodes.sessionExpired) {
        await _handleRemoteSessionTermination(revoked: true);
        return;
      }
      if (e.code == BookerErrorCodes.notFound) {
        await _handleRemoteSessionTermination(revoked: false);
        return;
      }
    } catch (_) {}
    await flushQueue();
  }

  Future<void> _handleRemoteSessionTermination({required bool revoked}) async {
    await _stopLocationCollection();
    _session = null;
    await store.saveTrackingSession(null);
    _gpsStatus = 'Ended by server';
    _notify();
    if (revoked) {
      await onSessionRevoked?.call();
    }
  }

  /// Flushes queued GPS points in batches of up to 500, preserving any
  /// unconfirmed points on failure and scheduling exponential backoff.
  Future<void> flushQueue() async {
    if (_flushing || _queue.isEmpty) return;
    _flushing = true;
    try {
      while (_queue.isNotEmpty) {
        final targetSessionId = _queue.first.sessionId;
        final batch = _queue
            .where((p) => p.sessionId == targetSessionId)
            .take(maxBatchSize)
            .toList();
        if (batch.isEmpty) break;

        final res = await api.submitTrackingPointsBatch(
          sessionId: targetSessionId,
          points: batch,
        );
        final rejectedIds = res.rejected
            .map((r) => r['client_event_id']?.toString())
            .whereType<String>()
            .toSet();
        final confirmedIds = batch
            .map((p) => p.clientEventId)
            .where((id) => !rejectedIds.contains(id))
            .toSet();
        _queue.removeWhere((p) => confirmedIds.contains(p.clientEventId));
        // Drop permanently invalid rejected points so they don't wedge the queue.
        if (rejectedIds.isNotEmpty) {
          _queue.removeWhere((p) => rejectedIds.contains(p.clientEventId));
        }
        await store.saveTrackingQueue(_queue);
        _lastUploadAt = DateTime.now();
        _lastSyncError = null;
        _backoffAttempts = 0;
        _notify();
      }
    } on BookerHttpFailure catch (e) {
      if (e.code == BookerErrorCodes.sessionExpired) {
        await _handleRemoteSessionTermination(revoked: true);
        return;
      }
      if (e.status == 403 || e.code == BookerErrorCodes.notFound) {
        // Session ended on server; keep queue until resolved or cleared.
        _lastSyncError = e.message;
        await _stopLocationCollection();
        _session = null;
        await store.saveTrackingSession(null);
        _notify();
        return;
      }
      _lastSyncError = e.message;
      _scheduleBackoff();
      _notify();
    } catch (e) {
      _lastSyncError = 'GPS sync paused — will retry automatically.';
      _scheduleBackoff();
      _notify();
    } finally {
      _flushing = false;
    }
  }

  void _scheduleBackoff() {
    _backoffTimer?.cancel();
    _backoffAttempts = math.min(_backoffAttempts + 1, 5);
    final seconds = math.min(15 * math.pow(2, _backoffAttempts - 1).toInt(), 300);
    _backoffTimer = Timer(Duration(seconds: seconds), () {
      if (_queue.isNotEmpty) {
        unawaited(flushQueue());
      }
    });
  }

  /// Refreshes the booker's own route points for the active session.
  Future<List<TrackingPoint>> fetchSessionRoute(int sessionId) async {
    final page = await api.fetchTrackingPoints(sessionId: sessionId);
    _sessionRoute
      ..clear()
      ..addAll(page.items);
    _notify();
    return sessionRoute;
  }

  Future<void> dispose() async {
    await _stopLocationCollection();
  }
}
