import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:orderbooker/models.dart';
import 'package:orderbooker/services/api_contract.dart';
import 'package:orderbooker/services/booker_api_client.dart';
import 'package:orderbooker/services/booker_http.dart';
import 'package:orderbooker/services/sync_store.dart';

/// Test-only fixtures (never imported by lib/): two products + one
/// shop + one server order, in the exact wire shapes of
/// api-contract.md §4.2. The Rs. 8,700 canonical order is
/// Paracetamol ×10 packs (640) + Vitamin C ×2 packs (1,150).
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

Map<String, dynamic> _orderJson({
  String reference = 'ORD-2026-0001',
  String status = 'received',
  int id = 42,
  String idempotencyKey = 'key-1',
  double estimatedTotal = 8700,
  List<Map<String, dynamic>>? lines,
  List<Map<String, dynamic>>? timeline,
}) =>
    {
      'id': id,
      'reference': reference,
      'booker_user_id': 28,
      'customer_id': 1,
      'status': status,
      'delivery_note': 'Leave at the counter',
      'estimated_total': estimatedTotal,
      'idempotency_key': idempotencyKey,
      'sale_invoice_id': null,
      'sale_invoice': null,
      'rejected_reason': null,
      'over_stock': false,
      'lines': lines ??
          [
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
      'timeline': timeline ??
          [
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
    };

BookerApiClient _apiClient(
  Future<http.Response> Function(http.Request) handler,
) {
  return BookerApiClient(
    http: BookerHttpClient(
      baseUrl: 'http://test.invalid',
      client: MockClient(handler),
    ),
    deviceToken: () async => _token,
  );
}

void main() {
  group('ServerOrder.fromJson', () {
    test('maps reference, status, lines, timeline, totals', () {
      final order = ServerOrder.fromJson(_orderJson());
      expect(order.reference, 'ORD-2026-0001');
      expect(order.status, 'received');
      expect(order.statusLabel, 'Received');
      expect(order.isEditable, isTrue);
      expect(order.estimatedTotal, 8700);
      expect(order.lines.length, 2);
      expect(order.lines.first.productName, 'Paracetamol Tablets');
      expect(order.lines.first.qty, 10);
      expect(order.lines.first.unit, UnitKind.pack);
      expect(order.totalPacks, 12);
      expect(order.timeline.length, 1);
      expect(order.timeline.first.status, 'received');
      expect(order.filterBucket, 'submitted');
    });

    test('filter buckets map only to real server states', () {
      expect(
        ServerOrder.fromJson(_orderJson(status: 'under_review')).filterBucket,
        'submitted',
      );
      expect(
        ServerOrder.fromJson(_orderJson(status: 'packing')).filterBucket,
        'processing',
      );
      expect(
        ServerOrder.fromJson(_orderJson(status: 'invoiced')).filterBucket,
        'processing',
      );
      expect(
        ServerOrder.fromJson(_orderJson(status: 'delivered')).filterBucket,
        'completed',
      );
      expect(
        ServerOrder.fromJson(_orderJson(status: 'cancelled')).filterBucket,
        'rejected',
      );
      expect(
        ServerOrder.fromJson(_orderJson(status: 'rejected')).filterBucket,
        'rejected',
      );
      expect(
        ServerOrder.fromJson(_orderJson(status: 'accepted')).isEditable,
        isFalse,
      );
      expect(
        ServerOrder.fromJson(_orderJson(status: 'delivered')).isEditable,
        isFalse,
      );
    });

    test('over-stock line is flagged on the server order', () {
      final order = ServerOrder.fromJson(_orderJson(
        lines: [
          {
            'id': 1,
            'product_id': 3116,
            'product_name': 'Paracetamol Tablets',
            'product_code': 'PCT-001',
            'pack_size': 10,
            'pack_quantity': 60,
            'unit_quantity': 0,
            'pack_price': 640,
            'line_total': 38400,
            'needs_stock_confirmation': true,
            'trade_scheme_id': null,
          },
        ],
        estimatedTotal: 38400,
      ));
      expect(order.overStock, isTrue);
      expect(order.lines.first.needsStockConfirmation, isTrue);
    });
  });

  group('CartLine submit shape', () {
    test('pack line sends pack_quantity + pack_price snapshot', () {
      final json = CartLine(
        product: _pctProduct(),
        unit: UnitKind.pack,
        qty: 10,
      ).toSubmitJson();
      expect(json['product_id'], 3116);
      expect(json['pack_quantity'], 10);
      expect(json.containsKey('unit_quantity'), isFalse);
      expect(json['pack_price'], 640);
    });

    test('unit line sends unit_quantity only', () {
      final json = CartLine(
        product: _pctProduct(),
        unit: UnitKind.unit,
        qty: 5,
      ).toSubmitJson();
      expect(json['unit_quantity'], 5);
      expect(json.containsKey('pack_quantity'), isFalse);
    });

    test('over-stock is flagged, never clamped (Q4)', () {
      final line = CartLine(
        product: _vtcProduct(),
        unit: UnitKind.pack,
        qty: 20,
      );
      expect(line.qty, 20);
      expect(line.needsStockConfirmation, isTrue);
      expect(line.lineTotal, 20 * 1150);
    });

    test('unknown stock is never shown as over-stock', () {
      const unknown = Product(
        id: '3116',
        serverId: 3116,
        name: 'Paracetamol Tablets',
        generic: '',
        code: 'PCT-001',
        category: '',
        unitsPerPack: 10,
        packPrice: 640,
        unitPrice: 64,
        packsAvailable: 0,
        unitsAvailable: 0,
        hasPhoto: false,
        stockKnown: false,
      );
      final line = CartLine(product: unknown, unit: UnitKind.pack, qty: 5);
      expect(line.needsStockConfirmation, isFalse);
    });
  });

  group('BookerApiClient order-requests', () {
    test('submit 201 returns the server order, not already-submitted', () async {
      final api = _apiClient(
        (request) async {
          expect(request.method, 'POST');
          expect(request.url.path, '/api/booker/order-requests');
          final body = jsonDecode(request.body) as Map<String, dynamic>;
          expect(body['idempotency_key'], 'key-1');
          expect(body['customer_id'], 1);
          expect(body.containsKey('estimated_total'), isFalse,
              reason: 'the server computes the total');
          expect((body['lines'] as List).length, 2);
          return http.Response(jsonEncode(_orderJson()), 201);
        },
      );
      final result = await api.submitOrder(
        idempotencyKey: 'key-1',
        customerId: 1,
        lines: [
          CartLine(product: _pctProduct(), unit: UnitKind.pack, qty: 10),
          CartLine(product: _vtcProduct(), unit: UnitKind.pack, qty: 2),
        ],
        deliveryNote: 'Leave at the counter',
      );
      expect(result.order.reference, 'ORD-2026-0001');
      expect(result.order.status, 'received');
      expect(result.alreadySubmitted, isFalse);
    });

    test('same idempotency key twice returns the original (200)', () async {
      final api = _apiClient(
        (request) async => http.Response(
          jsonEncode({..._orderJson(), 'already_submitted': true}),
          200,
        ),
      );
      final result = await api.submitOrder(
        idempotencyKey: 'key-1',
        customerId: 1,
        lines: [
          CartLine(product: _pctProduct(), unit: UnitKind.pack, qty: 10),
        ],
      );
      expect(result.alreadySubmitted, isTrue);
      expect(result.order.reference, 'ORD-2026-0001');
    });

    test('price moved since sync → 409 price_conflict, no order', () async {
      final api = _apiClient(
        (request) async => http.Response(
          jsonEncode({
            'message':
                'Prices have changed since you synced. Review the new prices and submit again.',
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
      try {
        await api.submitOrder(
          idempotencyKey: 'key-1',
          customerId: 1,
          lines: [
            CartLine(product: _pctProduct(), unit: UnitKind.pack, qty: 10),
          ],
        );
        fail('expected a price-conflict failure');
      } on BookerHttpFailure catch (e) {
        expect(e.code, BookerErrorCodes.priceConflict);
        expect(e.priceConflicts, hasLength(1));
        expect(e.priceConflicts!.first.packPriceSent, 640);
        expect(e.priceConflicts!.first.packPriceCurrent, 700);
        expect(e.priceConflicts!.first.productName, 'Paracetamol Tablets');
      }
    });

    test('same key + different payload → 409 payload_mismatch', () async {
      final api = _apiClient(
        (request) async => http.Response(
          jsonEncode({
            'message':
                'Idempotency key already used for a different order (ORD-2026-0001) - start a new order instead of retrying this one.',
            'already_submitted': true,
            'payload_mismatch': true,
          }),
          409,
        ),
      );
      await expectLater(
        () => api.submitOrder(
          idempotencyKey: 'key-1',
          customerId: 1,
          lines: [
            CartLine(product: _pctProduct(), unit: UnitKind.pack, qty: 1),
          ],
        ),
        throwsA(
          isA<BookerHttpFailure>().having(
            (e) => e.code,
            'code',
            BookerErrorCodes.payloadMismatch,
          ),
        ),
      );
    });

    test('shop not on the route → 422 validation_failed', () async {
      final api = _apiClient(
        (request) async => http.Response(
          jsonEncode({
            'message': 'That shop is not on your route.',
            'errors': {
              'customer_id': ['That shop is not on your route.'],
            },
          }),
          422,
        ),
      );
      await expectLater(
        () => api.submitOrder(
          idempotencyKey: 'key-1',
          customerId: 999,
          lines: [
            CartLine(product: _pctProduct(), unit: UnitKind.pack, qty: 1),
          ],
        ),
        throwsA(
          isA<BookerHttpFailure>().having(
            (e) => e.code,
            'code',
            BookerErrorCodes.validationFailed,
          ),
        ),
      );
    });

    test('network failure after send → server_unreachable (unknown outcome)', () async {
      final api = _apiClient(
        (request) async => throw const SocketException('unreachable'),
      );
      await expectLater(
        () => api.submitOrder(
          idempotencyKey: 'key-1',
          customerId: 1,
          lines: [
            CartLine(product: _pctProduct(), unit: UnitKind.pack, qty: 1),
          ],
        ),
        throwsA(
          isA<BookerHttpFailure>().having(
            (e) => e.code,
            'code',
            BookerErrorCodes.serverUnreachable,
          ),
        ),
      );
    });

    test('list pages through (Laravel-flat) and maps statuses', () async {
      final api = _apiClient((request) async {
        final page = int.parse(request.url.queryParameters['page'] ?? '1');
        final rows = page == 1
            ? [_orderJson(id: 42), _orderJson(id: 41, reference: 'ORD-2026-0002', status: 'packing')]
            : [_orderJson(id: 40, reference: 'ORD-2026-0003', status: 'delivered')];
        return http.Response(
          jsonEncode({
            'data': rows,
            'current_page': page,
            'last_page': 2,
            'per_page': 100,
            'total': 3,
          }),
          200,
        );
      });
      final orders = await api.fetchAllOrders();
      expect(orders.length, 3);
      expect(orders.map((o) => o.reference), [
        'ORD-2026-0001',
        'ORD-2026-0002',
        'ORD-2026-0003',
      ]);
      expect(orders[1].filterBucket, 'processing');
      expect(orders[2].filterBucket, 'completed');
    });

    test('findOrderByIdempotencyKey scans the own list', () async {
      final api = _apiClient((request) async => http.Response(
            jsonEncode({
              'data': [_orderJson()],
              'current_page': 1,
              'last_page': 1,
              'per_page': 100,
              'total': 1,
            }),
            200,
          ));
      expect(
        (await api.findOrderByIdempotencyKey('key-1'))?.reference,
        'ORD-2026-0001',
      );
      expect(await api.findOrderByIdempotencyKey('no-such-key'), isNull);
    });

    test('edit 200 returns the updated order', () async {
      final api = _apiClient((request) async {
        expect(request.method, 'PUT');
        expect(request.url.path, '/api/booker/order-requests/42');
        return http.Response(jsonEncode(_orderJson(status: 'under_review')), 200);
      });
      final updated = await api.editOrder(
        id: 42,
        lines: [
          CartLine(product: _pctProduct(), unit: UnitKind.pack, qty: 5),
        ],
      );
      expect(updated.status, 'under_review');
    });

    test('edit after accept → 422 Contact the order desk', () async {
      final api = _apiClient((request) async => http.Response(
            jsonEncode({
              'message':
                  'This order can no longer be edited. Contact the order desk.',
            }),
            422,
          ));
      try {
        await api.editOrder(
          id: 42,
          lines: [
            CartLine(product: _pctProduct(), unit: UnitKind.pack, qty: 5),
          ],
        );
        fail('expected a 422');
      } on BookerHttpFailure catch (e) {
        expect(e.code, BookerErrorCodes.validationFailed);
        expect(e.message, contains('Contact the order desk'));
      }
    });

    test('cancel 200 returns cancelled; cancel after accept → 422', () async {
      var calls = 0;
      final api = _apiClient((request) async {
        calls++;
        if (calls == 1) {
          return http.Response(jsonEncode(_orderJson(status: 'cancelled')), 200);
        }
        return http.Response(
          jsonEncode({
            'message':
                'This order can no longer be cancelled. Contact the order desk.',
          }),
          422,
        );
      });
      final cancelled = await api.cancelOrder(42);
      expect(cancelled.status, 'cancelled');
      expect(cancelled.isCancelled, isTrue);
      expect(cancelled.isEditable, isFalse);
      await expectLater(
        () => api.cancelOrder(42),
        throwsA(
          isA<BookerHttpFailure>().having(
            (e) => e.message,
            'message',
            contains('Contact the order desk'),
          ),
        ),
      );
    });

    test('fetchOrder returns one order + timeline', () async {
      final api = _apiClient((request) async => http.Response(
            jsonEncode(_orderJson(status: 'packing', timeline: [
              {'status': 'received', 'at': '2026-12-05 10:00:00'},
              {'status': 'under_review', 'at': '2026-12-05 10:05:00'},
              {'status': 'accepted', 'at': '2026-12-05 10:10:00'},
              {'status': 'packing', 'at': '2026-12-05 10:20:00'},
            ])),
            200,
          ));
      final order = await api.fetchOrder(42);
      expect(order.timeline.length, 4);
      expect(order.timeline.last.status, 'packing');
    });
  });

  group('OrderDraft persistence (SyncStore)', () {
    test('draft round-trips: shop, lines, key, timestamps', () async {
      final dir = await Directory.systemTemp.createTemp('orderbooker-draft-');
      final store = SyncStore(directory: dir);
      final draft = OrderDraft(
        id: 'draft-1',
        shopId: 1,
        shopName: 'Al-Madina Medical Store',
        lines: [
          CartLine(product: _pctProduct(), unit: UnitKind.pack, qty: 10),
          CartLine(product: _vtcProduct(), unit: UnitKind.pack, qty: 2),
        ],
        idempotencyKey: 'key-1',
        createdAt: DateTime(2026, 12, 5, 9, 0),
        updatedAt: DateTime(2026, 12, 5, 9, 5),
        deliveryNote: 'Leave at the counter',
      );
      await store.saveDrafts([draft]);
      final loaded = await store.loadDrafts();
      expect(loaded.length, 1);
      expect(loaded.first.shopName, 'Al-Madina Medical Store');
      expect(loaded.first.total, 8700);
      expect(loaded.first.idempotencyKey, 'key-1');
      expect(loaded.first.deliveryNote, 'Leave at the counter');
      expect(loaded.first.lines.first.product.serverId, 3116);
    });

    test('orders cache round-trips server orders', () async {
      final dir = await Directory.systemTemp.createTemp('orderbooker-orders-');
      final store = SyncStore(directory: dir);
      await store.saveOrders([ServerOrder.fromJson(_orderJson())]);
      final loaded = await store.loadOrders();
      expect(loaded.length, 1);
      expect(loaded.first.reference, 'ORD-2026-0001');
      expect(loaded.first.lines.length, 2);
      await store.clearAll();
      expect(await store.loadOrders(), isEmpty);
      expect(await store.loadDrafts(), isEmpty);
    });
  });
}
