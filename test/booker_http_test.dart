import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:orderbooker/services/api_contract.dart';
import 'package:orderbooker/services/booker_http.dart';

final _token = '7|aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

BookerHttpClient _client(Future<http.Response> Function(http.Request) h) {
  return BookerHttpClient(
    baseUrl: 'http://test.invalid',
    client: MockClient(h),
  );
}

void main() {
  group('verifyPin (contract §4.2)', () {
    test('200 valid returns the booker', () async {
      final client = _client((request) async {
        expect(request.method, 'POST');
        expect(request.url.path, BookerApi.authPin);
        expect(
          request.headers['Authorization'],
          'Bearer $_token',
        );
        expect(request.body, contains('"pin_code":"4829"'));
        return http.Response(
          '{"valid": true, "booker": {"id": 28, "name": "TEST", '
          '"email": "t@karobar.local"}}',
          200,
        );
      });
      final result = await client.verifyPin(
        deviceToken: _token,
        pin: '4829',
      );
      expect(result.valid, isTrue);
      expect(result.bookerId, 28);
      expect(result.bookerName, 'TEST');
      expect(result.locked, isFalse);
    });

    test('422 wrong PIN returns valid:false', () async {
      final client = _client((request) async {
        return http.Response(
          '{"message": "Invalid 4-digit PIN. Please check and try again.", '
          '"requires_operator_pin": true, "module": "booker"}',
          422,
        );
      });
      final result = await client.verifyPin(
        deviceToken: _token,
        pin: '0000',
      );
      expect(result.valid, isFalse);
      expect(result.locked, isFalse);
    });

    test('429 locked parses the wait seconds', () async {
      final client = _client((request) async {
        return http.Response(
          '{"message": "Too many invalid PIN attempts. Please wait '
          '45 seconds."}',
          429,
        );
      });
      final result = await client.verifyPin(
        deviceToken: _token,
        pin: '0000',
      );
      expect(result.valid, isFalse);
      expect(result.locked, isTrue);
      expect(result.retryAfterSeconds, 45);
    });

    test('401 maps to session_expired', () async {
      final client = _client((request) async {
        return http.Response('{"message": "Unauthenticated."}', 401);
      });
      await expectLater(
        client.verifyPin(deviceToken: _token, pin: '4829'),
        throwsA(
          isA<BookerHttpFailure>().having(
            (e) => e.code,
            'code',
            BookerErrorCodes.sessionExpired,
          ),
        ),
      );
    });
  });

  group('fetchSyncState (contract §4.2)', () {
    test('200 returns the stamps', () async {
      final client = _client((request) async {
        expect(request.method, 'GET');
        expect(request.url.path, BookerApi.syncState);
        return http.Response(
          '{"business_name": "CITY PHARMACY", "booker": {"id": 28, '
          '"name": "TEST"}, "catalogue_version": "14203:2026-12-04 06:29:13", '
          '"shops_version": "4", "schemes_version": "3:2026-12-04 06:29:13", '
          '"stock_as_of": "2026-12-04T10:00:00.000Z"}',
          200,
        );
      });
      final stamps = await client.fetchSyncState(deviceToken: _token);
      expect(stamps.businessName, 'CITY PHARMACY');
      expect(stamps.bookerName, 'TEST');
      expect(stamps.catalogueVersion, '14203:2026-12-04 06:29:13');
      expect(stamps.shopsVersion, '4');
      expect(stamps.stockAsOf, isNotEmpty);
    });

    test('401 maps to session_expired', () async {
      final client = _client((request) async {
        return http.Response('{"message": "Unauthenticated."}', 401);
      });
      await expectLater(
        client.fetchSyncState(deviceToken: _token),
        throwsA(
          isA<BookerHttpFailure>().having(
            (e) => e.code,
            'code',
            BookerErrorCodes.sessionExpired,
          ),
        ),
      );
    });
  });

  group('disconnect (contract §4.2)', () {
    test('200 disconnects', () async {
      var called = false;
      final client = _client((request) async {
        expect(request.method, 'POST');
        expect(request.url.path, BookerApi.pairingDisconnect);
        called = true;
        return http.Response('{"disconnected": true}', 200);
      });
      await client.disconnect(deviceToken: _token);
      expect(called, isTrue);
    });

    test('401 maps to session_expired', () async {
      final client = _client((request) async {
        return http.Response('{"message": "Unauthenticated."}', 401);
      });
      await expectLater(
        client.disconnect(deviceToken: _token),
        throwsA(
          isA<BookerHttpFailure>().having(
            (e) => e.code,
            'code',
            BookerErrorCodes.sessionExpired,
          ),
        ),
      );
    });
  });

  group('configuration', () {
    test('empty baseUrl means not configured', () {
      expect(BookerHttpClient(baseUrl: '').isConfigured, isFalse);
      expect(
        BookerHttpClient(baseUrl: 'http://test.invalid').isConfigured,
        isTrue,
      );
    });
  });
}
