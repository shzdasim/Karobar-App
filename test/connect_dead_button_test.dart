import 'dart:async';
import 'dart:convert';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:orderbooker/main.dart';
import 'package:orderbooker/services/api_contract.dart';
import 'package:orderbooker/services/mailbox_service.dart';
import 'package:orderbooker/services/pairing_service.dart';
import 'package:orderbooker/services/shop_firebase_config.dart';
import 'package:orderbooker/state/app_state.dart';

/// Regression tests for the 2026-12-05 real-phone failure: after
/// scanning the QR and reaching A4, tapping "Connect this business"
/// did NOTHING — no spinner, no error, no navigation.
///
/// Proven cause (reproduced here first, then fixed): any failure
/// AFTER the mailbox connect — a Firestore permission-denied on the
/// claim write, a listen error, a secure-storage failure — escaped
/// `confirmPairing()` as a raw exception. The UI caught only
/// `PairingFailure`, so the button silently reset and the booker saw
/// nothing at all. Separately, steps with no timeout (Firebase init,
/// the Firestore write) could stall forever. The fix: a timeout on
/// every step, a catch-all that converts any escape into a
/// diagnosable PairingFailure, and a loading state that is actually
/// visible (white spinner + "Connecting…" + step + elapsed seconds)
/// with a Cancel button.

Map<String, dynamic> _testFirebaseConfig() => {
      'apiKey': 'TEST-API-KEY',
      'authDomain': 'test-shop-project.firebaseapp.com',
      'projectId': 'test-shop-project',
      'storageBucket': 'test-shop-project.firebasestorage.app',
      'messagingSenderId': '000000000000',
      'appId': '1:000000000000:web:0000000000000000000000',
    };

String _qrPayload() {
  final expiry = DateTime.now()
      .add(const Duration(minutes: 10))
      .millisecondsSinceEpoch;
  return jsonEncode({
    'v': 2,
    'project': 'test-shop-project',
    'b': 'CITY PHARMACY',
    'c': '0123456789abcdef0123456789abcdef',
    'e': expiry,
    'w': _testFirebaseConfig(),
  });
}

PairingService _pairingWith(
  MailboxGateway gateway, {
  Duration connectTimeout = const Duration(seconds: 60),
  Duration writeTimeout = const Duration(seconds: 20),
  SecureStore? secureStore,
}) {
  return PairingService(
    mailbox: MailboxService(gateway: gateway),
    secureStore: secureStore ?? MemorySecureStore(),
    connectTimeout: connectTimeout,
    writeTimeout: writeTimeout,
  );
}

AppState _stateWith(
  MailboxGateway gateway, {
  Duration connectTimeout = const Duration(seconds: 60),
  Duration writeTimeout = const Duration(seconds: 20),
}) {
  final mailbox = MailboxService(gateway: gateway);
  final pairing = _pairingWith(
    gateway,
    connectTimeout: connectTimeout,
    writeTimeout: writeTimeout,
  );
  return AppState(mailbox: mailbox, pairing: pairing);
}

/// Pumps the app to the A4 confirm screen via a real QR accept.
Future<void> _pumpToConfirm(WidgetTester tester, AppState state) async {
  await tester.pumpWidget(OrderBookerApp(state: state));
  await tester.pumpAndSettle();
  await tester.tap(find.text('Connect to Karobar-App'));
  await tester.pumpAndSettle();
  state.pairing.acceptQr(_qrPayload());
  GoRouter.of(
    tester.element(find.text('Scan pairing QR')),
  ).push('/pair/confirm');
  await tester.pumpAndSettle();
  expect(find.text('Connect business'), findsOneWidget);
}

/// Gateway whose connect NEVER completes: models Firebase init /
/// sign-in hanging on the real phone (those steps had no timeout).
class _HangingConnectGateway extends FakeMailboxGateway {
  _HangingConnectGateway() : super(online: true);

  @override
  Future<MailboxAvailability> connectToProject(
    ShopFirebaseConfig config,
  ) {
    return Completer<MailboxAvailability>().future;
  }
}

/// Gateway whose claim write throws a raw FirebaseException
/// (permission-denied): models the claim write being refused by
/// Firestore rules. The exception is NOT a PairingFailure.
class _ThrowingWriteGateway extends FakeMailboxGateway {
  _ThrowingWriteGateway() : super(online: true);

  @override
  Future<String> writeDocument(
    String collection,
    Map<String, dynamic> data,
  ) async {
    throw FirebaseException(
      plugin: 'cloud_firestore',
      code: 'permission-denied',
      message: 'TEST: Missing or insufficient permissions.',
    );
  }
}

/// Gateway whose watch stream errors immediately: models the
/// Firestore listen being refused after the claim was written.
class _ErrorWatchGateway extends FakeMailboxGateway {
  _ErrorWatchGateway() : super(online: true);

  @override
  Stream<Map<String, dynamic>?> watchDocument(
    String collection,
    String id,
  ) {
    return Stream<Map<String, dynamic>?>.error(
      FirebaseException(
        plugin: 'cloud_firestore',
        code: 'permission-denied',
        message: 'TEST: listen denied.',
      ),
    );
  }
}

/// Secure store whose read throws: models a keystore failure when
/// the service reads the device id.
class _ThrowingSecureStore implements SecureStore {
  @override
  Future<String?> read(String key) async =>
      throw StateError('TEST keystore failure');

  @override
  Future<void> write(String key, String value) async {}

  @override
  Future<void> delete(String key) async {}
}

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
  });

  group('confirmPairing never stalls silently (service)', () {
    test('hanging connect times out with a diagnosable failure',
        () async {
      final pairing = _pairingWith(
        _HangingConnectGateway(),
        connectTimeout: const Duration(milliseconds: 100),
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
                BookerErrorCodes.mailboxConnectFailed,
              )
              .having(
                (e) => e.message,
                'message',
                contains('timed out'),
              )
              .having(
                (e) => e.details,
                'details',
                contains('timeout'),
              ),
        ),
      );
      expect(pairing.state, PairingState.failed);
    });

    test('claim write permission-denied becomes a rules error',
        () async {
      final pairing = _pairingWith(_ThrowingWriteGateway());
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
                contains('Firestore rules'),
              )
              .having(
                (e) => e.details,
                'details',
                contains('permission-denied'),
              ),
        ),
      );
      expect(pairing.state, PairingState.failed);
    });

    test('watch stream error becomes a diagnosable failure', () async {
      final pairing = _pairingWith(_ErrorWatchGateway());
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
                (e) => e.details,
                'details',
                contains('permission-denied'),
              ),
        ),
      );
      expect(pairing.state, PairingState.failed);
    });

    test('secure-storage failure becomes a diagnosable failure',
        () async {
      final pairing = _pairingWith(
        FakeMailboxGateway(online: true),
        secureStore: _ThrowingSecureStore(),
      );
      pairing.beginPairing();
      pairing.acceptQr(_qrPayload());
      await expectLater(
        pairing.confirmPairing(),
        throwsA(isA<PairingFailure>()),
      );
      expect(pairing.state, PairingState.failed);
    });
  });

  group('A4 Connect button (widget)', () {
    testWidgets('hanging connect shows loading, then a timeout error',
        (tester) async {
      final state = _stateWith(
        _HangingConnectGateway(),
        connectTimeout: const Duration(seconds: 2),
      );
      await _pumpToConfirm(tester, state);
      await tester.tap(find.text('Connect this business'));
      await tester.pump(const Duration(seconds: 1));
      // Loading is VISIBLE: white spinner + "Connecting…" + the
      // step, and the button no longer offers "Connect this business".
      expect(find.text('Connecting…'), findsOneWidget);
      expect(find.byType(CircularProgressIndicator), findsOneWidget);
      expect(find.textContaining('Connecting to the shop'), findsOneWidget);
      expect(find.text('Connect this business'), findsNothing);
      // The attempt can be cancelled while it runs.
      expect(find.text('Cancel attempt'), findsOneWidget);
      // After the connect timeout the specific error appears and the
      // button comes back.
      await tester.pump(const Duration(seconds: 2));
      await tester.pump();
      expect(find.textContaining('timed out'), findsOneWidget);
      expect(find.text('Connect this business'), findsOneWidget);
    });

    testWidgets('cancel returns the button immediately', (tester) async {
      final state = _stateWith(
        _HangingConnectGateway(),
        connectTimeout: const Duration(seconds: 30),
      );
      await _pumpToConfirm(tester, state);
      await tester.tap(find.text('Connect this business'));
      await tester.pump(const Duration(seconds: 1));
      expect(find.text('Connecting…'), findsOneWidget);
      await tester.tap(find.text('Cancel attempt'));
      await tester.pump();
      expect(find.text('Connect this business'), findsOneWidget);
      expect(find.textContaining('cancelled'), findsOneWidget);
      expect(find.text('Connect business'), findsOneWidget);
      // Let the cancelled attempt's in-flight timeout fire so no
      // timer is left pending: its late result must be ignored (the
      // screen stays on A4, no navigation, no error).
      await tester.pump(const Duration(seconds: 31));
      await tester.pump();
      expect(find.text('Connect business'), findsOneWidget);
      expect(find.text('Connect this business'), findsOneWidget);
    });

    testWidgets('write permission-denied shows the rules error',
        (tester) async {
      final state = _stateWith(_ThrowingWriteGateway());
      await _pumpToConfirm(tester, state);
      await tester.tap(find.text('Connect this business'));
      await tester.pumpAndSettle();
      // Was silent before the fix: no error at all, button just
      // back to normal. Now the specific cause is shown.
      expect(find.textContaining('Firestore rules'), findsOneWidget);
      expect(find.text('Connect this business'), findsOneWidget);
    });

    testWidgets('watch stream error shows an error, not silence',
        (tester) async {
      final state = _stateWith(_ErrorWatchGateway());
      await _pumpToConfirm(tester, state);
      await tester.tap(find.text('Connect this business'));
      await tester.pumpAndSettle();
      expect(find.textContaining('mailbox'), findsWidgets);
      expect(find.text('Connect this business'), findsOneWidget);
    });

    testWidgets('watcher never answers: timeout error after 30s',
        (tester) async {
      final state = _stateWith(FakeMailboxGateway(online: true));
      await _pumpToConfirm(tester, state);
      await tester.tap(find.text('Connect this business'));
      // No answer from the watcher: the button keeps showing the
      // waiting step with elapsed seconds…
      await tester.pump(const Duration(seconds: 5));
      expect(find.textContaining('Waiting for the shop computer'),
          findsOneWidget);
      // …until the 30s claim timeout fires with a specific error.
      await tester.pump(const Duration(seconds: 26));
      await tester.pump();
      expect(
        find.textContaining('The shop computer did not answer'),
        findsOneWidget,
      );
      expect(find.text('Connect this business'), findsOneWidget);
    });
  });
}
