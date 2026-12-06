// Keyless map tests (Correction 2, 2026-12-05): the shops map and
// the Add Shop location picker are OpenStreetMap via flutter_map —
// no API key, no account, no billing. These tests prove the map
// renders from real saved coordinates with no key anywhere: one
// marker per located shop, the empty state with none, marker tap
// opening the shop preview, and the Add Shop picker placing a pin
// from a map tap. Tile images are served by a fake HTTP override
// (a 1x1 PNG) so the tests never touch the network.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:orderbooker/models.dart';
import 'package:orderbooker/screens/more.dart';
import 'package:orderbooker/screens/shops.dart';
import 'package:orderbooker/services/mailbox_service.dart';
import 'package:orderbooker/services/pairing_service.dart';
import 'package:orderbooker/services/sync_service.dart';
import 'package:orderbooker/services/sync_store.dart';
import 'package:orderbooker/state/app_state.dart';
import 'package:orderbooker/widgets/karobar_map.dart';

/// A 1x1 transparent PNG, served for every tile request so the map
/// renders in tests without network access.
final _transparentPng = base64Decode(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
);

class _FakeTileHttpOverrides extends HttpOverrides {
  @override
  HttpClient createHttpClient(SecurityContext? context) {
    return _FakeTileHttpClient();
  }
}

/// Serves the 1x1 PNG for every request. flutter_map's tile
/// provider fetches through the `http` package, whose IO client
/// calls `openUrl`, sets request headers, then reads the response
/// status/headers/length and streams the body — all of which are
/// covered here. Everything else falls through to [Fake].
class _FakeTileHttpClient extends Fake implements HttpClient {
  @override
  Future<HttpClientRequest> openUrl(String method, Uri url) async =>
      _FakeTileHttpRequest();

  @override
  Future<HttpClientRequest> getUrl(Uri url) async =>
      _FakeTileHttpRequest();

  @override
  void close({bool force = false}) {}
}

class _FakeTileHttpRequest extends Fake implements HttpClientRequest {
  final _headers = _FakeHttpHeaders();

  @override
  HttpHeaders get headers => _headers;

  @override
  Future<HttpClientResponse> close() async => _FakeTileHttpResponse();
}

class _FakeHttpHeaders extends Fake implements HttpHeaders {
  final _values = <String, List<String>>{};

  @override
  void set(String name, Object value, {bool preserveHeaderCase = false}) {
    _values[name.toLowerCase()] = [value.toString()];
  }

  @override
  void forEach(void Function(String name, List<String> values) action) {
    _values.forEach(action);
  }
}

class _FakeTileHttpResponse extends Fake implements HttpClientResponse {
  @override
  int get statusCode => HttpStatus.ok;

  @override
  int get contentLength => _transparentPng.length;

  @override
  HttpClientResponseCompressionState get compressionState =>
      HttpClientResponseCompressionState.notCompressed;

  @override
  HttpHeaders get headers => _FakeHttpHeaders();

  @override
  StreamSubscription<List<int>> listen(
    void Function(List<int> event)? onData, {
    Function? onError,
    void Function()? onDone,
    bool? cancelOnError,
  }) {
    return Stream<List<int>>.value(_transparentPng).listen(
      onData,
      onError: onError,
      onDone: onDone,
      cancelOnError: cancelOnError,
    );
  }
}

AppState _testAppState() {
  final mailbox = MailboxService(gateway: FakeMailboxGateway(online: false));
  final secure = MemorySecureStore();
  secure.write('pairing_device_token', '1|fixture-device-token');
  final pairing = PairingService(mailbox: mailbox, secureStore: secure);
  return AppState(
    mailbox: mailbox,
    pairing: pairing,
    sync: SyncService(mailbox: mailbox),
  );
}

/// Seeds shops through the real [SyncStore] cache and loads them,
/// exactly like flow_test's fixtures. Real async file IO inside a
/// widget test must run in [WidgetTester.runAsync] — awaiting it
/// directly hangs before the first pump.
Future<AppState> _stateWithShops(
  WidgetTester tester,
  List<Shop> shops,
) async {
  late final AppState seeded;
  await tester.runAsync(() async {
    final dir = await Directory.systemTemp.createTemp('orderbooker-map-test-');
    final store = SyncStore(directory: dir);
    await store.saveShops(shops);
    final state = _testAppState();
    // Rebuild with the seeded store so loadCachedData reads the shops.
    seeded = AppState(
      mailbox: state.mailbox,
      pairing: state.pairing,
      sync: state.sync,
      syncStore: store,
    );
    await seeded.loadCachedData();
  });
  return seeded;
}

const _located1 = Shop(
  id: 'al-madina',
  serverId: 1,
  name: 'Al-Madina Medical Store',
  owner: '',
  phone: '0301-1112233',
  area: 'Saddar',
  distanceKm: 0,
  approved: true,
  status: 'active',
  latitude: 33.6844,
  longitude: 73.0479,
);

const _located2 = Shop(
  id: 'city-pharmacy',
  serverId: 2,
  name: 'City Pharmacy',
  owner: '',
  phone: '0302-4455667',
  area: 'Main Bazaar',
  distanceKm: 0,
  approved: true,
  status: 'active',
  latitude: 33.7000,
  longitude: 73.0600,
);

const _unlocated = Shop(
  id: 'rehman-store',
  serverId: 3,
  name: 'Rehman General Store',
  owner: '',
  phone: '0333-7788990',
  area: 'Chaklala',
  distanceKm: 0,
  approved: true,
  status: 'active',
);

Widget _wrap(AppState state, Widget child) => MaterialApp(
      home: AppStateScope(state: state, child: child),
    );

/// Bounded pumping: `pumpAndSettle` never returns against a live
/// tile layer (tile loads keep scheduling frames), so the map tests
/// advance a few frames instead. Markers and the picker pin render
/// synchronously and do not depend on tiles.
Future<void> _pumpFrames(WidgetTester tester) async {
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 200));
  await tester.pump(const Duration(milliseconds: 200));
}

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    HttpOverrides.global = _FakeTileHttpOverrides();
  });

  tearDown(() {
    HttpOverrides.global = null;
  });

  testWidgets('map renders one marker per located shop, no key needed',
      (tester) async {
    final state = await _stateWithShops(tester, [_located1, _located2, _unlocated]);
    await tester.pumpWidget(_wrap(state, const ShopsMapScreen()));
    await _pumpFrames(tester);
    // Two located shops → two shop markers. The unlocated shop has none.
    expect(find.byIcon(Icons.location_on), findsNWidgets(2));
    // No key-gated state anywhere.
    expect(find.textContaining('no API key'), findsNothing);
    expect(find.textContaining('Map unavailable'), findsNothing);
    // OpenStreetMap attribution is shown (tile usage requirement).
    expect(find.textContaining('OpenStreetMap'), findsWidgets);
  });

  testWidgets('map shows the empty state with no located shops',
      (tester) async {
    final state = await _stateWithShops(tester, [_unlocated]);
    await tester.pumpWidget(_wrap(state, const ShopsMapScreen()));
    await _pumpFrames(tester);
    expect(find.byIcon(Icons.location_on), findsNothing);
    expect(
      find.textContaining('No shops with saved locations yet'),
      findsOneWidget,
    );
  });

  testWidgets('tapping a marker opens the shop preview card',
      (tester) async {
    final state = await _stateWithShops(tester, [_located1, _located2]);
    await tester.pumpWidget(_wrap(state, const ShopsMapScreen()));
    await _pumpFrames(tester);
    await tester.tap(find.byIcon(Icons.location_on).first);
    await _pumpFrames(tester);
    expect(find.text('Al-Madina Medical Store'), findsWidgets);
    expect(find.text('Open Shop'), findsOneWidget);
    expect(find.text('Start Order'), findsOneWidget);
  });

  testWidgets('add shop shows a keyless map picker; tap places the pin',
      (tester) async {
    final state = _testAppState();
    await tester.pumpWidget(_wrap(state, const AddShopScreen()));
    await _pumpFrames(tester);
    // The picker is always shown — no key, no "no map key" fallback.
    expect(find.byType(KarobarMapView), findsOneWidget);
    expect(find.textContaining('No map key'), findsNothing);
    expect(find.byIcon(Icons.location_on), findsNothing);
    // The map sits below the fold in the test viewport; scroll it
    // into view before tapping.
    await tester.ensureVisible(find.byType(KarobarMapView));
    await _pumpFrames(tester);
    await tester.tap(find.byType(KarobarMapView));
    await _pumpFrames(tester);
    // A pin marker appeared and the lat/lng fields filled in.
    expect(find.byIcon(Icons.location_on), findsOneWidget);
    expect(find.textContaining('33.'), findsWidgets);
    expect(find.textContaining('73.'), findsWidgets);
  });

  testWidgets('settings has no map key field', (tester) async {
    final state = _testAppState();
    await tester.pumpWidget(_wrap(state, const SettingsScreen()));
    await _pumpFrames(tester);
    expect(find.textContaining('Google Maps API key'), findsNothing);
    expect(find.textContaining('Save map key'), findsNothing);
    expect(find.textContaining('OpenStreetMap'), findsOneWidget);
  });
}
