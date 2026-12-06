import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:orderbooker/services/booker_api_client.dart';
import 'package:orderbooker/services/booker_http.dart';
import 'package:orderbooker/services/catalogue_repository.dart';
import 'package:orderbooker/services/shops_repository.dart';
import 'package:orderbooker/services/sync_store.dart';

/// LIVE test — drives the REAL Flutter service classes (BookerApiClient,
/// CatalogueRepository, ShopsRepository) against the live VM server
/// (port 3001) with a TEST device token. NOT part of the normal suite:
/// it only runs when the token + shop id are passed in:
///
///   flutter test test/live/p1p2_live_test.dart
///   --dart-define=LIVE_BOOKER_TOKEN=[token]
///   --dart-define=LIVE_SHOP_ID=[assigned shop id]
///
/// (Token comes from `verify-p1p2-live.cjs setup`, which also creates
/// the TEST booker/shop and cleans them up afterwards.) Without the
/// defines every test skips. Headless verification is NOT a real-phone
/// check — it proves the app's service layer against the live API.
void main() {
  const token = String.fromEnvironment('LIVE_BOOKER_TOKEN');
  const shopId = String.fromEnvironment('LIVE_SHOP_ID');
  const baseUrl = String.fromEnvironment(
    'LIVE_BASE_URL',
    defaultValue: 'http://127.0.0.1:3001',
  );

  group('P1+P2 live (VM server)', () {
    test('sync/state authenticates with the TEST device token', () async {
      if (token.isEmpty) {
        markTestSkipped('LIVE_BOOKER_TOKEN not set — live test skipped');
        return;
      }
      final api = _liveApi(token, baseUrl);
      final stamps = await api.fetchSyncState();
      expect(stamps.businessName.isNotEmpty, isTrue);
      expect(stamps.bookerName.isNotEmpty, isTrue);
      expect(stamps.catalogueVersion, contains('14203:'));
      expect(stamps.shopsVersion, '1');
    });

    test('catalogue full pull == 14,203 with 0 duplicate ids', () async {
      if (token.isEmpty) {
        markTestSkipped('LIVE_BOOKER_TOKEN not set — live test skipped');
        return;
      }
      final api = _liveApi(token, baseUrl);
      var lastFetched = 0;
      final result = await api.fetchFullCatalogue(
        onProgress: (fetched, total) => lastFetched = fetched,
      );
      expect(result.total, 14203);
      expect(result.items.length, 14203);
      expect(result.duplicateIds, isEmpty);
      expect(result.complete, isTrue);
      expect(lastFetched, 14203);
      // Hand-checked rows (same rows the server verify uses).
      final p3116 = result.items.firstWhere((p) => p.id == '3116');
      expect(p3116.unitsAvailable, 6773);
      expect(p3116.packsAvailable, 33);
      expect(p3116.packPrice, 762.92);
      expect(p3116.priceSource, 'wholesale');
      expect(p3116.stockLabel, 'Available: 33 packs');
      final pExpired =
          result.items.firstWhere((p) => p.id == '10259');
      expect(pExpired.unitsAvailable, 0);
      expect(pExpired.packsAvailable, 0);
      expect(pExpired.stockLabel, 'Out of stock');
    });

    test('server search matches local search', () async {
      if (token.isEmpty) {
        markTestSkipped('LIVE_BOOKER_TOKEN not set — live test skipped');
        return;
      }
      final api = _liveApi(token, baseUrl);
      final dir = await Directory.systemTemp.createTemp('p1p2-live-');
      final store = SyncStore(directory: dir);
      final repo = CatalogueRepository(api: api, store: store);
      await repo.sync();
      final serverPage = await api.fetchCataloguePage(
        search: 'PANADOL',
        perPage: 100,
      );
      final local = repo.search(query: 'panadol');
      expect(local.length, serverPage.total);
      expect(
        local.map((p) => p.id).toSet(),
        serverPage.items.map((p) => p.id).toSet(),
      );
      final inStock = await api.fetchCataloguePage(inStock: true, perPage: 1);
      expect(inStock.total, greaterThan(0));
      expect(inStock.total, lessThan(14203));
      expect(
        repo.search(stock: StockFilter.outOfStock).length,
        greaterThan(10000),
      );
    });

    test('shops list matches assignments; add-shop persists + duplicate',
        () async {
      if (token.isEmpty || shopId.isEmpty) {
        markTestSkipped(
          'LIVE_BOOKER_TOKEN/LIVE_SHOP_ID not set — live test skipped',
        );
        return;
      }
      final api = _liveApi(token, baseUrl);
      final dir = await Directory.systemTemp.createTemp('p1p2-live-shops-');
      final store = SyncStore(directory: dir);
      final repo = ShopsRepository(api: api, store: store);
      final shops = await repo.sync();
      // The assigned shop must be present and active. The list also
      // carries this booker's own pending requests (by design) — the
      // setup harness already created one, so exact equality is wrong.
      expect(shops.map((s) => s.id), contains(shopId));
      expect(
        shops.firstWhere((s) => s.id == shopId).status,
        'active',
      );
      expect(
        shops.where((s) => s.isPending).length,
        greaterThanOrEqualTo(1),
      );
      final stamp = DateTime.now().millisecondsSinceEpoch;
      final created = await repo.createShop(
        name: 'TEST-Shop-New-P1P2-Dart-$stamp',
        phone: '03000000209',
        address: 'Dart Live Test Street',
        latitude: 33.6,
        longitude: 73.05,
      );
      expect(created.created, isTrue);
      expect(created.shop.isPending, isTrue);
      expect(created.shop.latitude, 33.6);
      expect(
        repo.shops.any((s) => s.id == created.shop.id),
        isTrue,
        reason: 'new shop appears in the list after success/refresh',
      );
      final dup = await repo.createShop(
        name: 'TEST-Shop-New-P1P2-Dart-$stamp',
        phone: '03000000209',
      );
      expect(dup.alreadyExists, isTrue);
      expect(dup.shop.id, created.shop.id);
    });

    test('bogus token → session_expired (401 handling)', () async {
      if (token.isEmpty) {
        markTestSkipped('LIVE_BOOKER_TOKEN not set — live test skipped');
        return;
      }
      final api = _liveApi('999|deadbeef', baseUrl);
      await expectLater(
        () => api.fetchSyncState(),
        throwsA(
          isA<BookerHttpFailure>()
              .having((e) => e.code, 'code', 'session_expired'),
        ),
      );
    });

    test('unconfigured transport fails visibly', () async {
      final api = BookerApiClient(
        http: BookerHttpClient(baseUrl: ''),
        deviceToken: () async => token.isEmpty ? 'x|y' : token,
      );
      await expectLater(
        () => api.fetchSyncState(),
        throwsA(
          isA<BookerHttpFailure>().having(
            (e) => e.code,
            'code',
            'server_address_not_set',
          ),
        ),
      );
    });
  });
}

BookerApiClient _liveApi(String deviceToken, String baseUrl) {
  return BookerApiClient(
    http: BookerHttpClient(baseUrl: baseUrl),
    deviceToken: () async => deviceToken,
  );
}
