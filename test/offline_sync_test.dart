import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:orderbooker/main.dart';
import 'package:orderbooker/models.dart';
import 'package:orderbooker/services/booker_api_client.dart';
import 'package:orderbooker/services/booker_http.dart';
import 'package:orderbooker/services/catalogue_repository.dart';
import 'package:orderbooker/services/mailbox_service.dart';
import 'package:orderbooker/services/mailbox_transport.dart';
import 'package:orderbooker/services/orders_repository.dart';
import 'package:orderbooker/services/pairing_service.dart';
import 'package:orderbooker/services/shops_repository.dart';
import 'package:orderbooker/services/sync_store.dart';
import 'package:orderbooker/state/app_state.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// P5 offline + reliability tests (prompt §8, §14.5).
///
/// All HTTP is a MockClient — no server — except the live queue test
/// in test/live/p5p6_live_test.dart, which proves the same retry with
/// the same key against the real server. Test fixtures only; nothing
/// here is imported by lib/.
const _token =
    '7|aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

Product _pctProduct() => const Product(
      id: '3116',
      serverId: 3116,
      name: 'Paracetamol Tablets',
      generic: 'Paracetamol',
      code: 'PCT-001',
      category: 'Tablets',
      unitsPerPack: 10,
      packPrice: 640,
      unitPrice: 64,
      packsAvailable: 48,
      unitsAvailable: 480,
      hasPhoto: false,
    );

Shop _alMadina() => const Shop(
      id: '1',
      serverId: 1,
      name: 'Al-Madina Medical Store',
      owner: '',
      phone: '0301-1112233',
      area: 'Saddar',
      distanceKm: 0,
      lastOrder: null,
      approved: true,
      status: 'active',
    );

Map<String, dynamic> _orderJson(String key, {String reference = 'ORD-2026-0001'}) => {
      'id': 42,
      'reference': reference,
      'booker_user_id': 28,
      'customer_id': 1,
      'status': 'received',
      'delivery_note': null,
      'estimated_total': 6400,
      'idempotency_key': key,
      'sale_invoice_id': null,
      'sale_invoice': null,
      'rejected_reason': null,
      'over_stock': false,
      'lines': [],
      'timeline': [
        {'status': 'received', 'at': '2026-12-05 10:00:00'},
      ],
      'received_at': '2026-12-05 10:00:00',
      'created_at': '2026-12-05 10:00:00',
      'updated_at': '2026-12-05 10:00:00',
    };

Map<String, dynamic> _page(List<dynamic> data, {int total = 0}) => {
      'data': data,
      'current_page': 1,
      'last_page': 1,
      'per_page': 100,
      'total': total,
    };

Map<String, dynamic> _stamps() => {
      'business_name': 'City Pharmacy',
      'booker': {'id': 28, 'name': 'Ahmed Raza'},
      'catalogue_version': '1:2026-12-05 08:00:00',
      'shops_version': '1',
      'schemes_version': '0:none',
      'stock_as_of': '2026-12-05T08:00:00Z',
    };

/// AppState wired to a MockClient. [mode] switches the order-submit
/// behaviour mid-test (offline -> ok proves the retry path).
Future<AppState> _testState({
  required Future<http.Response> Function(http.Request) handler,
  SyncStore? syncStore,
}) async {
  final secure = MemorySecureStore();
  await secure.write('pairing_device_token', _token);
  final mailbox = MailboxService(gateway: FakeMailboxGateway(online: false));
  final pairing = PairingService(mailbox: mailbox, secureStore: secure);
  final httpClient = BookerHttpClient(
    baseUrl: 'http://test.invalid',
    client: MockClient(handler),
  );
  return AppState(
    mailbox: mailbox,
    pairing: pairing,
    bookerHttp: httpClient,
    syncStore: syncStore ??
        SyncStore(
          directory: await Directory.systemTemp.createTemp('orderbooker-p5-'),
        ),
  );
}

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
  });

  group('queued drafts survive a restart', () {
    test('waitingToSync + same key + error round-trip through drafts.json',
        () async {
      final dir =
          await Directory.systemTemp.createTemp('orderbooker-p5-restart-');
      final store = SyncStore(directory: dir);
      final state = await _testState(
        handler: (request) async => http.Response(jsonEncode(_page([])), 200),
        syncStore: store,
      );
      state.startOrderFor(_alMadina());
      state.addToCart(_pctProduct(), UnitKind.pack, 10);
      await state.queueCurrentDraft();
      await Future<void>.delayed(const Duration(milliseconds: 200));
      expect(state.waitingToSyncCount, 1);
      final key = state.drafts.single.idempotencyKey;

      // Fresh state, same directory: the queue must come back intact.
      final reloaded = await _testState(
        handler: (request) async => http.Response(jsonEncode(_page([])), 200),
        syncStore: store,
      );
      await reloaded.loadCachedData();
      expect(reloaded.drafts.length, 1);
      expect(reloaded.waitingToSyncCount, 1);
      expect(reloaded.drafts.single.idempotencyKey, key);
      expect(reloaded.drafts.single.shopName, 'Al-Madina Medical Store');
      expect(reloaded.drafts.single.total, 6400);

      // A recorded error also survives the restart.
      final withError = reloaded.drafts.single.copyWith(
        lastError: 'The shop computer did not answer.',
      );
      await store.saveDrafts([withError]);
      final reloaded2 = await _testState(
        handler: (request) async => http.Response(jsonEncode(_page([])), 200),
        syncStore: store,
      );
      await reloaded2.loadCachedData();
      expect(
        reloaded2.drafts.single.lastError,
        'The shop computer did not answer.',
      );
    });

    test('a draft can be edited offline from the disk cache', () async {
      final dir =
          await Directory.systemTemp.createTemp('orderbooker-p5-edit-');
      final store = SyncStore(directory: dir);
      await store.saveShops([_alMadina()]);
      await store.saveCatalogue([_pctProduct()]);
      final state = await _testState(
        handler: (request) async =>
            throw const SocketException('unreachable'),
        syncStore: store,
      );
      await state.loadCachedData();
      // No network at all — the draft still loads from the cache and
      // its quantity can be edited.
      state.startOrderFor(_alMadina());
      state.addToCart(_pctProduct(), UnitKind.pack, 2);
      await state.queueCurrentDraft();
      final reloaded = await _testState(
        handler: (request) async =>
            throw const SocketException('unreachable'),
        syncStore: store,
      );
      await reloaded.loadCachedData();
      reloaded.loadDraft(reloaded.drafts.single);
      expect(reloaded.cartLineCount, 1);
      reloaded.setLineQty(reloaded.cartLines.single, 5);
      expect(reloaded.cartLines.single.qty, 5);
      expect(reloaded.cartTotal, 5 * 640);
    });
  });

  group('offline submit -> queue -> retry with the same key', () {
    test('retry reuses the persisted key; exactly one order results',
        () async {
      var mode = 'unreachable';
      final sentKeys = <String>[];
      final state = await _testState(
        handler: (request) async {
          if (request.url.path.endsWith('/order-requests') &&
              request.method == 'POST') {
            final key =
                (jsonDecode(request.body) as Map<String, dynamic>)['idempotency_key']
                        ?.toString() ??
                    '';
            sentKeys.add(key);
            if (mode == 'unreachable') {
              throw const SocketException('unreachable');
            }
            return http.Response(jsonEncode(_orderJson(key)), 201);
          }
          return http.Response(jsonEncode(_page([])), 200);
        },
      );
      state.startOrderFor(_alMadina());
      state.addToCart(_pctProduct(), UnitKind.pack, 10);
      final unknown = await state.submitCurrentOrder();
      expect(unknown.kind, SubmitOutcomeKind.unknown);
      expect(state.isOffline, isTrue);
      expect(state.cartLineCount, 1, reason: 'draft preserved');

      await state.queueCurrentDraft();
      expect(state.waitingToSyncCount, 1);
      final queuedKey = state.drafts.single.idempotencyKey;

      // Back online: the queued push reuses the SAME key.
      mode = 'ok';
      final pushed = await state.pushQueuedDraft(state.drafts.single);
      expect(pushed?.reference, 'ORD-2026-0001');
      expect(state.drafts, isEmpty);
      expect(state.isOffline, isFalse);
      expect(sentKeys, [queuedKey, queuedKey]);
      expect(sentKeys.toSet().length, 1,
          reason: 'one key for both attempts — no duplicate possible');
      expect(state.orders.single.idempotencyKey, queuedKey);
    });

    test('a failed push stays queued with its error visible', () async {
      var mode = 'validation';
      final state = await _testState(
        handler: (request) async {
          if (request.url.path.endsWith('/order-requests') &&
              request.method == 'POST') {
            if (mode == 'validation') {
              return http.Response(
                jsonEncode({
                  'message': 'Shop is not on your route.',
                  'errors': {},
                }),
                422,
              );
            }
            final key =
                (jsonDecode(request.body) as Map<String, dynamic>)['idempotency_key']
                        ?.toString() ??
                    '';
            return http.Response(jsonEncode(_orderJson(key)), 201);
          }
          return http.Response(jsonEncode(_page([])), 200);
        },
      );
      state.startOrderFor(_alMadina());
      state.addToCart(_pctProduct(), UnitKind.pack, 10);
      await state.queueCurrentDraft();
      final pushed = await state.pushQueuedDraft(state.drafts.single);
      expect(pushed, isNull);
      expect(state.waitingToSyncCount, 1);
      expect(state.drafts.single.lastError, contains('not on your route'));
      expect(state.hasFailedSync, isTrue);

      // Retry after the desk fixes the route: same key, succeeds.
      mode = 'ok';
      final key = state.drafts.single.idempotencyKey;
      final retried = await state.pushQueuedDraft(state.drafts.single);
      expect(retried?.reference, 'ORD-2026-0001');
      expect(retried?.idempotencyKey, key);
      expect(state.drafts, isEmpty);
    });

    test('price conflict on a queued push keeps the draft + old prices',
        () async {
      final state = await _testState(
        handler: (request) async {
          if (request.url.path.endsWith('/order-requests') &&
              request.method == 'POST') {
            return http.Response(
              jsonEncode({
                'message': 'Prices have changed since you synced.',
                'price_conflicts': [
                  {
                    'product_id': 3116,
                    'product_name': 'Paracetamol Tablets',
                    'pack_price_sent': 640,
                    'pack_price_current': 700,
                    'price_source': 'wholesale',
                  },
                ],
              }),
              409,
            );
          }
          return http.Response(jsonEncode(_page([])), 200);
        },
      );
      state.startOrderFor(_alMadina());
      state.addToCart(_pctProduct(), UnitKind.pack, 10);
      await state.queueCurrentDraft();
      final key = state.drafts.single.idempotencyKey;
      final pushed = await state.pushQueuedDraft(state.drafts.single);
      expect(pushed, isNull);
      expect(state.waitingToSyncCount, 1);
      expect(state.drafts.single.idempotencyKey, key);
      expect(state.drafts.single.lines.single.qty, 10,
          reason: 'quantity never silently changed');
      expect(state.drafts.single.lines.single.product.packPrice, 640);
      expect(state.lastPriceConflicts, hasLength(1));
      expect(state.lastPriceConflicts.single.packPriceCurrent, 700);
      expect(state.drafts.single.lastError, contains('Prices changed'));
      expect(state.orders, isEmpty);
    });
  });

  group('syncAll pull-then-push order', () {
    test('state first, then queued push, then pulls — one state call',
        () async {
      final sequence = <String>[];
      var pushedKey = '';
      final state = await _testState(
        handler: (request) async {
          sequence.add('${request.method} ${request.url.path}');
          if (request.url.path.endsWith('/sync/state')) {
            return http.Response(jsonEncode(_stamps()), 200);
          }
          if (request.url.path.endsWith('/order-requests') &&
              request.method == 'POST') {
            pushedKey =
                (jsonDecode(request.body) as Map<String, dynamic>)['idempotency_key']
                        ?.toString() ??
                    '';
            return http.Response(jsonEncode(_orderJson(pushedKey)), 201);
          }
          if (request.url.path.endsWith('/order-requests')) {
            // The orders pull after the push must see the pushed
            // order — like the real server — or syncAll would
            // (correctly) replace the cache with an empty list.
            final data = pushedKey.isEmpty ? [] : [_orderJson(pushedKey)];
            return http.Response(
              jsonEncode(_page(data, total: data.length)),
              200,
            );
          }
          return http.Response(jsonEncode(_page([])), 200);
        },
      );
      state.startOrderFor(_alMadina());
      state.addToCart(_pctProduct(), UnitKind.pack, 10);
      await state.queueCurrentDraft();
      final result = await state.syncAll();
      expect(result.pushed, 1);
      expect(result.stillQueued, 0);
      expect(state.drafts, isEmpty);
      expect(state.orders.single.reference, 'ORD-2026-0001');
      final stateIdx = sequence.indexWhere((s) => s.contains('/sync/state'));
      final pushIdx =
          sequence.indexWhere((s) => s.startsWith('POST') && s.contains('/order-requests'));
      final catalogueIdx =
          sequence.indexWhere((s) => s.contains('/catalogue'));
      final ordersGetIdx = sequence.lastIndexWhere(
        (s) => s.startsWith('GET') && s.contains('/order-requests'),
      );
      expect(stateIdx, 0, reason: 'sync/state is pulled first');
      expect(sequence.where((s) => s.contains('/sync/state')).length, 1,
          reason: 'no duplicate sync/state call');
      expect(pushIdx, greaterThan(stateIdx));
      expect(catalogueIdx, greaterThan(pushIdx),
          reason: 'pulls run after the queued push');
      expect(ordersGetIdx, greaterThan(catalogueIdx));
    });

    test('a dead connection at step 1 leaves the queue untouched',
        () async {
      final state = await _testState(
        handler: (request) async =>
            throw const SocketException('unreachable'),
      );
      state.startOrderFor(_alMadina());
      state.addToCart(_pctProduct(), UnitKind.pack, 10);
      await state.queueCurrentDraft();
      await expectLater(
        state.syncAll(),
        throwsA(isA<BookerHttpFailure>()),
      );
      expect(state.isOffline, isTrue);
      expect(state.waitingToSyncCount, 1);
      expect(state.lastSyncError, isNotNull);
    });
  });

  group('delta sync + draft validation', () {
    test('second catalogue sync sends since= — no full re-download',
        () async {
      final catalogueUris = <Uri>[];
      final productJson = {
        'id': 3116,
        'name': 'Paracetamol Tablets',
        'product_code': 'PCT-001',
        'barcode': '123',
        'formulation': 'Paracetamol',
        'category': {'id': 1, 'name': 'Tablets'},
        'brand': {'id': 1, 'name': 'Brand'},
        'pack_size': 10,
        'pack_sale_price': 700,
        'whole_sale_pack_price': 640,
        'pack_price': 640,
        'price_source': 'wholesale',
        'available_units': 480,
        'available_packs': 48,
        'stock_as_of': '2026-12-05T08:00:00Z',
        'image': null,
        'updated_at': '2026-12-05 08:00:00',
      };
      final state = await _testState(
        handler: (request) async {
          if (request.url.path.endsWith('/catalogue')) {
            catalogueUris.add(request.url);
            final isDelta =
                request.url.queryParameters.containsKey('since');
            final data = isDelta ? [] : [productJson];
            return http.Response(
              jsonEncode({
                ..._page(data, total: 1),
                'catalogue_version': '1:2026-12-05 08:00:00',
                'stock_as_of': '2026-12-05T08:00:00Z',
              }),
              200,
            );
          }
          return http.Response(jsonEncode(_page([])), 200);
        },
      );
      final first = await state.catalogueRepo.sync();
      expect(first.delta, isFalse);
      expect(first.fetched, 1);
      final second = await state.catalogueRepo.sync();
      expect(second.delta, isTrue);
      expect(catalogueUris.length, 2);
      expect(catalogueUris[0].queryParameters.containsKey('since'), isFalse);
      expect(catalogueUris[1].queryParameters['since'],
          '2026-12-05 08:00:00');
      expect(state.catalogueRepo.count, 1);
    });

    test('a draft line whose product vanished gets a review warning',
        () async {
      final state = await _testState(
        handler: (request) async => http.Response(jsonEncode(_page([])), 200),
      );
      state.startOrderFor(_alMadina());
      state.addToCart(_pctProduct(), UnitKind.pack, 10);
      await state.queueCurrentDraft();
      // The shop is not in the synced shops list and the product is
      // not in the (empty) catalogue — the draft must be flagged,
      // with its quantity untouched.
      final warned = await state.validateDraftsAgainstCatalogue();
      expect(warned, hasLength(1));
      expect(state.drafts.single.lastError, contains('no longer on your route'));
      expect(state.drafts.single.lines.single.qty, 10);
    });
  });

  group('session expiry + production services', () {
    test('handleSessionExpired wipes drafts, catalogue, orders, stamps',
        () async {
      final dir =
          await Directory.systemTemp.createTemp('orderbooker-p5-wipe-');
      final store = SyncStore(directory: dir);
      await store.saveShops([_alMadina()]);
      await store.saveCatalogue([_pctProduct()]);
      final state = await _testState(
        handler: (request) async => http.Response(jsonEncode(_page([])), 200),
        syncStore: store,
      );
      await state.loadCachedData();
      state.startOrderFor(_alMadina());
      state.addToCart(_pctProduct(), UnitKind.pack, 2);
      await state.queueCurrentDraft();
      state.ordersRepo.upsert(ServerOrder.fromJson(_orderJson('key-1')));
      expect(state.drafts, hasLength(1));
      expect(state.catalogueRepo.count, 1);
      expect(state.orders, hasLength(1));

      await state.handleSessionExpired();
      expect(state.drafts, isEmpty);
      expect(state.catalogueRepo.count, 0);
      expect(state.orders, isEmpty);
      expect(state.shops, isEmpty);
      expect(state.syncMeta, isNull);
      expect(state.isOffline, isFalse);
      expect(state.lastSyncError, isNull);
      // The files are gone too — a reload finds nothing.
      final reloaded = await _testState(
        handler: (request) async => http.Response(jsonEncode(_page([])), 200),
        syncStore: store,
      );
      await reloaded.loadCachedData();
      expect(reloaded.drafts, isEmpty);
      expect(reloaded.catalogueRepo.count, 0);
    });

    test('production state uses the real data services — no mocks',
        () {
      final state = AppState();
      expect(state.apiClient, isA<BookerApiClient>());
      expect(state.catalogueRepo, isA<CatalogueRepository>());
      expect(state.shopsRepo, isA<ShopsRepository>());
      expect(state.ordersRepo, isA<OrdersRepository>());
      expect(state.syncStore, isA<SyncStore>());
      expect(state.bookerHttp, isA<BookerHttpClient>());
      // Correction 1: the production transport is the mailbox, which
      // needs no server address — a bare state is "configured" and
      // still fails visibly (no token, no mailbox) instead of falling
      // back to mock data.
      expect(state.bookerHttp, isA<MailboxTransport>());
      expect(state.transportConfigured, isTrue,
          reason: 'mailbox transport needs no address — sync must '
              'still fail visibly without a token, never fall back '
              'to mock data');
    });
  });

  group('offline banner', () {
    testWidgets('shows after a failed sync, with the last-sync label',
        (tester) async {
      // State setup + the failing sync do real file I/O (temp dir,
      // SyncStore files): inside testWidgets that must run in the
      // real async zone, or the test hangs (same root cause as the
      // flow_test runAsync fix).
      final state = (await tester.runAsync(
        () => _testState(
          handler: (request) async =>
              throw const SocketException('unreachable'),
        ),
      ))!;
      var threw = false;
      await tester.runAsync(() async {
        try {
          await state.syncCatalogueAndShops();
        } on BookerHttpFailure {
          threw = true;
        }
      });
      expect(threw, isTrue);
      expect(state.isOffline, isTrue);

      await tester.pumpWidget(OrderBookerApp(state: state));
      // Explicit pumps, not pumpAndSettle: the splash screen's
      // spinner animates forever, so pumpAndSettle never settles
      // while it is on screen. The splash timer (1.4 s) advances to
      // Welcome on the first pump.
      await tester.pump(const Duration(seconds: 2));
      await tester.pump();
      expect(find.text('Connect to Karobar-App'), findsOneWidget);
      GoRouter.of(
        tester.element(find.text('Connect to Karobar-App')),
      ).go('/home');
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 500));
      expect(find.textContaining("You're offline"), findsOneWidget);
      expect(find.textContaining('Never synced'), findsOneWidget);
      await tester.tap(find.textContaining("You're offline"));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 500));
      expect(find.text('Sync center'), findsOneWidget);
    });
  });
}
