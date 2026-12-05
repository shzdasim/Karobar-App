// UI/UX audit regressions (2026-12-05, Malik's feedback): bottom
// action bars must clear the Android gesture navigation bar, screens
// must use proper Material icons, and the fixed greeting /
// duplicate-button / misleading-sync-icon bugs must not come back.
//
// The geometry tests run on a short phone viewport (360x640 logical)
// with a 24dp gesture inset, the worst realistic case: a bottom bar
// padded with a fixed 16dp would end at 624, inside the gesture
// zone (must be <= 616); the helpers below pad 16dp + the inset.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:orderbooker/models.dart';
import 'package:orderbooker/screens/cart.dart';
import 'package:orderbooker/screens/catalogue.dart';
import 'package:orderbooker/screens/home.dart';
import 'package:orderbooker/screens/more.dart';
import 'package:orderbooker/screens/orders.dart';
import 'package:orderbooker/screens/review.dart';
import 'package:orderbooker/screens/shops.dart';
import 'package:orderbooker/state/app_state.dart';
import 'package:orderbooker/theme.dart';
import 'package:orderbooker/widgets/common.dart';

import 'flow_test.dart';

/// A 1x1 transparent PNG, served for every tile request so the map
/// renders in tests without network access (same pattern as
/// map_test.dart).
final _transparentPng = base64Decode(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
);

class _FakeTileHttpOverrides extends HttpOverrides {
  @override
  HttpClient createHttpClient(SecurityContext? context) =>
      _FakeTileHttpClient();
}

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

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
  });

  group('greetingForHour', () {
    test('morning before noon', () {
      expect(greetingForHour(0), 'Good morning');
      expect(greetingForHour(11), 'Good morning');
    });
    test('afternoon', () {
      expect(greetingForHour(12), 'Good afternoon');
      expect(greetingForHour(16), 'Good afternoon');
    });
    test('evening', () {
      expect(greetingForHour(17), 'Good evening');
      expect(greetingForHour(23), 'Good evening');
    });
  });

  group('bottom padding helpers', () {
    testWidgets('bottomActionPadding adds the gesture inset',
        (tester) async {
      late EdgeInsets pad;
      await tester.pumpWidget(
        MediaQuery(
          data: const MediaQueryData(
            viewPadding: EdgeInsets.only(bottom: 24),
          ),
          child: MaterialApp(
            home: Builder(
              builder: (context) {
                pad = bottomActionPadding(context);
                return const SizedBox();
              },
            ),
          ),
        ),
      );
      expect(pad, const EdgeInsets.fromLTRB(16, 16, 16, 40));
    });

    testWidgets('bottomPagePadding adds the gesture inset',
        (tester) async {
      late EdgeInsets pad;
      await tester.pumpWidget(
        MediaQuery(
          data: const MediaQueryData(
            viewPadding: EdgeInsets.only(bottom: 24),
          ),
          child: MaterialApp(
            home: Builder(
              builder: (context) {
                pad = bottomPagePadding(context);
                return const SizedBox();
              },
            ),
          ),
        ),
      );
      expect(pad, const EdgeInsets.fromLTRB(24, 24, 24, 48));
    });
  });

  group('bottom bars clear the gesture bar', () {
    // Short phone viewport with a 24dp gesture inset. A bottom bar
    // padded with a fixed 16dp would end at y=624 — inside the
    // gesture zone. The helpers pad 16dp + the inset, so the bar
    // must end at or above y=616.
    Future<void> pumpScreen(
      WidgetTester tester,
      AppState state,
      Widget screen,
    ) async {
      tester.view.physicalSize = const Size(360, 640);
      tester.view.devicePixelRatio = 1.0;
      tester.view.viewPadding = const FakeViewPadding(bottom: 24);
      addTearDown(tester.view.reset);
      await tester.pumpWidget(
        AppStateScope(
          state: state,
          child: MaterialApp(
            theme: KarobarTheme.light(),
            home: screen,
          ),
        ),
      );
      await tester.pumpAndSettle();
    }

    void expectAboveGestureBar(WidgetTester tester, Finder finder) {
      final rect = tester.getRect(finder);
      expect(
        rect.bottom,
        lessThanOrEqualTo(640 - 24),
        reason: 'bottom bar hides behind the gesture navigation bar',
      );
    }

    Future<AppState> stateWithCart(WidgetTester tester) async {
      final state = (await tester.runAsync(() => testAppStateWithLiveFixtures()))!;
      // After the SyncStore round-trip the fixture shop's local id
      // 'al-madina' is normalised to its server id ('1') — take the
      // shop from the repo instead of hard-coding the pre-save id.
      final shop = state.shopsRepo.shops.first;
      final product = state.catalogueRepo.productById('3116')!;
      state.startOrderFor(shop);
      state.addToCart(product, UnitKind.pack, 2);
      return state;
    }

    testWidgets('cart Review Order button', (tester) async {
      final state = await stateWithCart(tester);
      await pumpScreen(tester, state, const CartScreen());
      expectAboveGestureBar(tester, find.text('Review Order'));
    });

    testWidgets('review Submit button', (tester) async {
      final state = await stateWithCart(tester);
      await pumpScreen(tester, state, const ReviewScreen());
      expectAboveGestureBar(tester, find.text('Submit Order Request'));
    });

    testWidgets('catalogue Review Order button', (tester) async {
      final state = (await tester.runAsync(() => testAppStateWithLiveFixtures()))!;
      // Same normalisation as stateWithCart: the shop id after the
      // cache round-trip is its server id, not 'al-madina'.
      final shopId = state.shopsRepo.shops.first.id;
      await pumpScreen(
        tester,
        state,
        CatalogueScreen(shopId: shopId),
      );
      expectAboveGestureBar(tester, find.text('Review Order'));
    });

    testWidgets('add shop Submit for approval button', (tester) async {
      HttpOverrides.global = _FakeTileHttpOverrides();
      addTearDown(() => HttpOverrides.global = null);
      final state = (await tester.runAsync(() => testAppStateWithLiveFixtures()))!;
      tester.view.physicalSize = const Size(360, 640);
      tester.view.devicePixelRatio = 1.0;
      tester.view.viewPadding = const FakeViewPadding(bottom: 24);
      addTearDown(tester.view.reset);
      await tester.pumpWidget(
        AppStateScope(
          state: state,
          child: MaterialApp(
            theme: KarobarTheme.light(),
            home: const AddShopScreen(),
          ),
        ),
      );
      // Bounded pumping: the map tiles load asynchronously and
      // pumpAndSettle never returns against a live tile layer.
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));
      expectAboveGestureBar(tester, find.text('Submit for approval'));
    });

    testWidgets('confirm submit buttons', (tester) async {
      final state = await stateWithCart(tester);
      await pumpScreen(tester, state, const ConfirmSubmitScreen());
      expectAboveGestureBar(tester, find.text('Confirm & Submit'));
      expectAboveGestureBar(tester, find.text('Go back and edit'));
    });

    testWidgets('result Done button', (tester) async {
      final state = testAppState();
      await pumpScreen(
        tester,
        state,
        const ResultScreen(ref: '', outcome: 'submitted'),
      );
      expectAboveGestureBar(tester, find.text('Done — back to Home'));
    });
  });

  group('icons', () {
    testWidgets('home summary cards and section headers have icons',
        (tester) async {
      final state = (await tester.runAsync(() => testAppStateWithLiveFixtures()))!;
      // Tall viewport: Home is a ListView, so the sections below
      // the fold ('My route', sync card) are only built when they
      // fit on screen.
      tester.view.physicalSize = const Size(360, 1600);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);
      await tester.pumpWidget(
        AppStateScope(
          state: state,
          child: MaterialApp(
            theme: KarobarTheme.light(),
            home: const HomeScreen(),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.byIcon(Icons.edit_outlined), findsOneWidget);
      expect(find.byIcon(Icons.send_outlined), findsOneWidget);
      expect(find.byIcon(Icons.cloud_upload_outlined), findsOneWidget);
      expect(find.byIcon(Icons.history_outlined), findsOneWidget);
      expect(find.byIcon(Icons.receipt_long_outlined), findsWidgets);
      expect(find.byIcon(Icons.route_outlined), findsOneWidget);
    });

    testWidgets('orders tabs have icons', (tester) async {
      final state = testAppState();
      await tester.pumpWidget(
        AppStateScope(
          state: state,
          child: MaterialApp(
            theme: KarobarTheme.light(),
            home: const OrdersScreen(),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.byIcon(Icons.edit_outlined), findsOneWidget);
      expect(find.byIcon(Icons.cloud_upload_outlined), findsOneWidget);
      expect(find.byIcon(Icons.send_outlined), findsOneWidget);
      expect(find.byIcon(Icons.hourglass_empty), findsOneWidget);
      expect(find.byIcon(Icons.check_circle_outline), findsOneWidget);
      expect(find.byIcon(Icons.cancel_outlined), findsOneWidget);
      expect(find.byIcon(Icons.list_outlined), findsOneWidget);
    });

    testWidgets('sync center shows a pending icon when nothing synced',
        (tester) async {
      // Regression: the tiles used to show a success check even
      // with no data synced yet.
      final state = testAppState();
      await tester.pumpWidget(
        AppStateScope(
          state: state,
          child: MaterialApp(
            theme: KarobarTheme.light(),
            home: const SyncScreen(),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.byIcon(Icons.schedule_outlined), findsNWidgets(2));
      expect(find.byIcon(Icons.check_circle_outline), findsNothing);
    });

    testWidgets('quantity keypad backspace is an icon, not a glyph',
        (tester) async {
      final state = (await tester.runAsync(() => testAppStateWithLiveFixtures()))!;
      await tester.pumpWidget(
        AppStateScope(
          state: state,
          child: MaterialApp(
            theme: KarobarTheme.light(),
            home: const ProductDetailScreen(productId: '3116'),
          ),
        ),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.text('Open quantity sheet'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Keypad'));
      await tester.pumpAndSettle();
      expect(find.byIcon(Icons.backspace_outlined), findsOneWidget);
    });
  });

  group('duplicate controls', () {
    testWidgets('product detail has one quantity button only',
        (tester) async {
      final state = (await tester.runAsync(() => testAppStateWithLiveFixtures()))!;
      await tester.pumpWidget(
        AppStateScope(
          state: state,
          child: MaterialApp(
            theme: KarobarTheme.light(),
            home: const ProductDetailScreen(productId: '3116'),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('Open quantity sheet'), findsOneWidget);
      expect(find.text('Go to quantity entry'), findsNothing);
    });
  });
}
