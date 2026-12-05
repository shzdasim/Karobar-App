import 'package:flutter_test/flutter_test.dart';
import 'package:orderbooker/models.dart';
import 'package:orderbooker/services/booker_api_client.dart';
import 'package:orderbooker/services/booker_http.dart';

/// LIVE test — drives the REAL Flutter order classes (BookerApiClient)
/// against the live VM server (port 3001) with a TEST device token.
/// NOT part of the normal suite: it only runs when the token + shop id
/// are passed in:
///
///   flutter test test/live/p3p4_live_test.dart
///   --dart-define=LIVE_BOOKER_TOKEN=…
///   --dart-define=LIVE_SHOP_ID=…
///
/// (Token comes from `verify-p3p4-live.cjs setup`, which also creates
/// the TEST booker/shop, pairs via Firebase, and runs the axios-level
/// checks; `cleanup` afterwards deletes all TEST data.) Without the
/// defines every test skips. Headless verification is NOT a real-phone
/// check — it proves the app's service layer against the live API.
void main() {
  const token = String.fromEnvironment('LIVE_BOOKER_TOKEN');
  const shopId = String.fromEnvironment('LIVE_SHOP_ID');
  const baseUrl = String.fromEnvironment(
    'LIVE_BASE_URL',
    defaultValue: 'http://127.0.0.1:3001',
  );

  group('P3+P4 live (VM server)', () {
    test('submit a multi-line TEST order -> server reference + received',
        () async {
      if (token.isEmpty || shopId.isEmpty) {
        markTestSkipped('LIVE_BOOKER_TOKEN/LIVE_SHOP_ID not set');
        return;
      }
      final api = _liveApi(token, baseUrl);
      final shop = int.parse(shopId);
      // Server prices for the TEST shop (the snapshots the phone sends).
      final page3116 = await api.fetchCataloguePage(
        search: 'PANADOL TABLET 500MG',
        customerId: shop,
      );
      final p3116 = page3116.items.first;
      expect(p3116.packPrice, 762.92);
      final page7229 = await api.fetchCataloguePage(
        search: 'PROTHIADEN',
        customerId: shop,
      );
      final p7229 = page7229.items.first;
      final key = 'dart-p3p4-${DateTime.now().millisecondsSinceEpoch}';
      final result = await api.submitOrder(
        idempotencyKey: key,
        customerId: shop,
        lines: [
          CartLine(product: p3116, unit: UnitKind.pack, qty: 2),
          CartLine(product: p7229, unit: UnitKind.pack, qty: 1),
        ],
        deliveryNote: 'P3P4 Dart live test order',
      );
      expect(result.alreadySubmitted, isFalse);
      expect(result.order.reference, startsWith('ORD-2026-'));
      expect(result.order.status, 'received');
      expect(result.order.lines.length, 2);
      expect(
        result.order.estimatedTotal,
        closeTo(2 * 762.92 + p7229.packPrice, 0.01),
      );

      // Same key resubmitted -> the SAME order, never a duplicate.
      final retry = await api.submitOrder(
        idempotencyKey: key,
        customerId: shop,
        lines: [
          CartLine(product: p3116, unit: UnitKind.pack, qty: 2),
          CartLine(product: p7229, unit: UnitKind.pack, qty: 1),
        ],
        deliveryNote: 'P3P4 Dart live test order',
      );
      expect(retry.alreadySubmitted, isTrue);
      expect(retry.order.id, result.order.id);
      expect(retry.order.reference, result.order.reference);

      // The order appears in the own list + detail with the timeline.
      final orders = await api.fetchAllOrders();
      expect(
        orders.map((o) => o.reference),
        contains(result.order.reference),
      );
      final detail = await api.fetchOrder(result.order.id);
      expect(detail.reference, result.order.reference);
      expect(detail.timeline.map((t) => t.status), contains('received'));

      // findOrderByIdempotencyKey (the unknown-outcome recovery path)
      // finds it without a second submit.
      final found = await api.findOrderByIdempotencyKey(key);
      expect(found?.reference, result.order.reference);

      // Cancel inside the window, so the Dart order leaves no live
      // residue before the Node cleanup runs.
      final cancelled = await api.cancelOrder(result.order.id);
      expect(cancelled.status, 'cancelled');
    });

    test('over-stock line is flagged, never clamped', () async {
      if (token.isEmpty || shopId.isEmpty) {
        markTestSkipped('LIVE_BOOKER_TOKEN/LIVE_SHOP_ID not set');
        return;
      }
      final api = _liveApi(token, baseUrl);
      final shop = int.parse(shopId);
      final page = await api.fetchCataloguePage(
        search: 'PANADOL TABLET 500MG',
        customerId: shop,
      );
      final p3116 = page.items.first;
      expect(p3116.packsAvailable, 33);
      final key = 'dart-p3p4-over-${DateTime.now().millisecondsSinceEpoch}';
      final result = await api.submitOrder(
        idempotencyKey: key,
        customerId: shop,
        lines: [CartLine(product: p3116, unit: UnitKind.pack, qty: 100)],
      );
      expect(result.order.lines.single.packQuantity, 100);
      expect(result.order.lines.single.needsStockConfirmation, isTrue);
      expect(result.order.overStock, isTrue);
      final cancelled = await api.cancelOrder(result.order.id);
      expect(cancelled.status, 'cancelled');
    });

    test('price moved since sync -> 409 price_conflict, no order',
        () async {
      if (token.isEmpty || shopId.isEmpty) {
        markTestSkipped('LIVE_BOOKER_TOKEN/LIVE_SHOP_ID not set');
        return;
      }
      final api = _liveApi(token, baseUrl);
      final shop = int.parse(shopId);
      final page = await api.fetchCataloguePage(
        search: 'PANADOL TABLET 500MG',
        customerId: shop,
      );
      final stale = page.items.first;
      // Send a deliberately stale snapshot price.
      final wrongPrice = Product(
        id: stale.id,
        serverId: stale.serverId,
        name: stale.name,
        generic: stale.generic,
        code: stale.code,
        category: stale.category,
        unitsPerPack: stale.unitsPerPack,
        packPrice: 1.00,
        unitPrice: 1.00 / stale.unitsPerPack,
        packsAvailable: stale.packsAvailable,
        unitsAvailable: stale.unitsAvailable,
        hasPhoto: false,
        priceSource: stale.priceSource,
        stockAsOf: stale.stockAsOf,
      );
      try {
        await api.submitOrder(
          idempotencyKey:
              'dart-p3p4-conflict-${DateTime.now().millisecondsSinceEpoch}',
          customerId: shop,
          lines: [CartLine(product: wrongPrice, unit: UnitKind.pack, qty: 1)],
        );
        fail('expected a price-conflict failure');
      } on BookerHttpFailure catch (e) {
        expect(e.code, 'price_conflict');
        expect(e.priceConflicts, hasLength(1));
        expect(e.priceConflicts!.first.packPriceSent, 1.00);
        expect(e.priceConflicts!.first.packPriceCurrent, 762.92);
      }
    });

    test('edit before accept ok; after desk accept the window closes',
        () async {
      // The desk accept step needs the admin token, which the Dart
      // test does not have — the Node harness proves the after-accept
      // 422 live (see LIVE-INTEGRATION-REPORT.md §D). Here the Dart
      // layer proves edit-before-accept against the live server.
      if (token.isEmpty || shopId.isEmpty) {
        markTestSkipped('LIVE_BOOKER_TOKEN/LIVE_SHOP_ID not set');
        return;
      }
      final api = _liveApi(token, baseUrl);
      final shop = int.parse(shopId);
      final page = await api.fetchCataloguePage(
        search: 'PANADOL TABLET 500MG',
        customerId: shop,
      );
      final p3116 = page.items.first;
      final key = 'dart-p3p4-edit-${DateTime.now().millisecondsSinceEpoch}';
      final created = await api.submitOrder(
        idempotencyKey: key,
        customerId: shop,
        lines: [CartLine(product: p3116, unit: UnitKind.pack, qty: 1)],
      );
      final edited = await api.editOrder(
        id: created.order.id,
        lines: [CartLine(product: p3116, unit: UnitKind.pack, qty: 3)],
      );
      expect(edited.lines.single.packQuantity, 3);
      expect(edited.estimatedTotal, closeTo(3 * 762.92, 0.01));
      final cancelled = await api.cancelOrder(created.order.id);
      expect(cancelled.status, 'cancelled');
    });
  });
}

BookerApiClient _liveApi(String deviceToken, String baseUrl) {
  return BookerApiClient(
    http: BookerHttpClient(baseUrl: baseUrl),
    deviceToken: () async => deviceToken,
  );
}
