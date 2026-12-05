import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:orderbooker/models.dart';
import 'package:orderbooker/services/booker_api_client.dart';
import 'package:orderbooker/services/booker_http.dart';
import 'package:orderbooker/services/mailbox_service.dart';
import 'package:orderbooker/services/pairing_service.dart';
import 'package:orderbooker/services/sync_store.dart';
import 'package:orderbooker/state/app_state.dart';

/// LIVE test — P5 offline/queue paths against the live VM server
/// (port 3001) with a TEST device token. NOT part of the normal suite:
/// it only runs when the token + shop id are passed in:
///
///   flutter test test/live/p5p6_live_test.dart
///   --dart-define=LIVE_BOOKER_TOKEN=…
///   --dart-define=LIVE_SHOP_ID=…
///
/// (Token comes from `verify-p3p4-live.cjs setup`, which also creates
/// the TEST booker/shop; `cleanup` afterwards deletes all TEST data.)
/// Without the defines every test skips. Headless verification is NOT
/// a real-phone check — it proves the app's queue/retry code against
/// the live API, with the network cut simulated by pointing the HTTP
/// client at a dead port and then back at the live server.
void main() {
  const token = String.fromEnvironment('LIVE_BOOKER_TOKEN');
  const shopId = String.fromEnvironment('LIVE_SHOP_ID');
  const baseUrl = String.fromEnvironment(
    'LIVE_BASE_URL',
    defaultValue: 'http://127.0.0.1:3001',
  );

  group('P5+P6 live (VM server)', () {
    test('queued push fails offline, retries with the same key, one order',
        () async {
      if (token.isEmpty || shopId.isEmpty) {
        markTestSkipped('LIVE_BOOKER_TOKEN/LIVE_SHOP_ID not set');
        return;
      }
      final shop = int.parse(shopId);
      final api = BookerApiClient(
        http: BookerHttpClient(baseUrl: baseUrl),
        deviceToken: () async => token,
      );
      // Live price snapshot for the TEST shop.
      final page = await api.fetchCataloguePage(
        search: 'PANADOL TABLET 500MG',
        customerId: shop,
      );
      final p3116 = page.items.first;
      expect(p3116.packPrice, 762.92);
      final packsBefore = p3116.packsAvailable;

      // AppState with the live token (read through the pairing
      // layer's public surface) and a temp cache dir.
      final dir = await Directory.systemTemp.createTemp('orderbooker-p5-live-');
      final secure = MemorySecureStore();
      await secure.write('pairing_device_token', token);
      final mailbox = MailboxService(gateway: FakeMailboxGateway(online: false));
      final pairing = PairingService(mailbox: mailbox, secureStore: secure);
      final httpClient = BookerHttpClient(baseUrl: baseUrl);
      final state = AppState(
        mailbox: mailbox,
        pairing: pairing,
        bookerHttp: httpClient,
        syncStore: SyncStore(directory: dir),
      );
      await state.syncStore.saveShops([
        Shop(
          id: '$shop',
          serverId: shop,
          name: 'TEST Shop',
          owner: '',
          phone: '',
          area: '',
          distanceKm: 0,
          lastOrder: null,
          approved: true,
          status: 'active',
        ),
      ]);
      await state.syncStore.saveCatalogue([p3116]);
      await state.loadCachedData();

      state.startOrderFor(state.shops.single);
      state.addToCart(p3116, UnitKind.pack, 1);
      await state.queueCurrentDraft();
      expect(state.waitingToSyncCount, 1);
      final key = state.drafts.single.idempotencyKey;
      expect(key, isNotEmpty);

      // Simulate the network cut: point the shared HTTP client at a
      // dead port. The push must fail, stay queued, and record the
      // error — never silently drop, never claim success.
      httpClient.setBaseUrl('http://127.0.0.1:9');
      final failed = await state.pushQueuedDraft(state.drafts.single);
      expect(failed, isNull);
      expect(state.isOffline, isTrue);
      expect(state.waitingToSyncCount, 1);
      expect(state.drafts.single.lastError, isNotNull);
      expect(state.drafts.single.idempotencyKey, key);

      // Back online: the SAME key is retried and the server creates
      // exactly one order for it.
      httpClient.setBaseUrl(baseUrl);
      final pushed = await state.pushQueuedDraft(state.drafts.single);
      expect(pushed, isNotNull);
      expect(pushed!.reference, startsWith('ORD-2026-'));
      expect(pushed.idempotencyKey, key);
      expect(state.drafts, isEmpty);
      expect(state.isOffline, isFalse);

      final found = await api.findOrderByIdempotencyKey(key);
      expect(found?.reference, pushed.reference);
      final allWithKey = (await api.fetchAllOrders())
          .where((o) => o.idempotencyKey == key)
          .toList();
      expect(allWithKey, hasLength(1),
          reason: 'one key, one order — the offline retry duplicated nothing');

      // Stock untouched by a mobile submit (order request only).
      final after = await api.fetchCataloguePage(
        search: 'PANADOL TABLET 500MG',
        customerId: shop,
      );
      expect(after.items.first.packsAvailable, packsBefore);

      // Cancel inside the window so no live residue remains before
      // the Node cleanup runs.
      final cancelled = await api.cancelOrder(pushed.id);
      expect(cancelled.status, 'cancelled');
    });

    test('delta sync against live stamps returns no rows at max stamp',
        () async {
      if (token.isEmpty || shopId.isEmpty) {
        markTestSkipped('LIVE_BOOKER_TOKEN/LIVE_SHOP_ID not set');
        return;
      }
      final api = BookerApiClient(
        http: BookerHttpClient(baseUrl: baseUrl),
        deviceToken: () async => token,
      );
      final stamps = await api.fetchSyncState();
      expect(stamps.catalogueVersion, contains(':'));
      final since = stamps.catalogueVersion.split(':').last;
      final delta = await api.fetchFullCatalogue(since: since);
      expect(delta.items, isEmpty,
          reason: 'no product changed since the max updated_at stamp');
    });

    test('unknown-outcome check finds the order without a second submit',
        () async {
      if (token.isEmpty || shopId.isEmpty) {
        markTestSkipped('LIVE_BOOKER_TOKEN/LIVE_SHOP_ID not set');
        return;
      }
      final shop = int.parse(shopId);
      final api = BookerApiClient(
        http: BookerHttpClient(baseUrl: baseUrl),
        deviceToken: () async => token,
      );
      final page = await api.fetchCataloguePage(
        search: 'PANADOL TABLET 500MG',
        customerId: shop,
      );
      final p3116 = page.items.first;
      final key = 'dart-p5p6-unknown-${DateTime.now().millisecondsSinceEpoch}';
      final created = await api.submitOrder(
        idempotencyKey: key,
        customerId: shop,
        lines: [CartLine(product: p3116, unit: UnitKind.pack, qty: 1)],
        deliveryNote: 'P5P6 Dart live test order',
      );
      expect(created.order.reference, startsWith('ORD-2026-'));
      // The recovery path scans the own list by key — no resubmit.
      final found = await api.findOrderByIdempotencyKey(key);
      expect(found?.id, created.order.id);
      final cancelled = await api.cancelOrder(created.order.id);
      expect(cancelled.status, 'cancelled');
    });
  });
}
