import 'dart:async';
import 'dart:convert';

import 'package:firebase_core/firebase_core.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:orderbooker/screens/diagnostics.dart';
import 'package:orderbooker/services/api_contract.dart';
import 'package:orderbooker/services/mailbox_failure.dart';
import 'package:orderbooker/services/mailbox_service.dart';
import 'package:orderbooker/services/pairing_service.dart';
import 'package:orderbooker/services/shop_firebase_config.dart';
import 'package:orderbooker/state/app_state.dart';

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

ShopFirebaseConfig _testConfig({String projectId = 'test-shop-project'}) {
  return ShopFirebaseConfig.fromJson(
    _testFirebaseConfig(projectId: projectId),
  );
}

String _qrPayload({
  int version = 2,
  Map<String, dynamic>? w,
  bool includeW = true,
}) {
  final expiry = DateTime.now()
      .add(const Duration(minutes: 10))
      .millisecondsSinceEpoch;
  final payload = <String, dynamic>{
    'v': version,
    'project': 'test-shop-project',
    'b': 'CITY PHARMACY',
    'c': '0123456789abcdef0123456789abcdef',
    'e': expiry,
  };
  if (includeW) payload['w'] = w ?? _testFirebaseConfig();
  return jsonEncode(payload);
}

PairingService _pairingWithGateway(FakeMailboxGateway gateway) {
  return PairingService(
    mailbox: MailboxService(gateway: gateway),
    secureStore: MemorySecureStore(),
  );
}

/// The generic line the pairing screen used to show for EVERY mailbox
/// failure (2026-12-04 real-phone failure). No connect failure may
/// produce it any more when a cause was recorded.
const _genericLine =
    "Could not reach the shop's mailbox. Check the connection and "
    'try again.';

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
  });

  group('MailboxConnectFailure mapping', () {
    test('operation-not-allowed names Anonymous + the console fix', () {
      final failure = MailboxConnectFailure.fromError(
        stage: MailboxConnectStage.signIn,
        error: FirebaseException(
          plugin: 'firebase_auth',
          code: 'operation-not-allowed',
          message: 'The given sign-in provider is disabled for this '
              'Firebase project.',
        ),
        projectId: 'test-shop-project',
      );
      expect(failure.code, 'operation-not-allowed');
      expect(failure.stage, MailboxConnectStage.signIn);
      expect(
        failure.userMessage,
        contains('Anonymous sign-in is switched off'),
      );
      expect(failure.userMessage, contains('test-shop-project'));
      expect(failure.userMessage, contains('Sign-in method'));
      expect(
        failure.detailsLine,
        'Project: test-shop-project · Step: anonymous sign-in · '
        'Error: operation-not-allowed',
      );
    });

    test('network-request-failed points at the phone internet', () {
      final failure = MailboxConnectFailure.fromError(
        stage: MailboxConnectStage.signIn,
        error: FirebaseException(
          plugin: 'firebase_auth',
          code: 'network-request-failed',
        ),
        projectId: 'test-shop-project',
      );
      expect(failure.userMessage, contains('Wi-Fi'));
      expect(failure.userMessage, contains('working internet'));
    });

    test('api-key-not-valid asks the desk for a fresh QR', () {
      final failure = MailboxConnectFailure.fromError(
        stage: MailboxConnectStage.signIn,
        error: FirebaseException(
          plugin: 'firebase_auth',
          code: 'api-key-not-valid',
        ),
        projectId: 'test-shop-project',
      );
      expect(failure.userMessage, contains('re-save the Firebase'));
      expect(failure.userMessage, contains('fresh QR'));
    });

    test('timeout maps to the 20-second timeout message', () {
      final failure = MailboxConnectFailure.fromError(
        stage: MailboxConnectStage.signIn,
        error: TimeoutException('sign-in', const Duration(seconds: 20)),
        projectId: 'test-shop-project',
      );
      expect(failure.code, 'timeout');
      expect(failure.userMessage, contains('timed out after 20 seconds'));
    });

    test('unknown codes keep the code and never leak secrets', () {
      // A raw message carrying a Firebase API key and a web app id
      // must come out redacted in every stored/shown string.
      const fakeKey = 'AIzaSyB1234567890abcdefghijklmnopqrstuvw';
      const fakeAppId = '1:123456789012:web:abcdef0123456789abcdef';
      final failure = MailboxConnectFailure.fromError(
        stage: MailboxConnectStage.init,
        error: FirebaseException(
          plugin: 'firebase_core',
          code: 'something-new',
          message: 'boom key=$fakeKey app=$fakeAppId',
        ),
        projectId: 'test-shop-project',
      );
      expect(failure.code, 'something-new');
      expect(failure.technicalMessage, isNot(contains(fakeKey)));
      expect(failure.technicalMessage, isNot(contains(fakeAppId)));
      expect(failure.technicalMessage, contains('[api-key]'));
      expect(failure.technicalMessage, contains('[app-id]'));
      expect(failure.userMessage, isNot(contains(fakeKey)));
      expect(failure.userMessage, isNot(contains(fakeAppId)));
      expect(failure.detailsLine, isNot(contains(fakeKey)));
    });

    test('network() factory reports a network failure', () {
      final failure = MailboxConnectFailure.network(
        projectId: 'test-shop-project',
      );
      expect(failure.code, 'network-request-failed');
      expect(failure.userMessage, contains('could not reach Google'));
    });
  });

  group('connect failure surfaces the specific cause', () {
    test('anonymous sign-in failure names Anonymous, not the generic line',
        () async {
      final gateway = FakeMailboxGateway(online: true)
        ..simulatedFailure = MailboxConnectFailure.fromError(
          stage: MailboxConnectStage.signIn,
          error: FirebaseException(
            plugin: 'firebase_auth',
            code: 'operation-not-allowed',
          ),
          projectId: 'test-shop-project',
        );
      final pairing = _pairingWithGateway(gateway);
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
                contains('Anonymous sign-in is switched off'),
              )
              .having(
                (e) => e.message,
                'message',
                isNot(contains(
                  "Could not reach the shop's mailbox",
                )),
              )
              .having(
                (e) => e.details,
                'details',
                contains('operation-not-allowed'),
              ),
        ),
      );
      expect(pairing.state, PairingState.failed);
      expect(pairing.lastError!.message, isNot(_genericLine));
      expect(
        pairing.lastError!.details,
        contains('test-shop-project'),
      );
    });

    test('offline gateway names the network, not the generic line',
        () async {
      final gateway = FakeMailboxGateway(online: false);
      final pairing = _pairingWithGateway(gateway);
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
              ),
        ),
      );
      expect(pairing.lastError!.message, isNot(_genericLine));
    });
  });

  group('invalid / missing w handled', () {
    test('v2 QR without w refuses: shop has not set up Firebase', () {
      final pairing = _pairingWithGateway(FakeMailboxGateway());
      pairing.beginPairing();
      expect(
        () => pairing.acceptQr(_qrPayload(includeW: false)),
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

    test('v2 QR with a w missing a field refuses as outdated', () {
      final pairing = _pairingWithGateway(FakeMailboxGateway());
      pairing.beginPairing();
      final w = _testFirebaseConfig()..remove('appId');
      expect(
        () => pairing.acceptQr(_qrPayload(w: w)),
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

    test('v2 QR whose w project mismatches project refuses', () {
      final pairing = _pairingWithGateway(FakeMailboxGateway());
      pairing.beginPairing();
      expect(
        () => pairing.acceptQr(
          _qrPayload(w: _testFirebaseConfig(projectId: 'other-project')),
        ),
        throwsA(
          isA<PairingFailure>().having(
            (e) => e.code,
            'code',
            BookerErrorCodes.codeInvalid,
          ),
        ),
      );
    });
  });

  group('Diagnostics screen', () {
    testWidgets('shows the QR project and the recorded failure',
        (tester) async {
      final gateway = FakeMailboxGateway(online: true)
        ..simulatedFailure = MailboxConnectFailure.fromError(
          stage: MailboxConnectStage.signIn,
          error: FirebaseException(
            plugin: 'firebase_auth',
            code: 'operation-not-allowed',
          ),
          projectId: 'test-shop-project',
        );
      final mailbox = MailboxService(gateway: gateway);
      final pairing = PairingService(
        mailbox: mailbox,
        secureStore: MemorySecureStore(),
      );
      pairing.beginPairing();
      pairing.acceptQr(_qrPayload());
      // Record the failure on the gateway, as confirmPairing would.
      await mailbox.connectToProject(_testConfig());
      expect(mailbox.lastFailure, isNotNull);
      // The fake reports a uid whenever `online` is true, even after
      // a failed connect — model "not signed in" after the failure.
      gateway.online = false;
      final appState = AppState(mailbox: mailbox, pairing: pairing);
      await tester.pumpWidget(
        MaterialApp(
          home: AppStateScope(
            state: appState,
            child: const DiagnosticsScreen(),
          ),
        ),
      );
      expect(find.text('test-shop-project'), findsWidgets);
      expect(find.textContaining('operation-not-allowed'), findsWidgets);
      expect(find.textContaining('anonymous sign-in'), findsWidgets);
      expect(find.text('Signed in anonymously'), findsOneWidget);
      // The row values render as SelectableText, not Text.
      expect(
        find.byWidgetPredicate(
          (w) => w is SelectableText && w.data == 'No',
        ),
        findsOneWidget,
      );
      // No secret anywhere on screen: the TEST api key / app id
      // must not appear.
      expect(find.textContaining('TEST-API-KEY'), findsNothing);
      expect(
        find.textContaining('1:000000000000:web:'),
        findsNothing,
      );
    });
  });
}
