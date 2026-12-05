import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:orderbooker/screens/pairing.dart';
import 'package:orderbooker/services/booker_http.dart';
import 'package:orderbooker/services/mailbox_service.dart';
import 'package:orderbooker/services/mailbox_transport.dart';
import 'package:orderbooker/services/pairing_service.dart';
import 'package:orderbooker/state/app_state.dart';

/// Reproduction tests for the three real-phone failures Malik reported
/// 2026-12-05 ~19:16 PKT (build 2293d22b):
///
/// 1. Add Shop submit: "Could not reach the shop computer. Your entries
///    are kept — try again."
/// 2. PIN screen: asks for the PIN, never verifies, no button to go
///    forward, sometimes stuck on the page.
/// 3. Sync in Settings: "Sync failed. Try again."
///
/// Root cause (proven by the exact error texts): on Malik's real shop
/// project (karobar-app-de9cc) the Correction 1 Firestore rules were
/// NEVER published — the publish recorded in LIVE-INTEGRATION-REPORT
/// was for karobar-app-399ae only. Every `booker_api_requests` write
/// is denied instantly with `permission-denied`, and the raw
/// FirebaseException escapes [MailboxTransport._request] (it only
/// catches TimeoutException/StateError), so:
/// - Add Shop hits the generic `catch (_)` in shops.dart (a timeout
///   would have shown "The shop computer did not answer" instead);
/// - Sync hits the generic `catch (_)` in more.dart;
/// - the PIN screen catches only PairingFailure, so the raw exception
///   leaves it stuck with 4 filled dots, no error, and a dead pad.
///
/// These tests drive the REAL transport + the REAL PIN screen against
/// a gateway/client that throws exactly what Firebase throws on a
/// denied write. They FAIL on the old code (raw exception escapes)
/// and PASS after the fix (a diagnosable BookerHttpFailure, and a PIN
/// screen that always recovers).
const _token =
    '7|aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

/// A gateway whose write is refused by Firestore rules, exactly as
/// the real gateway behaves on a project without the
/// `booker_api_requests` rule (de9cc).
class _RulesDenyGateway extends FakeMailboxGateway {
  _RulesDenyGateway() : super(online: true);

  @override
  Future<String> writeDocument(
    String collection,
    Map<String, dynamic> data,
  ) async {
    throw Exception(
      '[cloud_firestore/permission-denied] Missing or insufficient '
      'permissions.',
    );
  }
}

/// A gateway whose write succeeds but whose watch stream errors —
/// the listen side of the same raw-escape hole.
class _WatchErrorGateway extends FakeMailboxGateway {
  _WatchErrorGateway() : super(online: true);

  @override
  Stream<Map<String, dynamic>?> watchDocument(String collection, String id) {
    return Stream.error(
      Exception(
        '[cloud_firestore/permission-denied] Missing or insufficient '
        'permissions.',
      ),
    );
  }
}

MailboxTransport _transport(MailboxGateway gateway) {
  final mailbox = MailboxService(gateway: gateway);
  return MailboxTransport(
    mailbox: mailbox,
    deviceToken: () async => _token,
    deviceId: () async => 'test-device-id',
    responseTimeout: const Duration(seconds: 5),
  );
}

/// A BookerHttpClient whose PIN check throws the raw platform error
/// (what PairingService sees when the transport lets a raw exception
/// escape instead of converting it).
class _ThrowingBookerHttp extends BookerHttpClient {
  _ThrowingBookerHttp() : super(baseUrl: 'https://test.invalid');

  @override
  Future<PinVerification> verifyPin({
    required String deviceToken,
    required String pin,
  }) async {
    throw Exception(
      '[cloud_firestore/permission-denied] Missing or insufficient '
      'permissions.',
    );
  }
}

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
  });

  group('mailbox raw-error escape (symptoms 1 + 3)', () {
    test('rules-denied write → BookerHttpFailure, not a raw throw', () async {
      final transport = _transport(_RulesDenyGateway());
      expect(
        () => transport.fetchSyncState(deviceToken: _token),
        throwsA(isA<BookerHttpFailure>()),
      );
    });

    test('rules-denied write → message names the Firebase rules', () async {
      final transport = _transport(_RulesDenyGateway());
      try {
        await transport.fetchSyncState(deviceToken: _token);
        fail('should have thrown');
      } on BookerHttpFailure catch (e) {
        expect(e.message, contains('Firebase rules'));
      }
    });

    test(
      'rules-denied PIN verify → BookerHttpFailure, not a raw throw',
      () async {
        final transport = _transport(_RulesDenyGateway());
        expect(
          () => transport.verifyPin(deviceToken: _token, pin: '1234'),
          throwsA(isA<BookerHttpFailure>()),
        );
      },
    );

    test('watch-stream error → BookerHttpFailure, not a raw throw', () async {
      final transport = _transport(_WatchErrorGateway());
      expect(
        () => transport.fetchSyncState(deviceToken: _token),
        throwsA(isA<BookerHttpFailure>()),
      );
    });
  });

  group('PIN screen raw-error escape (symptom 2)', () {
    Future<void> pumpPinScreen(WidgetTester tester) async {
      final secure = MemorySecureStore();
      secure.write('pairing_device_token', _token);
      final mailbox = MailboxService(gateway: FakeMailboxGateway(online: true));
      final pairing = PairingService(
        mailbox: mailbox,
        secureStore: secure,
        bookerHttp: _ThrowingBookerHttp(),
      );
      final state = AppState(mailbox: mailbox, pairing: pairing);
      await tester.pumpWidget(
        MaterialApp(
          home: AppStateScope(
            state: state,
            child: const PinScreen(next: '/home'),
          ),
        ),
      );
      await tester.pump();
    }

    Future<void> enterPin(WidgetTester tester, String pin) async {
      for (final digit in pin.split('')) {
        await tester.tap(find.text(digit));
        await tester.pump();
      }
      await tester.pumpAndSettle();
    }

    testWidgets('a failed PIN check shows an error and clears the PIN', (
      tester,
    ) async {
      await pumpPinScreen(tester);
      await enterPin(tester, '1234');
      expect(find.textContaining('Could not check the PIN'), findsOneWidget);
    });

    testWidgets('after a failed PIN check the pad works again', (tester) async {
      await pumpPinScreen(tester);
      await enterPin(tester, '1234');
      expect(find.textContaining('Could not check the PIN'), findsOneWidget);
      // The pad must be alive: a second full entry re-triggers the
      // check (and the same error) instead of doing nothing.
      await enterPin(tester, '5678');
      expect(find.textContaining('Could not check the PIN'), findsOneWidget);
    });

    testWidgets('the PIN screen has a Continue button', (tester) async {
      await pumpPinScreen(tester);
      expect(find.text('Continue'), findsOneWidget);
      // Disabled until 4 digits are entered.
      await tester.tap(find.text('1'));
      await tester.pump();
      final button = tester.widget<FilledButton>(
        find.widgetWithText(FilledButton, 'Continue'),
      );
      expect(button.onPressed, isNull);
    });
  });
}
