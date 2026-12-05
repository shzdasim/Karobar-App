import 'package:flutter_test/flutter_test.dart';
import 'package:orderbooker/services/api_contract.dart';
import 'package:orderbooker/services/booker_api_client.dart';
import 'package:orderbooker/services/booker_http.dart';
import 'package:orderbooker/services/mailbox_service.dart';
import 'package:orderbooker/services/mailbox_transport.dart';

/// Correction 1 — mailbox transport tests.
///
/// The REAL [MailboxTransport] against the in-memory [FakeMailboxGateway]:
/// a test-side "watcher" answers request documents the way the PC watcher
/// does (same `done` + `http_status` + `body` shape). No Firebase, no
/// server. The live half is the Node harness
/// (`stage-2-sync-verify/verify-mailbox-live.cjs`, 27/27), which drives
/// the same protocol against live Firebase + the live server — a Dart-VM
/// live test is impossible (Firebase plugins do not run under
/// `flutter test`).
const _token = '1|test-device-token';

MailboxTransport _transport(
  FakeMailboxGateway gateway, {
  String? token,
  Duration responseTimeout = const Duration(seconds: 5),
}) {
  final mailbox = MailboxService(gateway: gateway);
  return MailboxTransport(
    mailbox: mailbox,
    deviceToken: () async => token ?? _token,
    deviceId: () async => 'test-device-id',
    responseTimeout: responseTimeout,
  );
}

/// Answers the Nth request document the transport wrote
/// ([FakeMailboxGateway] assigns ids `fake-doc-0`, `fake-doc-1`, … in
/// write order). Polls until the document exists, then writes the
/// watcher's answer over it — exactly what the PC watcher does.
Future<void> _answerRequest(
  FakeMailboxGateway gateway,
  int index, {
  required int httpStatus,
  required Map<String, dynamic> body,
}) async {
  final id = 'fake-doc-$index';
  for (var i = 0; i < 200; i++) {
    final doc = await gateway.readDocument(
      MailboxCollections.apiRequests,
      id,
    );
    if (doc != null) {
      gateway.answerDocument(MailboxCollections.apiRequests, id, {
        ...doc,
        MailboxFields.status: MailboxStatus.done,
        MailboxFields.httpStatus: httpStatus,
        MailboxFields.body: body,
      });
      return;
    }
    await Future.delayed(const Duration(milliseconds: 10));
  }
  throw StateError('mailbox request $id was never written');
}

/// Answers the Nth request with a watcher-side failure (`failed`).
Future<void> _failRequest(
  FakeMailboxGateway gateway,
  int index, {
  required String error,
  String message = '',
}) async {
  final id = 'fake-doc-$index';
  for (var i = 0; i < 200; i++) {
    final doc = await gateway.readDocument(
      MailboxCollections.apiRequests,
      id,
    );
    if (doc != null) {
      gateway.answerDocument(MailboxCollections.apiRequests, id, {
        ...doc,
        MailboxFields.status: MailboxStatus.failed,
        MailboxFields.error: error,
        MailboxFields.message: message,
      });
      return;
    }
    await Future.delayed(const Duration(milliseconds: 10));
  }
  throw StateError('mailbox request $id was never written');
}

Future<Map<String, dynamic>> _writtenRequest(
  FakeMailboxGateway gateway,
  int index,
) async {
  final doc = await gateway.readDocument(
    MailboxCollections.apiRequests,
    'fake-doc-$index',
  );
  return doc ?? {};
}

Map<String, dynamic> _stampsBody() => {
      'business_name': 'CITY PHARMACY',
      'booker': {'id': 28, 'name': 'Test Booker'},
      'catalogue_version': '14203:2026-12-05 08:25:44',
      'shops_version': '1',
      'schemes_version': '0:none',
      'stock_as_of': '2026-12-05T10:00:00Z',
    };

Map<String, dynamic> _productRow(int id, String name) => {
      'id': id,
      'name': name,
      'product_code': 'CODE-$id',
      'barcode': 'BAR-$id',
      'formulation': '',
      'category': {'id': 1, 'name': 'Tablets'},
      'brand': {'id': 1, 'name': 'BrandA'},
      'pack_size': 10,
      'pack_sale_price': 100.0,
      'whole_sale_pack_price': 90.0,
      'pack_price': 90.0,
      'price_source': 'wholesale',
      'available_units': 100,
      'available_packs': 10,
      'stock_as_of': '2026-12-05T10:00:00Z',
      'image': null,
      'updated_at': '2026-12-05 08:00:00',
    };

void main() {
  group('MailboxTransport identity', () {
    test('needs no server address: isConfigured true, baseUrl empty',
        () {
      final transport = _transport(FakeMailboxGateway(online: true));
      expect(transport.isConfigured, isTrue);
      expect(transport.baseUrl, isEmpty);
    });

    test('setBaseUrl is a no-op (there is no address any more)', () {
      final transport = _transport(FakeMailboxGateway(online: true));
      transport.setBaseUrl('http://192.168.1.5:3001');
      expect(transport.baseUrl, isEmpty);
      expect(transport.isConfigured, isTrue);
    });
  });

  group('mailbox round trips', () {
    test('sync/state returns stamps; request doc carries type + identity',
        () async {
      final gateway = FakeMailboxGateway(online: true);
      final transport = _transport(gateway);
      final future = transport.fetchSyncState(deviceToken: _token);
      await _answerRequest(
        gateway,
        0,
        httpStatus: 200,
        body: _stampsBody(),
      );
      final stamps = await future;
      expect(stamps.businessName, 'CITY PHARMACY');
      expect(stamps.bookerName, 'Test Booker');
      expect(stamps.catalogueVersion, '14203:2026-12-05 08:25:44');
      final written = await _writtenRequest(gateway, 0);
      expect(written[MailboxFields.type], MailboxRequestTypes.syncState);
      expect(written[MailboxFields.uid], 'fake-anonymous-uid');
      expect(written[MailboxFields.deviceId], 'test-device-id');
      expect(written[MailboxFields.deviceToken], _token);
      expect(written[MailboxFields.status], MailboxStatus.done);
    });

    test('catalogue page passes query params through', () async {
      final gateway = FakeMailboxGateway(online: true);
      final transport = _transport(gateway);
      final future = transport.getJson(
        BookerApi.catalogue,
        _token,
        query: {'page': '2', 'per_page': '100', 'customer_id': '12'},
      );
      await _answerRequest(
        gateway,
        0,
        httpStatus: 200,
        body: {
          'data': [_productRow(3116, 'PANADOL TABLET 500MG')],
          'current_page': 2,
          'last_page': 143,
          'per_page': 100,
          'total': 14203,
        },
      );
      final body = await future;
      expect((body['data'] as List).length, 1);
      final written = await _writtenRequest(gateway, 0);
      expect(written[MailboxFields.type], MailboxRequestTypes.catalogue);
      final params = written[MailboxFields.params] as Map;
      expect(params['page'], '2');
      expect(params['per_page'], '100');
      expect(params['customer_id'], '12');
    });

    test('shops, schemes, order list/get map to their types', () async {
      final gateway = FakeMailboxGateway(online: true);
      final transport = _transport(gateway);
      final shopsFuture = transport.getJson(BookerApi.shops, _token);
      await _answerRequest(gateway, 0, httpStatus: 200, body: {'data': []});
      await shopsFuture;
      expect(
        (await _writtenRequest(gateway, 0))[MailboxFields.type],
        MailboxRequestTypes.shops,
      );
      final schemesFuture = transport.getJson(BookerApi.schemes, _token);
      await _answerRequest(gateway, 1, httpStatus: 200, body: {'data': []});
      await schemesFuture;
      expect(
        (await _writtenRequest(gateway, 1))[MailboxFields.type],
        MailboxRequestTypes.schemes,
      );
      final listFuture = transport.getJson(BookerApi.orderRequests, _token);
      await _answerRequest(gateway, 2, httpStatus: 200, body: {'data': []});
      await listFuture;
      expect(
        (await _writtenRequest(gateway, 2))[MailboxFields.type],
        MailboxRequestTypes.orderList,
      );
      final getFuture = transport.getJson(
        '${BookerApi.orderRequests}/29',
        _token,
      );
      await _answerRequest(gateway, 3, httpStatus: 200, body: {'id': 29});
      await getFuture;
      final getWritten = await _writtenRequest(gateway, 3);
      expect(getWritten[MailboxFields.type], MailboxRequestTypes.orderGet);
      expect((getWritten[MailboxFields.params] as Map)['id'], '29');
    });

    test('order submit 201 → Response 201; resubmit 200 → Response 200',
        () async {
      final gateway = FakeMailboxGateway(online: true);
      final transport = _transport(gateway);
      final orderBody = {
        'id': 29,
        'reference': 'ORD-2026-0001',
        'status': 'received',
        'estimated_total': 1525.84,
      };
      final first = transport.postJsonStatus(
        BookerApi.orderRequests,
        _token,
        {'idempotency_key': 'k1', 'customer_id': 12, 'lines': []},
      );
      await _answerRequest(gateway, 0, httpStatus: 201, body: orderBody);
      final (res1, body1) = await first;
      expect(res1.statusCode, 201);
      expect(body1['reference'], 'ORD-2026-0001');
      expect(
        (await _writtenRequest(gateway, 0))[MailboxFields.type],
        MailboxRequestTypes.orderSubmit,
      );
      final second = transport.postJsonStatus(
        BookerApi.orderRequests,
        _token,
        {'idempotency_key': 'k1', 'customer_id': 12, 'lines': []},
      );
      await _answerRequest(
        gateway,
        1,
        httpStatus: 200,
        body: {...orderBody, 'already_submitted': true},
      );
      final (res2, body2) = await second;
      expect(res2.statusCode, 200);
      expect(body2['already_submitted'], isTrue);
    });

    test('order edit (PUT) and cancel map to their types', () async {
      final gateway = FakeMailboxGateway(online: true);
      final transport = _transport(gateway);
      final editFuture = transport.putJsonStatus(
        '${BookerApi.orderRequests}/29',
        _token,
        {'lines': []},
      );
      await _answerRequest(gateway, 0, httpStatus: 200, body: {'id': 29});
      await editFuture;
      final editWritten = await _writtenRequest(gateway, 0);
      expect(editWritten[MailboxFields.type], MailboxRequestTypes.orderEdit);
      expect((editWritten[MailboxFields.params] as Map)['id'], '29');
      final cancelFuture = transport.postJsonStatus(
        '${BookerApi.orderRequests}/29/cancel',
        _token,
        {},
      );
      await _answerRequest(
        gateway,
        1,
        httpStatus: 200,
        body: {'id': 29, 'status': 'cancelled'},
      );
      final (cancelRes, cancelBody) = await cancelFuture;
      expect(cancelRes.statusCode, 200);
      expect(cancelBody['status'], 'cancelled');
      expect(
        (await _writtenRequest(gateway, 1))[MailboxFields.type],
        MailboxRequestTypes.orderCancel,
      );
    });

    test('shop create 201 and disconnect 200', () async {
      final gateway = FakeMailboxGateway(online: true);
      final transport = _transport(gateway);
      final createFuture = transport.postJsonStatus(
        BookerApi.createShop,
        _token,
        {'name': 'New Shop'},
      );
      await _answerRequest(
        gateway,
        0,
        httpStatus: 201,
        body: {
          'shop': {'id': 99, 'name': 'New Shop', 'status': 'pending_approval'},
        },
      );
      final (createRes, _) = await createFuture;
      expect(createRes.statusCode, 201);
      expect(
        (await _writtenRequest(gateway, 0))[MailboxFields.type],
        MailboxRequestTypes.shopCreate,
      );
      final disconnectFuture = transport.disconnect(deviceToken: _token);
      await _answerRequest(
        gateway,
        1,
        httpStatus: 200,
        body: {'disconnected': true},
      );
      await disconnectFuture;
      expect(
        (await _writtenRequest(gateway, 1))[MailboxFields.type],
        MailboxRequestTypes.disconnect,
      );
    });
  });

  group('PIN over the mailbox', () {
    test('200 → valid with booker; 422 → valid:false (normal answer)',
        () async {
      final gateway = FakeMailboxGateway(online: true);
      final transport = _transport(gateway);
      final okFuture = transport.verifyPin(deviceToken: _token, pin: '4829');
      await _answerRequest(
        gateway,
        0,
        httpStatus: 200,
        body: {
          'valid': true,
          'booker': {'id': 28, 'name': 'Test Booker', 'email': 't@x.local'},
        },
      );
      final ok = await okFuture;
      expect(ok.valid, isTrue);
      expect(ok.bookerName, 'Test Booker');
      final badFuture = transport.verifyPin(deviceToken: _token, pin: '0000');
      await _answerRequest(gateway, 1, httpStatus: 422, body: {
        'message': 'Invalid 4-digit PIN. Please check and try again.',
      });
      final bad = await badFuture;
      expect(bad.valid, isFalse);
      expect(bad.locked, isFalse);
    });

    test('429 → locked with the wait parsed from the message', () async {
      final gateway = FakeMailboxGateway(online: true);
      final transport = _transport(gateway);
      final future = transport.verifyPin(deviceToken: _token, pin: '0000');
      await _answerRequest(gateway, 0, httpStatus: 429, body: {
        'message': 'Too many invalid PIN attempts. Please wait 45 seconds…',
      });
      final result = await future;
      expect(result.valid, isFalse);
      expect(result.locked, isTrue);
      expect(result.retryAfterSeconds, 45);
    });
  });

  group('error mapping matches HTTP exactly', () {
    test('401 → session_expired', () async {
      final gateway = FakeMailboxGateway(online: true);
      final transport = _transport(gateway);
      final future = transport.fetchSyncState(deviceToken: _token);
      await _answerRequest(gateway, 0, httpStatus: 401, body: {
        'message': 'Unauthenticated.',
      });
      await expectLater(
        future,
        throwsA(
          isA<BookerHttpFailure>().having(
            (e) => e.code,
            'code',
            BookerErrorCodes.sessionExpired,
          ),
        ),
      );
    });

    test('422 → validation_failed with the server errors map', () async {
      final gateway = FakeMailboxGateway(online: true);
      final transport = _transport(gateway);
      final future = transport.getJson(BookerApi.catalogue, _token);
      await _answerRequest(gateway, 0, httpStatus: 422, body: {
        'message': 'Shop is not on your route.',
        'errors': {
          'customer_id': ['Shop is not on your route.'],
        },
      });
      await expectLater(
        future,
        throwsA(
          isA<BookerHttpFailure>()
              .having((e) => e.code, 'code', BookerErrorCodes.validationFailed)
              .having(
                (e) => e.errors?['customer_id'],
                'errors',
                ['Shop is not on your route.'],
              ),
        ),
      );
    });

    test('409 price conflict → price_conflict with old/new prices',
        () async {
      final gateway = FakeMailboxGateway(online: true);
      final transport = _transport(gateway);
      final future = transport.postJson(
        BookerApi.orderRequests,
        _token,
        {'idempotency_key': 'k1', 'customer_id': 12, 'lines': []},
      );
      await _answerRequest(gateway, 0, httpStatus: 409, body: {
        'message': 'Prices have changed.',
        'price_conflicts': [
          {
            'product_id': 3116,
            'product_name': 'PANADOL TABLET 500MG',
            'pack_price_sent': 1.0,
            'pack_price_current': 762.92,
            'price_source': 'wholesale',
          },
        ],
      });
      await expectLater(
        future,
        throwsA(
          isA<BookerHttpFailure>()
              .having((e) => e.code, 'code', BookerErrorCodes.priceConflict)
              .having(
                (e) => e.priceConflicts?.first.packPriceCurrent,
                'current price',
                762.92,
              ),
        ),
      );
    });

    test('watcher failed answer → server_error with its message', () async {
      final gateway = FakeMailboxGateway(online: true);
      final transport = _transport(gateway);
      final future = transport.fetchSyncState(deviceToken: _token);
      await _failRequest(
        gateway,
        0,
        error: 'server_error',
        message: 'The shop server could not process this claim.',
      );
      await expectLater(
        future,
        throwsA(
          isA<BookerHttpFailure>().having(
            (e) => e.code,
            'code',
            BookerErrorCodes.serverError,
          ),
        ),
      );
    });

    test('unknown path → server_error (defensive mapping)', () async {
      final gateway = FakeMailboxGateway(online: true);
      final transport = _transport(gateway);
      await expectLater(
        transport.getJson('/api/booker/nope', _token),
        throwsA(
          isA<BookerHttpFailure>().having(
            (e) => e.code,
            'code',
            BookerErrorCodes.serverError,
          ),
        ),
      );
    });
  });

  group('mailbox unavailable', () {
    test('offline gateway → server_unreachable, nothing written', () async {
      final gateway = FakeMailboxGateway(online: false);
      final transport = _transport(gateway);
      await expectLater(
        transport.fetchSyncState(deviceToken: _token),
        throwsA(
          isA<BookerHttpFailure>().having(
            (e) => e.code,
            'code',
            BookerErrorCodes.serverUnreachable,
          ),
        ),
      );
      expect(
        await gateway.readDocument(MailboxCollections.apiRequests, 'fake-doc-0'),
        isNull,
      );
    });

    test('no device token → session_expired', () async {
      final gateway = FakeMailboxGateway(online: true);
      final transport = _transport(gateway, token: '');
      await expectLater(
        transport.fetchSyncState(deviceToken: ''),
        throwsA(
          isA<BookerHttpFailure>().having(
            (e) => e.code,
            'code',
            BookerErrorCodes.sessionExpired,
          ),
        ),
      );
    });

    test('watcher never answers → server_unreachable after the timeout',
        () async {
      final gateway = FakeMailboxGateway(online: true);
      final transport = _transport(
        gateway,
        responseTimeout: const Duration(milliseconds: 200),
      );
      await expectLater(
        transport.fetchSyncState(deviceToken: _token),
        throwsA(
          isA<BookerHttpFailure>().having(
            (e) => e.code,
            'code',
            BookerErrorCodes.serverUnreachable,
          ),
        ),
      );
    });
  });

  group('BookerApiClient over the mailbox (no client change needed)', () {
    test('fetchSyncState + catalogue page via the typed client', () async {
      final gateway = FakeMailboxGateway(online: true);
      final transport = _transport(gateway);
      final api = BookerApiClient(
        http: transport,
        deviceToken: () async => _token,
      );
      final stampsFuture = api.fetchSyncState();
      await _answerRequest(gateway, 0, httpStatus: 200, body: _stampsBody());
      final stamps = await stampsFuture;
      expect(stamps.catalogueVersion, '14203:2026-12-05 08:25:44');

      final pageFuture = api.fetchCataloguePage(page: 1, perPage: 100);
      await _answerRequest(gateway, 1, httpStatus: 200, body: {
        'data': [
          _productRow(3116, 'PANADOL TABLET 500MG'),
          _productRow(7229, 'PROTHIADEN 25MG'),
        ],
        'current_page': 1,
        'last_page': 1,
        'per_page': 100,
        'total': 2,
        'stock_as_of': '2026-12-05T10:00:00Z',
        'catalogue_version': '14203:2026-12-05 08:25:44',
      });
      final page = await pageFuture;
      expect(page.items.length, 2);
      expect(page.total, 2);
      expect(page.items.first.name, 'PANADOL TABLET 500MG');
      expect(page.items.first.packsAvailable, 10);
    });

    test('fetchAllShops via the typed client', () async {
      final gateway = FakeMailboxGateway(online: true);
      final transport = _transport(gateway);
      final api = BookerApiClient(
        http: transport,
        deviceToken: () async => _token,
      );
      final shopsFuture = api.fetchAllShops();
      await _answerRequest(gateway, 0, httpStatus: 200, body: {
        'data': [
          {
            'id': 12,
            'name': 'Test Shop',
            'phone': '03000000001',
            'address': 'Test Street',
            'latitude': 33.6,
            'longitude': 73.05,
            'status': 'active',
            'assigned_at': '2026-12-05 08:00:00',
            'last_order': null,
          },
        ],
        'current_page': 1,
        'last_page': 1,
        'per_page': 100,
        'total': 1,
      });
      final shops = await shopsFuture;
      expect(shops.length, 1);
      expect(shops.first.name, 'Test Shop');
      expect(shops.first.approved, isTrue);
    });
  });
}
