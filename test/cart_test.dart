import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:orderbooker/models.dart';
import 'package:orderbooker/services/booker_http.dart';
import 'package:orderbooker/services/mailbox_service.dart';
import 'package:orderbooker/services/pairing_service.dart';
import 'package:orderbooker/services/sync_store.dart';
import 'package:orderbooker/state/app_state.dart';

/// Test-only fixtures (never imported by lib/). The Rs. 8,700
/// canonical order is Paracetamol ×10 packs (640) + Vitamin C ×2
/// packs (1,150) for the Al-Madina shop (server id 1).
const _token = '7|aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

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

Product _vtcProduct() => const Product(
      id: '7229',
      serverId: 7229,
      name: 'Vitamin C Tablets',
      generic: 'Vitamin C',
      code: 'VTC-014',
      category: 'Tablets',
      unitsPerPack: 24,
      packPrice: 1150,
      unitPrice: 48,
      packsAvailable: 12,
      unitsAvailable: 288,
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

Shop _cityPharmacy() => const Shop(
      id: '2',
      serverId: 2,
      name: 'City Pharmacy',
      owner: '',
      phone: '0302-4455667',
      area: 'Main Bazaar',
      distanceKm: 0,
      lastOrder: null,
      approved: true,
      status: 'active',
    );

ServerOrder _serverOrder({String status = 'received'}) =>
    ServerOrder.fromJson({
      'id': 42,
      'reference': 'ORD-2026-0001',
      'booker_user_id': 28,
      'customer_id': 1,
      'status': status,
      'delivery_note': 'Leave at the counter',
      'estimated_total': 8700,
      'idempotency_key': 'key-1',
      'sale_invoice_id': null,
      'sale_invoice': null,
      'rejected_reason': null,
      'over_stock': false,
      'lines': [
        {
          'id': 1,
          'product_id': 3116,
          'product_name': 'Paracetamol Tablets',
          'product_code': 'PCT-001',
          'pack_size': 10,
          'pack_quantity': 10,
          'unit_quantity': 0,
          'pack_price': 640,
          'line_total': 6400,
          'needs_stock_confirmation': false,
          'trade_scheme_id': null,
        },
        {
          'id': 2,
          'product_id': 7229,
          'product_name': 'Vitamin C Tablets',
          'product_code': 'VTC-014',
          'pack_size': 24,
          'pack_quantity': 2,
          'unit_quantity': 0,
          'pack_price': 1150,
          'line_total': 2300,
          'needs_stock_confirmation': false,
          'trade_scheme_id': null,
        },
      ],
      'timeline': [
        {'status': 'received', 'at': '2026-12-05 10:00:00'},
      ],
      'received_at': '2026-12-05 10:00:00',
      'under_review_at': null,
      'accepted_at': null,
      'rejected_at': null,
      'packing_at': null,
      'invoiced_at': null,
      'dispatched_at': null,
      'delivered_at': null,
      'cancelled_at': null,
      'created_at': '2026-12-05 10:00:00',
      'updated_at': '2026-12-05 10:00:00',
    });

/// AppState wired to a MockClient HTTP layer + an in-memory device
/// token, so submit/edit/cancel run against the real state code
/// without a server.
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
    syncStore: syncStore ?? SyncStore(directory: await Directory.systemTemp.createTemp('orderbooker-cart-')),
  );
}

void main() {
  group('formatMoney', () {
    test('whole rupees get thousands separators, no decimals', () {
      expect(formatMoney(8700), 'Rs. 8,700');
      expect(formatMoney(640), 'Rs. 640');
      expect(formatMoney(0), 'Rs. 0');
    });

    test('fractional rupees keep two decimals', () {
      expect(formatMoney(8.5), 'Rs. 8.50');
      expect(formatMoney(1150.25), 'Rs. 1,150.25');
    });
  });

  group('cart totals', () {
    test('Paracetamol x10 packs + Vitamin C x2 packs = Rs. 8,700', () {
      final state = AppState();
      state.startOrderFor(_alMadina());
      state.addToCart(_pctProduct(), UnitKind.pack, 10);
      state.addToCart(_vtcProduct(), UnitKind.pack, 2);
      expect(state.cartLineCount, 2);
      expect(state.cartPackCount, 12);
      expect(state.cartUnitCount, 0);
      expect(state.cartTotal, 8700);
      expect(formatMoney(state.cartTotal), 'Rs. 8,700');
    });

    test('adding the same product+unit merges into one line', () {
      final state = AppState();
      state.addToCart(_pctProduct(), UnitKind.pack, 3);
      state.addToCart(_pctProduct(), UnitKind.pack, 7);
      expect(state.cartLineCount, 1);
      expect(state.cartLines.single.qty, 10);
      expect(state.cartTotal, 6400);
    });

    test('packs and units of the same product are separate lines', () {
      final state = AppState();
      state.addToCart(_pctProduct(), UnitKind.pack, 1);
      state.addToCart(_pctProduct(), UnitKind.unit, 5);
      expect(state.cartLineCount, 2);
      expect(state.cartTotal, 640 + 5 * 64);
    });

    test('unit pricing: ORS unit is Rs. 8.50', () {
      const ors = Product(
        id: '10259',
        serverId: 10259,
        name: 'ORS Sachets',
        generic: 'ORS',
        code: 'ORS-030',
        category: 'Sachets',
        unitsPerPack: 100,
        packPrice: 850,
        unitPrice: 8.50,
        packsAvailable: 0,
        unitsAvailable: 0,
        hasPhoto: false,
      );
      final state = AppState();
      state.addToCart(ors, UnitKind.unit, 10);
      expect(state.cartTotal, 85);
      expect(formatMoney(state.cartTotal), 'Rs. 85');
    });

    test('over-stock is flagged, never clamped (Q4)', () {
      final state = AppState();
      // Vitamin C has only 12 packs available; 20 is allowed with warning.
      state.addToCart(_vtcProduct(), UnitKind.pack, 20);
      expect(state.cartLines.single.qty, 20);
      expect(state.cartLines.single.needsStockConfirmation, isTrue);
      expect(state.cartHasOverStockWarning, isTrue);
      expect(state.cartTotal, 20 * 1150);
    });

    test('in-stock quantity has no warning', () {
      final state = AppState();
      state.addToCart(_pctProduct(), UnitKind.pack, 10);
      expect(state.cartLines.single.needsStockConfirmation, isFalse);
    });

    test('setLineQty(0) removes the line', () {
      final state = AppState();
      state.addToCart(_pctProduct(), UnitKind.pack, 2);
      state.setLineQty(state.cartLines.single, 0);
      expect(state.cartLineCount, 0);
    });
  });

  group('drafts and shop-switch guard', () {
    test('cart persists as a draft and survives a reload', () async {
      final dir = await Directory.systemTemp.createTemp('orderbooker-draft-persist-');
      final store = SyncStore(directory: dir);
      final state = AppState(syncStore: store);
      state.startOrderFor(_alMadina());
      state.addToCart(_pctProduct(), UnitKind.pack, 10);
      state.addToCart(_vtcProduct(), UnitKind.pack, 2);
      // The draft write is fire-and-forget from the cart methods;
      // give the file write a moment, then reload from disk.
      await Future<void>.delayed(const Duration(milliseconds: 200));
      final reloaded = AppState(syncStore: store);
      await reloaded.loadCachedData();
      expect(reloaded.drafts.length, 1);
      expect(reloaded.drafts.first.shopName, 'Al-Madina Medical Store');
      expect(reloaded.drafts.first.total, 8700);
      expect(reloaded.drafts.first.idempotencyKey.isNotEmpty, isTrue);
      expect(state.draftCount, 1);
    });

    test('shop switch with a non-empty cart needs the guard', () async {
      final state = AppState();
      state.startOrderFor(_alMadina());
      state.addToCart(_pctProduct(), UnitKind.pack, 2);
      expect(state.shopSwitchNeedsGuard(_cityPharmacy()), isTrue);
      expect(state.shopSwitchNeedsGuard(_alMadina()), isFalse);

      await state.saveDraftAndSwitch(_cityPharmacy());
      expect(state.currentShop?.id, '2');
      expect(state.cartLineCount, 0);
      expect(state.drafts.length, 1);
      expect(state.drafts.first.shopName, 'Al-Madina Medical Store');

      state.loadDraft(state.drafts.first);
      expect(state.currentShop?.id, '1');
      expect(state.cartTotal, 1280);
    });

    test('discard-and-switch drops the cart without saving a draft', () {
      final state = AppState();
      state.startOrderFor(_alMadina());
      state.addToCart(_pctProduct(), UnitKind.pack, 2);
      state.discardAndSwitch(_cityPharmacy());
      expect(state.currentShop?.id, '2');
      expect(state.cartLineCount, 0);
      expect(state.drafts, isEmpty);
    });

    test('reorder copies a server order into a new draft cart', () {
      final state = AppState();
      state.reorder(_serverOrder());
      expect(state.currentShop, isNull,
          reason: 'shop 1 is not synced in this bare state');
      expect(state.cartLineCount, 2);
      expect(state.cartTotal, 8700);
    });
  });

  group('submit / edit / cancel through AppState (mock HTTP)', () {
    test('submit returns the server reference and clears the cart', () async {
      final state = await _testState(
        handler: (request) async => http.Response(
          jsonEncode({
            'id': 42,
            'reference': 'ORD-2026-0001',
            'booker_user_id': 28,
            'customer_id': 1,
            'status': 'received',
            'delivery_note': null,
            'estimated_total': 8700,
            'idempotency_key': 'key-1',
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
          }),
          201,
        ),
      );
      state.startOrderFor(_alMadina());
      state.addToCart(_pctProduct(), UnitKind.pack, 10);
      state.addToCart(_vtcProduct(), UnitKind.pack, 2);
      final outcome = await state.submitCurrentOrder();
      expect(outcome.kind, SubmitOutcomeKind.submitted);
      expect(outcome.order?.reference, 'ORD-2026-0001');
      expect(outcome.order?.status, 'received');
      expect(state.cartLineCount, 0);
      expect(state.orders.first.reference, 'ORD-2026-0001');
      expect(state.drafts, isEmpty);
    });

    test('price conflict keeps the draft and its old prices', () async {
      final state = await _testState(
        handler: (request) async => http.Response(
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
        ),
      );
      state.startOrderFor(_alMadina());
      state.addToCart(_pctProduct(), UnitKind.pack, 10);
      final outcome = await state.submitCurrentOrder();
      expect(outcome.kind, SubmitOutcomeKind.priceConflict);
      expect(outcome.conflicts?.first.packPriceCurrent, 700);
      // Draft preserved with the old snapshot — nothing submitted.
      expect(state.cartLineCount, 1);
      expect(state.cartLines.single.product.packPrice, 640);
      expect(state.orders, isEmpty);
    });

    test('network failure after send → unknown outcome, draft kept', () async {
      final state = await _testState(
        handler: (request) async =>
            throw const SocketException('unreachable'),
      );
      state.startOrderFor(_alMadina());
      state.addToCart(_pctProduct(), UnitKind.pack, 10);
      final outcome = await state.submitCurrentOrder();
      expect(outcome.kind, SubmitOutcomeKind.unknown);
      expect(
        outcome.message,
        contains('Check order status before submitting again'),
      );
      expect(state.cartLineCount, 1);
      expect(state.orders, isEmpty);
    });

    test('checkSubmissionStatus finds the order and clears the draft', () async {
      var calls = 0;
      var sentKey = '';
      final state = await _testState(
        handler: (request) async {
          calls++;
          if (request.method == 'POST') {
            sentKey =
                (jsonDecode(request.body) as Map<String, dynamic>)['idempotency_key']
                        ?.toString() ??
                    '';
            throw const SocketException('unreachable');
          }
          // GET /api/booker/order-requests — the order IS there.
          return http.Response(
            jsonEncode({
              'data': [
                {
                  'id': 42,
                  'reference': 'ORD-2026-0001',
                  'booker_user_id': 28,
                  'customer_id': 1,
                  'status': 'received',
                  'delivery_note': null,
                  'estimated_total': 6400,
                  'idempotency_key': sentKey,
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
                },
              ],
              'current_page': 1,
              'last_page': 1,
              'per_page': 100,
              'total': 1,
            }),
            200,
          );
        },
      );
      state.startOrderFor(_alMadina());
      state.addToCart(_pctProduct(), UnitKind.pack, 10);
      final unknown = await state.submitCurrentOrder();
      expect(unknown.kind, SubmitOutcomeKind.unknown);
      final found = await state.checkSubmissionStatus();
      expect(found?.reference, 'ORD-2026-0001');
      expect(state.cartLineCount, 0);
      expect(calls, 2);
    });

    test('cancelOrder marks the server order Cancelled', () async {
      final state = await _testState(
        handler: (request) async => http.Response(
          jsonEncode({
            'id': 42,
            'reference': 'ORD-2026-0001',
            'booker_user_id': 28,
            'customer_id': 1,
            'status': 'cancelled',
            'delivery_note': null,
            'estimated_total': 8700,
            'idempotency_key': 'key-1',
            'sale_invoice_id': null,
            'sale_invoice': null,
            'rejected_reason': null,
            'over_stock': false,
            'lines': [],
            'timeline': [
              {'status': 'received', 'at': '2026-12-05 10:00:00'},
              {'status': 'cancelled', 'at': '2026-12-05 10:30:00'},
            ],
            'received_at': '2026-12-05 10:00:00',
            'cancelled_at': '2026-12-05 10:30:00',
            'created_at': '2026-12-05 10:00:00',
            'updated_at': '2026-12-05 10:30:00',
          }),
          200,
        ),
      );
      state.ordersRepo.upsert(_serverOrder());
      final cancelled = await state.cancelOrder(state.orders.first);
      expect(cancelled.status, 'cancelled');
      expect(cancelled.isCancelled, isTrue);
      expect(state.orders.first.status, 'cancelled');
    });
  });
}
