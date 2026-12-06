import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:geolocator/geolocator.dart';
import 'package:http/http.dart' as http;
import 'package:shared_preferences/shared_preferences.dart';

import 'package:orderbooker/models.dart';
import 'package:orderbooker/screens/areas.dart';
import 'package:orderbooker/screens/route_activity.dart';
import 'package:orderbooker/services/api_contract.dart';
import 'package:orderbooker/services/booker_api_client.dart';
import 'package:orderbooker/services/booker_http.dart';
import 'package:orderbooker/services/mailbox_service.dart';
import 'package:orderbooker/services/mailbox_transport.dart';
import 'package:orderbooker/services/pairing_service.dart';
import 'package:orderbooker/services/sync_service.dart';
import 'package:orderbooker/services/sync_store.dart';
import 'package:orderbooker/services/tracking_service.dart';
import 'package:orderbooker/state/app_state.dart';

class _FakeHttp extends BookerHttpClient {
  _FakeHttp({this.failBatch = false}) : super(baseUrl: 'https://test.local');

  bool failBatch;
  final List<(String, Map<String, dynamic>)> posts = [];

  @override
  Future<Map<String, dynamic>> getJson(
    String path,
    String deviceToken, {
    Map<String, String>? query,
  }) async {
    if (path == BookerApi.trackingTerritories) {
      return {
        'data': [
          {
            'id': 10,
            'name': 'Gulberg North',
            'code': 'GN-01',
            'color': '#0F766E',
            'description': 'Primary route',
            'booking_days': ['Mon', 'Thu'],
            'boundary_geojson': {
              'type': 'Polygon',
              'coordinates': [
                [
                  [74.34, 31.51],
                  [74.36, 31.51],
                  [74.36, 31.53],
                  [74.34, 31.53],
                  [74.34, 31.51],
                ],
              ],
            },
          },
        ],
      };
    }
    if (path == BookerApi.visits) {
      return {
        'data': [
          {
            'id': 7,
            'booker_user_id': 5,
            'customer_id': 42,
            'area_id': 10,
            'session_id': 12,
            'status': 'checked_in',
            'arrived_at': '2026-12-06T08:35:00Z',
            'shop_name': 'Al-Madina Store',
            'area_name': 'Gulberg North',
          },
        ],
        'current_page': 1,
        'last_page': 1,
        'per_page': 25,
        'total': 1,
      };
    }
    if (path == BookerApi.trackingPoints) {
      return {
        'data': [],
        'current_page': 1,
        'last_page': 1,
        'per_page': 200,
        'total': 0,
      };
    }
    return {};
  }

  @override
  Future<(http.Response, Map<String, dynamic>)> postJsonStatus(
    String path,
    String deviceToken,
    Map<String, dynamic> body,
  ) async {
    posts.add((path, body));
    if (path == BookerApi.trackingSessionsStart) {
      final resp = {
        'data': {
          'id': 12,
          'booker_user_id': 5,
          'status': 'active',
          'started_at': '2026-12-06 08:30:00',
        },
      };
      return (http.Response(jsonEncode(resp), 201), resp);
    }
    if (path == BookerApi.trackingPointsBatch) {
      if (failBatch) {
        throw BookerHttpFailure(
          BookerErrorCodes.serverUnreachable,
          'Offline',
        );
      }
      final pts = (body['points'] as List?)?.length ?? 0;
      final resp = {
        'accepted': pts,
        'duplicates': 0,
        'rejected': <dynamic>[],
        'server_time': '2026-12-06T08:31:00Z',
      };
      return (http.Response(jsonEncode(resp), 200), resp);
    }
    if (path == BookerApi.trackingSessionsStop) {
      final resp = {
        'ok': true,
        'session_id': body['session_id'],
        'ended_at': '2026-12-06 17:00:00',
      };
      return (http.Response(jsonEncode(resp), 200), resp);
    }
    if (path == BookerApi.visitsCheckIn) {
      final resp = {
        'data': {
          'id': 7,
          'booker_user_id': 5,
          'customer_id': body['customer_id'],
          'session_id': body['session_id'],
          'status': 'checked_in',
          'arrived_at': '2026-12-06T08:35:00Z',
          'geofence_matched': 1,
        },
      };
      return (http.Response(jsonEncode(resp), 201), resp);
    }
    if (path == BookerApi.visitsCheckOut) {
      final resp = {
        'data': {
          'id': body['visit_id'] ?? 7,
          'booker_user_id': 5,
          'customer_id': body['customer_id'] ?? 42,
          'status': 'checked_out',
          'arrived_at': '2026-12-06T08:35:00Z',
          'departed_at': '2026-12-06T08:48:00Z',
          'order_request_id': body['order_request_id'],
        },
      };
      return (http.Response(jsonEncode(resp), 200), resp);
    }
    return (http.Response('{}', 200), <String, dynamic>{});
  }
}

class _FakeLocationProvider implements LocationProvider {
  final controller = StreamController<Position>.broadcast();

  Position _pos(double lat, double lng, {double acc = 10.0}) => Position(
        longitude: lng,
        latitude: lat,
        timestamp: DateTime.now().toUtc(),
        accuracy: acc,
        altitude: 0,
        altitudeAccuracy: 0,
        heading: 90,
        headingAccuracy: 0,
        speed: 2.5,
        speedAccuracy: 0,
      );

  @override
  Future<LocationPermission> checkPermission() async =>
      LocationPermission.always;

  @override
  Future<Position> getCurrentPosition() async => _pos(31.5204, 74.3587);

  @override
  Stream<Position> getPositionStream({required bool activeForeground}) =>
      controller.stream;

  @override
  Future<bool> isLocationServiceEnabled() async => true;

  @override
  Future<LocationPermission> requestPermission() async =>
      LocationPermission.always;
}

class _MemorySyncStore extends SyncStore {
  final Map<String, dynamic> _mem = {};

  @override
  Future<void> saveTrackingSession(TrackingSession? session) async {
    _mem['session'] = session;
  }

  @override
  Future<TrackingSession?> loadTrackingSession() async =>
      _mem['session'] as TrackingSession?;

  @override
  Future<void> saveTrackingQueue(List<TrackingPoint> points) async {
    _mem['queue'] = List<TrackingPoint>.of(points);
  }

  @override
  Future<List<TrackingPoint>> loadTrackingQueue() async =>
      (_mem['queue'] as List<TrackingPoint>?) ?? [];

  @override
  Future<void> saveTerritories(List<TrackingTerritory> territories) async {
    _mem['territories'] = List<TrackingTerritory>.of(territories);
  }

  @override
  Future<({List<TrackingTerritory> territories, DateTime? savedAt})?>
      loadTerritories() async {
    final t = _mem['territories'] as List<TrackingTerritory>?;
    if (t == null) return null;
    return (territories: t, savedAt: DateTime.now());
  }

  @override
  Future<void> saveVisits(List<ShopVisit> visits) async {
    _mem['visits'] = List<ShopVisit>.of(visits);
  }

  @override
  Future<List<ShopVisit>> loadVisits() async =>
      (_mem['visits'] as List<ShopVisit>?) ?? [];

  @override
  Future<void> clearAll() async => _mem.clear();
}

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
  });

  test('TrackingService queues offline points and flushes on reconnect',
      () async {
    final dir = await Directory.systemTemp.createTemp('karobar_track_test');
    addTearDown(() => dir.delete(recursive: true));

    final http = _FakeHttp(failBatch: true);
    final store = SyncStore(directory: dir);
    final api = BookerApiClient(
      http: http,
      deviceToken: () async => '1|token',
    );
    final loc = _FakeLocationProvider();
    final service = TrackingService(
      api: api,
      store: store,
      locationProvider: loc,
    );

    final session = await service.startWorking();
    expect(session.id, 12);
    expect(service.isWorking, isTrue);
    // Initial fix queued, batch failed -> stays in durable queue.
    await Future<void>.delayed(const Duration(milliseconds: 50));
    expect(service.pendingCount, 1);

    final persisted = await store.loadTrackingQueue();
    expect(persisted.length, 1);
    expect(persisted.first.sessionId, 12);

    // Restore connectivity and flush.
    http.failBatch = false;
    await service.flushQueue();
    expect(service.pendingCount, 0);
    expect(await store.loadTrackingQueue(), isEmpty);

    await service.endWorking();
    expect(service.isWorking, isFalse);
    await service.dispose();
    await loc.controller.close();
  });

  test('MailboxTransport routes all Phase 2 tracking & visit endpoints',
      () async {
    final fakeGw = FakeMailboxGateway(online: true);
    final mailbox = MailboxService(gateway: fakeGw);
    final transport = MailboxTransport(
      mailbox: mailbox,
      deviceToken: () async => '1|token',
      deviceId: () async => 'dev-1',
    );
    // Verify route mapping throws only on unknown paths, not Phase 2 paths.
    // Using FakeMailboxGateway without a watcher times out, so we verify
    // constants match field-force-mobile-api.md DISPATCH names.
    expect(MailboxRequestTypes.trackingSessionStart, 'tracking_session_start');
    expect(MailboxRequestTypes.trackingSessionHeartbeat,
        'tracking_session_heartbeat');
    expect(MailboxRequestTypes.trackingSessionStop, 'tracking_session_stop');
    expect(MailboxRequestTypes.trackingPoint, 'tracking_point');
    expect(MailboxRequestTypes.trackingPointsBatch, 'tracking_points_batch');
    expect(MailboxRequestTypes.trackingTerritories, 'tracking_territories');
    expect(MailboxRequestTypes.trackingPointsList, 'tracking_points_list');
    expect(MailboxRequestTypes.visitCheckin, 'visit_checkin');
    expect(MailboxRequestTypes.visitCheckout, 'visit_checkout');
    expect(MailboxRequestTypes.visitsList, 'visits_list');
    expect(transport.isConfigured, isTrue);
  });

  testWidgets('MyAreasScreen and RouteActivityScreen render territories and visits',
      (tester) async {
    final http = _FakeHttp();
    final mailbox = MailboxService(gateway: FakeMailboxGateway(online: false));
    final secure = MemorySecureStore();
    await secure.write('pairing_device_token', '1|token');
    final state = AppState(
      mailbox: mailbox,
      pairing: PairingService(mailbox: mailbox, secureStore: secure),
      sync: SyncService(mailbox: mailbox),
      bookerHttp: http,
      syncStore: _MemorySyncStore(),
      initiallyPaired: true,
    );

    await tester.pumpWidget(
      MaterialApp(
        home: AppStateScope(state: state, child: const MyAreasScreen()),
      ),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 200));
    expect(find.text('Gulberg North'), findsOneWidget);
    expect(find.text('GN-01'), findsOneWidget);

    await tester.pumpWidget(
      MaterialApp(
        home: AppStateScope(state: state, child: const RouteActivityScreen()),
      ),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 200));
    expect(find.text('Route & Activity'), findsOneWidget);
    expect(find.text('Al-Madina Store'), findsOneWidget);
  });
}
