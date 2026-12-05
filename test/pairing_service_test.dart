import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:orderbooker/services/api_contract.dart';
import 'package:orderbooker/services/booker_http.dart';
import 'package:orderbooker/services/mailbox_service.dart';
import 'package:orderbooker/services/pairing_service.dart';
import 'package:orderbooker/services/shop_firebase_config.dart';

MailboxService _mailbox({bool online = true}) {
  return MailboxService(gateway: FakeMailboxGateway(online: online));
}

PairingService _pairing({bool online = true, BookerHttpClient? httpClient}) {
  return PairingService(
    mailbox: _mailbox(online: online),
    secureStore: MemorySecureStore(),
    bookerHttp: httpClient,
  );
}

/// TEST Firebase config for QR fixtures — obviously fake values,
/// labelled TEST, never a real shop's config.
Map<String, dynamic> _testFirebaseConfig({
  String projectId = 'test-shop-project',
}) {
  return {
    'apiKey': 'TEST-API-KEY',
    'authDomain': '$projectId.firebaseapp.com',
    'projectId': projectId,
    'storageBucket': '$projectId.firebasestorage.app',
    'messagingSenderId': '000000000000',
    'appId': '1:000000000000:web:0000000000000000000000',
  };
}

/// A TEST shop Firebase config object (same fake values as above).
ShopFirebaseConfig _testConfig({String projectId = 'test-shop-project'}) {
  return ShopFirebaseConfig.fromJson(
    _testFirebaseConfig(projectId: projectId),
  );
}

/// A contract-shaped QR payload (api-contract.md §2, multi-shop shape
/// `{v, project, b, c, e, firebase}`).
String _qrPayload({
  int minutesFromNow = 10,
  String project = 'test-shop-project',
  int version = 1,
  String code = '0123456789abcdef0123456789abcdef',
  Map<String, dynamic>? firebase,
  bool includeFirebase = true,
}) {
  final expiry = DateTime.now()
      .add(Duration(minutes: minutesFromNow))
      .millisecondsSinceEpoch;
  final payload = {
    'v': version,
    'project': project,
    'b': 'CITY PHARMACY',
    'c': code,
    'e': expiry,
  };
  if (includeFirebase) {
    payload['firebase'] =
        firebase ?? _testFirebaseConfig(projectId: project);
  }
  return jsonEncode(payload);
}

/// The watcher's success answer (api-contract.md §3.2).
Map<String, dynamic> _pairedAnswer({String token = '7|aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'}) {
  return {
    MailboxFields.status: MailboxStatus.paired,
    MailboxFields.deviceToken: token,
    MailboxFields.pairingId: 4,
    MailboxFields.booker: {
      MailboxFields.bookerId: 28,
      MailboxFields.bookerName: 'TEST-Booker-Stage1',
      MailboxFields.bookerEmail: 'test-stage1@karobar.local',
    },
    MailboxFields.businessName: 'CITY PHARMACY',
    MailboxFields.scope: [
      'view products, prices and stock',
      'view and add permitted shops',
      'send order requests',
    ],
    MailboxFields.scopeDoesNotInclude: [
      'create invoices',
      'take payments',
      'change stock',
    ],
  };
}

/// Runs a fake live claim to a paired state and returns the service.
/// The fake watcher answers with [_pairedAnswer].
Future<PairingService> _pairedService({
  BookerHttpClient? httpClient,
  String token = '7|aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
}) async {
  final gateway = FakeMailboxGateway(online: true);
  final pairing = PairingService(
    mailbox: MailboxService(gateway: gateway),
    secureStore: MemorySecureStore(),
    bookerHttp: httpClient,
  );
  pairing.beginPairing();
  pairing.acceptQr(_qrPayload());
  final future = pairing.confirmPairing();
  await Future<void>.delayed(const Duration(milliseconds: 50));
  gateway.answerDocument(
    MailboxCollections.pairingClaims,
    'fake-doc-0',
    _pairedAnswer(token: token),
  );
  await future;
  return pairing;
}

/// Fake gateway whose Firebase init throws: models a Firebase failure
/// on connect (bad config, no network at init). The failure leaves the
/// mailbox offlineDemo, as the real gateway reports after a Firebase
/// failure.
class _ThrowingConnectGateway extends FakeMailboxGateway {
  _ThrowingConnectGateway() : super(online: true);

  @override
  Future<MailboxAvailability> connectToProject(
    ShopFirebaseConfig config,
  ) async {
    online = false;
    throw StateError('Firebase init failed (TEST)');
  }
}

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
  });

  group('QR payload (contract §2)', () {
    test('accepts a valid QR and moves to confirmation', () {
      final pairing = _pairing();
      pairing.beginPairing();
      final payload = pairing.acceptQr(_qrPayload());
      expect(payload.businessName, 'CITY PHARMACY');
      expect(payload.project, 'test-shop-project');
      expect(payload.firebaseConfig.projectId, 'test-shop-project');
      expect(pairing.state, PairingState.awaitingConfirmation);
    });

    test('accepts a QR for any shop whose firebase config matches', () {
      // Multi-shop: there is no single baked-in project any more. Any
      // project is accepted as long as firebase.projectId == project.
      final pairing = _pairing();
      pairing.beginPairing();
      final payload = pairing.acceptQr(
        _qrPayload(project: 'test-other-shop'),
      );
      expect(payload.project, 'test-other-shop');
      expect(payload.firebaseConfig.projectId, 'test-other-shop');
      expect(pairing.state, PairingState.awaitingConfirmation);
    });

    test('rejects a QR without firebase as outdated', () {
      final pairing = _pairing();
      pairing.beginPairing();
      expect(
        () => pairing.acceptQr(_qrPayload(includeFirebase: false)),
        throwsA(
          isA<PairingFailure>()
              .having(
                (e) => e.code,
                'code',
                BookerErrorCodes.qrOutdated,
              )
              .having(
                (e) => e.message,
                'message',
                'This QR code is from an older version of Karobar-App. '
                'Ask the order desk to generate a fresh QR in Karobar-App.',
              ),
        ),
      );
      expect(pairing.state, PairingState.failed);
    });

    test('rejects a QR with an empty firebase field as outdated', () {
      final pairing = _pairing();
      pairing.beginPairing();
      final firebase = _testFirebaseConfig()..['apiKey'] = '';
      expect(
        () => pairing.acceptQr(_qrPayload(firebase: firebase)),
        throwsA(
          isA<PairingFailure>().having(
            (e) => e.code,
            'code',
            BookerErrorCodes.qrOutdated,
          ),
        ),
      );
      expect(pairing.state, PairingState.failed);
    });

    test('rejects a QR whose firebase project mismatches the project',
        () {
      final pairing = _pairing();
      pairing.beginPairing();
      expect(
        () => pairing.acceptQr(
          _qrPayload(
            project: 'test-shop-project',
            firebase: _testFirebaseConfig(
              projectId: 'test-other-project',
            ),
          ),
        ),
        throwsA(
          isA<PairingFailure>()
              .having(
                (e) => e.code,
                'code',
                BookerErrorCodes.codeInvalid,
              )
              .having(
                (e) => e.message,
                'message',
                'This QR code does not match its business. '
                'Ask the order desk for a fresh QR.',
              ),
        ),
      );
      expect(pairing.state, PairingState.failed);
    });

    test('parsed firebase config fields round-trip', () {
      final pairing = _pairing();
      pairing.beginPairing();
      final payload = pairing.acceptQr(_qrPayload());
      final config = payload.firebaseConfig;
      expect(config.apiKey, 'TEST-API-KEY');
      expect(config.authDomain, 'test-shop-project.firebaseapp.com');
      expect(config.projectId, 'test-shop-project');
      expect(
        config.storageBucket,
        'test-shop-project.firebasestorage.app',
      );
      expect(config.messagingSenderId, '000000000000');
      expect(config.appId, '1:000000000000:web:0000000000000000000000');
      // toJson -> fromJson is the exact shape persisted with a pairing.
      final roundTripped = ShopFirebaseConfig.fromJson(config.toJson());
      expect(roundTripped, config);
      expect(roundTripped.hashCode, config.hashCode);
    });

    test('v2 QR with the config under w parses directly', () {
      final pairing = _pairing();
      pairing.beginPairing();
      final expiry = DateTime.now()
          .add(const Duration(minutes: 10))
          .millisecondsSinceEpoch;
      final payload = pairing.acceptQr(jsonEncode({
        'v': 2,
        'project': 'test-shop-project',
        'b': 'CITY PHARMACY',
        'c': '0123456789abcdef0123456789abcdef',
        'e': expiry,
        'w': _testFirebaseConfig(),
      }));
      expect(payload.version, 2);
      expect(payload.firebaseConfig.apiKey, 'TEST-API-KEY');
      expect(pairing.state, PairingState.awaitingConfirmation);
    });

    test('v2 QR without w refuses: shop has not set up Firebase', () {
      // The server omits `w` (and sets project null) when the shop has
      // not configured Firebase — a fresh QR will not help; the desk
      // must set it up on the Bookers page first.
      final pairing = _pairing();
      pairing.beginPairing();
      expect(
        () => pairing.acceptQr(_qrPayload(version: 2, includeFirebase: false)),
        throwsA(
          isA<PairingFailure>()
              .having(
                (e) => e.code,
                'code',
                BookerErrorCodes.codeInvalid,
              )
              .having(
                (e) => e.message,
                'message',
                contains('has not set up its Firebase connection'),
              ),
        ),
      );
      expect(pairing.state, PairingState.failed);
    });

    test('rejects garbage QR as invalid code', () {
      final pairing = _pairing();
      pairing.beginPairing();
      expect(
        () => pairing.acceptQr('not-json'),
        throwsA(
          isA<PairingFailure>().having(
            (e) => e.code,
            'code',
            BookerErrorCodes.codeInvalid,
          ),
        ),
      );
      expect(pairing.state, PairingState.failed);
    });

    test('rejects a QR with the wrong format version', () {
      final pairing = _pairing();
      pairing.beginPairing();
      expect(
        () => pairing.acceptQr(_qrPayload(version: 3)),
        throwsA(isA<PairingFailure>()),
      );
      expect(pairing.state, PairingState.failed);
    });

    test('rejects a QR whose code is not 32 hex chars', () {
      final pairing = _pairing();
      pairing.beginPairing();
      expect(
        () => pairing.acceptQr(_qrPayload(code: '123456')),
        throwsA(
          isA<PairingFailure>().having(
            (e) => e.code,
            'code',
            BookerErrorCodes.codeInvalid,
          ),
        ),
      );
    });

    test('rejects an expired QR', () {
      final pairing = _pairing();
      pairing.beginPairing();
      expect(
        () => pairing.acceptQr(_qrPayload(minutesFromNow: -1)),
        throwsA(
          isA<PairingFailure>().having(
            (e) => e.code,
            'code',
            BookerErrorCodes.codeExpired,
          ),
        ),
      );
      expect(pairing.state, PairingState.failed);
      expect(pairing.lastError!.message, contains('expired'));
    });
  });

  group('manual code', () {
    test('accepts a 6-digit code', () {
      final pairing = _pairing();
      pairing.beginPairing();
      pairing.acceptManualCode('123456');
      expect(pairing.state, PairingState.awaitingConfirmation);
      expect(pairing.pendingCode, '123456');
    });

    test('rejects a short code', () {
      final pairing = _pairing();
      pairing.beginPairing();
      expect(
        () => pairing.acceptManualCode('123'),
        throwsA(isA<PairingFailure>()),
      );
    });

    test('rejects a non-numeric code', () {
      final pairing = _pairing();
      pairing.beginPairing();
      expect(
        () => pairing.acceptManualCode('abcdef'),
        throwsA(isA<PairingFailure>()),
      );
    });

    test('manual code with no known config cannot pair', () async {
      // A 6-digit code carries no Firebase config: with no QR scanned
      // in this session and no saved pairing, confirmPairing refuses
      // and asks for a QR scan.
      final pairing = _pairing();
      pairing.beginPairing();
      pairing.acceptManualCode('482910');
      await expectLater(
        pairing.confirmPairing(),
        throwsA(
          isA<PairingFailure>()
              .having(
                (e) => e.code,
                'code',
                BookerErrorCodes.codeInvalid,
              )
              .having(
                (e) => e.message,
                'message',
                "To pair with a code, first scan the shop's QR — or ask "
                'the order desk for a fresh QR.',
              ),
        ),
      );
      expect(pairing.state, PairingState.failed);
    });

    test('manual code with a known config claims against it', () async {
      final gateway = FakeMailboxGateway(online: true);
      final pairing = PairingService(
        mailbox: MailboxService(gateway: gateway),
        secureStore: MemorySecureStore(),
      );
      pairing.setKnownFirebaseConfig(_testConfig());
      pairing.beginPairing();
      pairing.acceptManualCode('482910');
      final future = pairing.confirmPairing();
      await Future<void>.delayed(const Duration(milliseconds: 50));
      final written = await gateway.readDocument(
        MailboxCollections.pairingClaims,
        'fake-doc-0',
      );
      expect(written![MailboxFields.code], '482910');
      expect(gateway.currentProjectId, 'test-shop-project');
      gateway.answerDocument(
        MailboxCollections.pairingClaims,
        'fake-doc-0',
        _pairedAnswer(),
      );
      await future;
      expect(pairing.state, PairingState.paired);
      expect(pairing.knownFirebaseConfig?.projectId, 'test-shop-project');
    });
  });

  group('claim (contract §3)', () {
    test('mailbox unreachable fails pairing with the specific cause',
        () async {
      // Multi-shop: confirmPairing connects the mailbox FIRST. When
      // the shop's mailbox cannot be reached there is no demo pairing
      // any more — the failure is explicit and the state is failed.
      // The cause is recorded (network), so the message names it
      // instead of the old generic "Could not reach" line.
      final pairing = _pairing(online: false);
      pairing.beginPairing();
      pairing.acceptQr(_qrPayload());
      await expectLater(
        pairing.confirmPairing(),
        throwsA(
          isA<PairingFailure>()
              .having(
                (e) => e.code,
                'code',
                BookerErrorCodes.mailboxConnectFailed,
              )
              .having(
                (e) => e.message,
                'message',
                contains('could not reach Google'),
              )
              .having(
                (e) => e.message,
                'message',
                isNot(
                  "Could not reach the shop's mailbox. Check the "
                  'connection and try again.',
                ),
              ),
        ),
      );
      expect(pairing.state, PairingState.failed);
      expect(pairing.demoMode, isFalse);
      expect(pairing.isPaired, isFalse);
    });

    test('claim writes the exact §3.1 shape', () async {
      final gateway = FakeMailboxGateway(online: true);
      final pairing = PairingService(
        mailbox: MailboxService(gateway: gateway),
        secureStore: MemorySecureStore(),
      );
      pairing.beginPairing();
      pairing.acceptQr(_qrPayload());
      final future = pairing.confirmPairing();
      await Future<void>.delayed(const Duration(milliseconds: 50));
      final written = await gateway.readDocument(
        MailboxCollections.pairingClaims,
        'fake-doc-0',
      );
      expect(written, isNotNull);
      expect(written![MailboxFields.uid], 'fake-anonymous-uid');
      expect(
        written[MailboxFields.code],
        '0123456789abcdef0123456789abcdef',
      );
      expect(written[MailboxFields.deviceId], isNotEmpty);
      expect(written[MailboxFields.status], MailboxStatus.pending);
      // The old shape is gone: no pairing_code / manual_code /
      // business_name in the request.
      expect(written.containsKey('pairing_code'), isFalse);
      expect(written.containsKey('manual_code'), isFalse);
      expect(written.containsKey('business_name'), isFalse);
      gateway.answerDocument(
        MailboxCollections.pairingClaims,
        'fake-doc-0',
        _pairedAnswer(),
      );
      final identity = await future;
      expect(pairing.state, PairingState.paired);
      expect(identity.name, 'CITY PHARMACY');
      expect(identity.bookerName, 'TEST-Booker-Stage1');
      expect(identity.bookerId, 28);
      expect(identity.pairingId, 4);
      expect(identity.scope, contains('send order requests'));
      expect(
        identity.scopeDoesNotInclude,
        contains('create invoices'),
      );
      expect(pairing.demoMode, isFalse);
      final token = await pairing.deviceToken();
      expect(token, startsWith('7|'));
    });

    test('watcher failed answers map to the contract error codes',
        () async {
      final cases = <String, String>{
        ClaimErrorCodes.expired: BookerErrorCodes.codeExpired,
        ClaimErrorCodes.invalidCode: BookerErrorCodes.codeInvalid,
        ClaimErrorCodes.alreadyClaimed:
            BookerErrorCodes.codeAlreadyClaimed,
        ClaimErrorCodes.deviceAlreadyPaired:
            BookerErrorCodes.alreadyPaired,
        ClaimErrorCodes.bookerInactive: BookerErrorCodes.bookerInactive,
        ClaimErrorCodes.serverError: BookerErrorCodes.serverError,
      };
      for (final entry in cases.entries) {
        final gateway = FakeMailboxGateway(online: true);
        final pairing = PairingService(
          mailbox: MailboxService(gateway: gateway),
          secureStore: MemorySecureStore(),
        );
        pairing.beginPairing();
        pairing.acceptQr(_qrPayload());
        final future = pairing.confirmPairing();
        await Future<void>.delayed(const Duration(milliseconds: 50));
        gateway.answerDocument(
          MailboxCollections.pairingClaims,
          'fake-doc-0',
          {
            MailboxFields.status: MailboxStatus.failed,
            MailboxFields.error: entry.key,
            MailboxFields.message: 'watcher says: ${entry.key}',
          },
        );
        await expectLater(
          future,
          throwsA(
            isA<PairingFailure>().having(
              (e) => e.code,
              'code',
              entry.value,
            ),
          ),
        );
        expect(pairing.state, PairingState.failed);
        expect(pairing.lastError!.message, contains(entry.key));
      }
    });

    test('watcher processing then paired ends paired (not failed)',
        () async {
      // Real-phone bug, 2026-12-05 (proven live by the server lane):
      // the watcher marks the claim `processing` while it does the
      // database work, then `paired`. The old wait woke on any
      // non-`pending` status, so the phone threw "could not process"
      // while the pairing succeeded on the server. The wait must only
      // wake on terminal states.
      final gateway = FakeMailboxGateway(online: true);
      final pairing = PairingService(
        mailbox: MailboxService(gateway: gateway),
        secureStore: MemorySecureStore(),
      );
      pairing.beginPairing();
      pairing.acceptQr(_qrPayload());
      final future = pairing.confirmPairing();
      await Future<void>.delayed(const Duration(milliseconds: 50));
      // The watcher picked the claim up and is working on it.
      gateway.answerDocument(
        MailboxCollections.pairingClaims,
        'fake-doc-0',
        {MailboxFields.status: MailboxStatus.processing},
      );
      await Future<void>.delayed(const Duration(milliseconds: 50));
      // Still waiting — `processing` must not wake the wait or fail it.
      expect(pairing.state, PairingState.claiming);
      gateway.answerDocument(
        MailboxCollections.pairingClaims,
        'fake-doc-0',
        _pairedAnswer(),
      );
      final identity = await future;
      expect(pairing.state, PairingState.paired);
      expect(identity.name, 'CITY PHARMACY');
    });

    test('watcher processing then failed maps to the watcher error',
        () async {
      // `processing` is not terminal, but a later `failed` still
      // wakes the wait and maps to the contract error code.
      final gateway = FakeMailboxGateway(online: true);
      final pairing = PairingService(
        mailbox: MailboxService(gateway: gateway),
        secureStore: MemorySecureStore(),
      );
      pairing.beginPairing();
      pairing.acceptQr(_qrPayload());
      final future = pairing.confirmPairing();
      await Future<void>.delayed(const Duration(milliseconds: 50));
      gateway.answerDocument(
        MailboxCollections.pairingClaims,
        'fake-doc-0',
        {MailboxFields.status: MailboxStatus.processing},
      );
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect(pairing.state, PairingState.claiming);
      gateway.answerDocument(
        MailboxCollections.pairingClaims,
        'fake-doc-0',
        {
          MailboxFields.status: MailboxStatus.failed,
          MailboxFields.error: ClaimErrorCodes.expired,
          MailboxFields.message: 'watcher says: expired',
        },
      );
      await expectLater(
        future,
        throwsA(
          isA<PairingFailure>().having(
            (e) => e.code,
            'code',
            BookerErrorCodes.codeExpired,
          ),
        ),
      );
      expect(pairing.state, PairingState.failed);
    });
  });

  group('mailbox connection failure', () {
    test('Firebase init failure fails pairing with server_unreachable',
        () async {
      // The gateway throws on connect: confirmPairing must not crash,
      // the mailbox reports offlineDemo, and pairing fails with
      // server_unreachable.
      final gateway = _ThrowingConnectGateway();
      final pairing = PairingService(
        mailbox: MailboxService(gateway: gateway),
        secureStore: MemorySecureStore(),
      );
      pairing.beginPairing();
      pairing.acceptQr(_qrPayload());
      await expectLater(
        pairing.confirmPairing(),
        throwsA(
          isA<PairingFailure>()
              .having(
                (e) => e.code,
                'code',
                BookerErrorCodes.serverUnreachable,
              )
              .having(
                (e) => e.message,
                'message',
                "Could not reach the shop's mailbox. Check the "
                'connection and try again.',
              ),
        ),
      );
      expect(pairing.state, PairingState.failed);
      expect(gateway.availability, MailboxAvailability.offlineDemo);
      expect(pairing.isPaired, isFalse);
    });
  });

  group('PIN — demo path (no server address configured)', () {
    test('first PIN is accepted and stored; wrong PIN fails', () async {
      final pairing = _pairing();
      expect(await pairing.verifyPin('4829'), isTrue);
      expect(await pairing.verifyPin('4829'), isTrue);
      expect(await pairing.verifyPin('0000'), isFalse);
    });

    test('wrong PIN five times locks the PIN', () async {
      final pairing = _pairing();
      expect(await pairing.verifyPin('4829'), isTrue);
      for (var i = 0; i < 4; i++) {
        expect(await pairing.verifyPin('0000'), isFalse);
      }
      await expectLater(
        pairing.verifyPin('0000'),
        throwsA(
          isA<PairingFailure>().having(
            (e) => e.code,
            'code',
            BookerErrorCodes.pinLocked,
          ),
        ),
      );
    });

    test('short PIN is rejected', () async {
      final pairing = _pairing();
      await expectLater(
        pairing.verifyPin('123'),
        throwsA(isA<PairingFailure>()),
      );
    });
  });

  group('PIN — server path (contract §4.2)', () {
    test('correct PIN verifies against the server', () async {
      final client = BookerHttpClient(
        baseUrl: 'http://test.invalid',
        client: MockClient((request) async {
          expect(request.url.path, BookerApi.authPin);
          expect(request.headers['Authorization'], startsWith('Bearer '));
          return http.Response(
            '{"valid": true, "booker": {"id": 28, "name": "TEST-Booker-Stage1"}}',
            200,
          );
        }),
      );
      final pairing = await _pairedService(httpClient: client);
      expect(await pairing.verifyPin('4829'), isTrue);
    });

    test('wrong PIN returns false (HTTP 422)', () async {
      final client = BookerHttpClient(
        baseUrl: 'http://test.invalid',
        client: MockClient((request) async {
          return http.Response(
            '{"message": "Invalid 4-digit PIN.", "requires_operator_pin": true}',
            422,
          );
        }),
      );
      final pairing = await _pairedService(httpClient: client);
      expect(await pairing.verifyPin('0000'), isFalse);
    });

    test('locked PIN throws pin_locked (HTTP 429)', () async {
      final client = BookerHttpClient(
        baseUrl: 'http://test.invalid',
        client: MockClient((request) async {
          return http.Response(
            '{"message": "Too many invalid PIN attempts. Please wait 45 seconds."}',
            429,
          );
        }),
      );
      final pairing = await _pairedService(httpClient: client);
      await expectLater(
        pairing.verifyPin('0000'),
        throwsA(
          isA<PairingFailure>().having(
            (e) => e.code,
            'code',
            BookerErrorCodes.pinLocked,
          ),
        ),
      );
    });

    test('revoked token wipes the pairing (HTTP 401)', () async {
      final client = BookerHttpClient(
        baseUrl: 'http://test.invalid',
        client: MockClient((request) async {
          if (request.url.path == BookerApi.authPin) {
            return http.Response('{"message": "Unauthenticated."}', 401);
          }
          return http.Response('{"disconnected": true}', 200);
        }),
      );
      final pairing = await _pairedService(httpClient: client);
      await expectLater(
        pairing.verifyPin('4829'),
        throwsA(
          isA<PairingFailure>().having(
            (e) => e.code,
            'code',
            BookerErrorCodes.sessionExpired,
          ),
        ),
      );
      expect(pairing.state, PairingState.disconnected);
      expect(await pairing.deviceToken(), isNull);
      expect(await pairing.restore(), isFalse);
    });
  });

  group('ShopFirebaseConfig', () {
    test('fromJson requires all six fields', () {
      expect(() => ShopFirebaseConfig.fromJson({}), throwsFormatException);
      final partial = _testFirebaseConfig()..remove('appId');
      expect(
        () => ShopFirebaseConfig.fromJson(partial),
        throwsFormatException,
      );
      final empty = _testFirebaseConfig()..['apiKey'] = '';
      expect(
        () => ShopFirebaseConfig.fromJson(empty),
        throwsFormatException,
      );
    });

    test('equality is by value', () {
      expect(_testConfig(), _testConfig());
      expect(_testConfig(), isNot(_testConfig(projectId: 'test-other')));
    });
  });

  group('disconnect', () {
    test('wipes pairing state and returns to disconnected', () async {
      final gateway = FakeMailboxGateway(online: true);
      final pairing = PairingService(
        mailbox: MailboxService(gateway: gateway),
        secureStore: MemorySecureStore(),
      );
      pairing.beginPairing();
      pairing.acceptQr(_qrPayload());
      final future = pairing.confirmPairing();
      await Future<void>.delayed(const Duration(milliseconds: 50));
      gateway.answerDocument(
        MailboxCollections.pairingClaims,
        'fake-doc-0',
        _pairedAnswer(),
      );
      await future;
      expect(await pairing.verifyPin('4829'), isTrue);
      expect(pairing.isPaired, isTrue);
      expect(gateway.currentProjectId, 'test-shop-project');
      await pairing.disconnect();
      expect(pairing.state, PairingState.disconnected);
      expect(pairing.isPaired, isFalse);
      expect(pairing.business, isNull);
      expect(pairing.knownFirebaseConfig, isNull);
      expect(gateway.currentProjectId, isNull);
      expect(await pairing.deviceToken(), isNull);
      // A fresh restore finds nothing paired.
      final restored = await pairing.restore();
      expect(restored, isFalse);
    });

    test('disconnect wipes shop-A state; re-pair to shop B works',
        () async {
      final gateway = FakeMailboxGateway(online: true);
      final pairing = PairingService(
        mailbox: MailboxService(gateway: gateway),
        secureStore: MemorySecureStore(),
      );
      // Pair to shop A.
      pairing.beginPairing();
      pairing.acceptQr(_qrPayload(project: 'test-shop-a'));
      final claimA = pairing.confirmPairing();
      await Future<void>.delayed(const Duration(milliseconds: 50));
      gateway.answerDocument(
        MailboxCollections.pairingClaims,
        'fake-doc-0',
        _pairedAnswer(),
      );
      await claimA;
      expect(pairing.isPaired, isTrue);
      expect(gateway.currentProjectId, 'test-shop-a');
      expect(pairing.knownFirebaseConfig?.projectId, 'test-shop-a');
      expect(await pairing.deviceToken(), isNotNull);

      // Disconnect: zero shop-A state left — token, business, saved
      // config, and the mailbox project.
      await pairing.disconnect();
      expect(pairing.state, PairingState.disconnected);
      expect(await pairing.deviceToken(), isNull);
      expect(pairing.business, isNull);
      expect(pairing.knownFirebaseConfig, isNull);
      expect(gateway.currentProjectId, isNull);
      // A fresh service against the same prefs store restores nothing.
      final fresh = PairingService(
        mailbox: MailboxService(gateway: gateway),
        secureStore: MemorySecureStore(),
      );
      expect(await fresh.restore(), isFalse);

      // Re-pair to shop B from clean state.
      fresh.beginPairing();
      fresh.acceptQr(_qrPayload(project: 'test-shop-b'));
      final claimB = fresh.confirmPairing();
      await Future<void>.delayed(const Duration(milliseconds: 50));
      gateway.answerDocument(
        MailboxCollections.pairingClaims,
        'fake-doc-1',
        _pairedAnswer(),
      );
      final identityB = await claimB;
      expect(fresh.isPaired, isTrue);
      expect(identityB.name, 'CITY PHARMACY');
      expect(gateway.currentProjectId, 'test-shop-b');
      expect(fresh.knownFirebaseConfig?.projectId, 'test-shop-b');
      expect(await fresh.deviceToken(), startsWith('7|'));
    });

    test('calls the server disconnect endpoint when configured',
        () async {
      var called = false;
      final client = BookerHttpClient(
        baseUrl: 'http://test.invalid',
        client: MockClient((request) async {
          if (request.url.path == BookerApi.pairingDisconnect) {
            called = true;
            expect(
              request.headers['Authorization'],
              startsWith('Bearer '),
            );
            return http.Response('{"disconnected": true}', 200);
          }
          return http.Response('{}', 404);
        }),
      );
      final pairing = await _pairedService(httpClient: client);
      await pairing.disconnect();
      expect(called, isTrue);
      expect(await pairing.deviceToken(), isNull);
    });
  });

  group('offline fallback', () {
    test('mailbox reports demo mode when offline', () async {
      final mailbox = _mailbox(online: false);
      final availability = await mailbox.ensureOnline();
      expect(availability, MailboxAvailability.offlineDemo);
      expect(mailbox.isOnline, isFalse);
    });

    test('mailbox reports online when the fake is up', () async {
      final mailbox = _mailbox(online: true);
      final availability = await mailbox.ensureOnline();
      expect(availability, MailboxAvailability.online);
      expect(mailbox.anonymousUid, isNotNull);
    });
  });
}
