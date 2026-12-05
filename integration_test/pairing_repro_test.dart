import 'dart:convert';

import 'package:material_ui/material_ui.dart';
import 'package:go_router/go_router.dart';
import 'package:http/http.dart' as http;
import 'package:integration_test/integration_test.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:orderbooker/main.dart';
import 'package:orderbooker/services/booker_http.dart';
import 'package:orderbooker/services/mailbox_service.dart';
import 'package:orderbooker/services/pairing_service.dart';
import 'package:orderbooker/services/sync_service.dart';
import 'package:orderbooker/state/app_state.dart';

/// Reproduction-first proof for the dead "Connect this business" button
/// (2026-12-05): drives the REAL app in headless Chrome against LIVE
/// Firebase + the LIVE Karobar-App server — the real A4 screen, the real
/// tap, the real PairingService, the real FirebaseMailboxGateway, and
/// the real Firebase web SDK (firebase_core_web / firebase_auth_web /
/// cloud_firestore_web). No fake gateway, no REST shortcut.
///
/// The ONLY layer this does not prove is the Android native plugin
/// layer (Kotlin/Java firebase plugins + MethodChannel transport),
/// which cannot run on this VM without a device or emulator.
///
/// Run via tool/repro_pairing.cjs, which generates a REAL pairing code
/// + QR from the live server (TEST booker), serves the input JSON on
/// localhost, and collects the result. Scenarios (dart-define
/// REPRO_SCENARIO): happy | no-watcher | denied. REPRO_EXPECT is
/// old | new — the code version under test, which selects the expected
/// timeline (the old code must show the stall; the new code must show
/// loading + a specific error instead).
///
/// What is observed (timeline, real seconds since the tap):
/// - 'Connecting…' text appearing (new code) vs never appearing (old)
/// - the step + elapsed-seconds status line (new) vs nothing (old)
/// - the spinner colour while claiming: null = default primary =
///   invisible on the primary button (old); white = visible (new)
/// - the button label disappearing / coming back
/// - an error appearing (and which one), or the PIN screen (paired)
void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  const scenario = String.fromEnvironment('REPRO_SCENARIO', defaultValue: 'happy');
  const expectVersion = String.fromEnvironment('REPRO_EXPECT', defaultValue: 'new');
  const inputUrl = String.fromEnvironment(
    'REPRO_INPUT_URL',
    defaultValue: 'http://127.0.0.1:8471/input.json',
  );
  const resultUrl = String.fromEnvironment(
    'REPRO_RESULT_URL',
    defaultValue: 'http://127.0.0.1:8471/result',
  );

  testWidgets('repro: A4 Connect tap ($scenario, expect $expectVersion)', (tester) async {
    final startedAt = DateTime.now();
    double elapsed() => DateTime.now().difference(startedAt).inMilliseconds / 1000.0;

    // --- Input: the real QR payload from the live server (driver). ---
    final inputRes = await http.get(Uri.parse(inputUrl));
    expect(inputRes.statusCode, 200, reason: 'repro driver input not served');
    final input = jsonDecode(inputRes.body) as Map<String, dynamic>;
    final qrPayload = input['qrPayload'] as String;
    final pin = input['pin'] as String;
    final serverBaseUrl = input['serverBaseUrl'] as String;

    // --- The REAL app stack: real gateway, real pairing service. ---
    final mailbox = MailboxService();
    final pairing = PairingService(
      mailbox: mailbox,
      secureStore: MemorySecureStore(),
      bookerHttp: BookerHttpClient(baseUrl: serverBaseUrl),
      deviceName: 'Repro harness (Chrome)',
    );
    final state = AppState(
      mailbox: mailbox,
      pairing: pairing,
      sync: SyncService(
        mailbox: mailbox,
        pairing: pairing,
        bookerHttp: BookerHttpClient(baseUrl: serverBaseUrl),
      ),
      bookerHttp: BookerHttpClient(baseUrl: serverBaseUrl),
    );
    await tester.pumpWidget(OrderBookerApp(state: state));
    await tester.pumpAndSettle();
    expect(find.text('Book orders from the field'), findsOneWidget);

    // The real QR path minus the camera: accept the scanned payload,
    // then open the A4 confirmation screen (same as flow_test).
    pairing.acceptQr(qrPayload);
    GoRouter.of(tester.element(find.text('Book orders from the field')))
        .push('/pair/confirm');
    await tester.pumpAndSettle();
    expect(find.text('Connect business'), findsOneWidget);
    expect(find.text('Connect this business'), findsOneWidget);

    // --- THE TAP. ---
    final tapAt = DateTime.now();
    double sinceTap() => DateTime.now().difference(tapAt).inMilliseconds / 1000.0;
    await tester.tap(find.text('Connect this business'));

    // --- Poll the UI in real time and record the timeline. ---
    final timeline = <String, dynamic>{
      'scenario': scenario,
      'expect': expectVersion,
      'connectingTextAt': null,
      'statusLineAt': null,
      'statusLineText': null,
      'spinnerColor': null,
      'labelGoneAt': null,
      'labelBackAt': null,
      'errorAt': null,
      'errorText': null,
      'pairedAt': null,
      'terminal': null,
    };
    var labelGoneSeen = false;
    var spinnerColorSeen = false;
    const watched = [
      'Connecting…',
      'Connecting to the shop\'s mailbox',
      'Writing the pairing request',
      'Waiting for the shop computer',
      'The shop computer did not answer',
      'Firestore rules',
      'mailbox refused',
      'timed out',
      'Could not reach the shop\'s mailbox',
    ];
    final firstSeen = <String, double>{};

    // Poll every 500 ms for up to 75 s. pumpAndSettle is wrong here:
    // the attempt holds pending timers/futures, so settle never comes.
    for (var i = 0; i < 150; i++) {
      await tester.pump(const Duration(milliseconds: 500));
      final t = sinceTap();
      for (final s in watched) {
        if (!firstSeen.containsKey(s) && find.textContaining(s).evaluate().isNotEmpty) {
          firstSeen[s] = t;
        }
      }
      if (timeline['connectingTextAt'] == null && firstSeen.containsKey('Connecting…')) {
        timeline['connectingTextAt'] = firstSeen['Connecting…'];
      }
      if (timeline['statusLineAt'] == null) {
        for (final step in [
          'Connecting to the shop\'s mailbox',
          'Writing the pairing request',
          'Waiting for the shop computer',
        ]) {
          if (firstSeen.containsKey(step)) {
            timeline['statusLineAt'] = firstSeen[step];
            timeline['statusLineText'] = step;
            break;
          }
        }
      }
      if (!labelGoneSeen && find.text('Connect this business').evaluate().isEmpty) {
        labelGoneSeen = true;
        timeline['labelGoneAt'] = t;
      }
      if (labelGoneSeen &&
          timeline['labelBackAt'] == null &&
          find.text('Connect this business').evaluate().isNotEmpty) {
        timeline['labelBackAt'] = t;
      }
      if (!spinnerColorSeen) {
        final spinners = find.byType(CircularProgressIndicator).evaluate();
        if (spinners.isNotEmpty) {
          final widget = spinners.first.widget as CircularProgressIndicator;
          timeline['spinnerColor'] = widget.color?.toString() ?? 'default-primary';
          spinnerColorSeen = true;
        }
      }
      // Terminal: paired (PIN screen) or an error on the A4 screen.
      if (find.textContaining('Enter your PIN').evaluate().isNotEmpty) {
        timeline['pairedAt'] = t;
        timeline['terminal'] = 'paired';
        break;
      }
      for (final err in [
        'The shop computer did not answer',
        'Firestore rules',
        'mailbox refused',
        'timed out',
        'Could not reach the shop\'s mailbox',
      ]) {
        if (firstSeen.containsKey(err)) {
          timeline['errorAt'] = firstSeen[err];
          timeline['errorText'] = err;
          timeline['terminal'] = 'error';
          break;
        }
      }
      if (timeline['terminal'] != null) break;
      // OLD + denied: the bug is silence, proven by a 20 s window with
      // the button back and no error — no need to wait the full 75 s.
      if (scenario == 'denied' &&
          expectVersion == 'old' &&
          timeline['labelBackAt'] != null &&
          t > 20 &&
          timeline['errorAt'] == null) {
        timeline['terminal'] = 'silent-after-20s';
        break;
      }
    }
    timeline['terminal'] ??= 'timeout-75s';
    timeline['totalSeconds'] = elapsed();

    // --- Report: POST to the driver + print (both; the print survives
    // even if the POST fails). No secrets: the timeline holds timings
    // and message fragments only — no code, PIN, token or apiKey. ---
    try {
      await http.post(
        Uri.parse(resultUrl),
        headers: {'Content-Type': 'application/json'},
        body: jsonEncode(timeline),
      );
    } catch (_) {
      // The print below is the fallback channel.
    }
    // ignore: avoid_print
    print('REPRO_RESULT ${jsonEncode(timeline)}');

    // --- Expectations for the code version under test. ---
    final isOld = expectVersion == 'old';
    if (scenario == 'happy') {
      expect(timeline['terminal'], 'paired',
          reason: 'happy path must pair (old and new code)');
      if (!isOld) {
        expect(timeline['connectingTextAt'], isNotNull,
            reason: 'new code must show Connecting… on tap');
        expect((timeline['connectingTextAt'] as num), lessThan(5),
            reason: 'loading must appear immediately, not after seconds');
      }
    } else if (scenario == 'no-watcher') {
      expect(timeline['terminal'], 'error', reason: 'watcher never answers');
      expect(timeline['errorText'], 'The shop computer did not answer');
      expect((timeline['errorAt'] as num), greaterThanOrEqualTo(25),
          reason: 'the 30s claim wait must elapse first');
      if (isOld) {
        expect(timeline['connectingTextAt'], isNull,
            reason: 'OLD code: no visible loading — the dead-button look');
        expect(timeline['statusLineAt'], isNull,
            reason: 'OLD code: no step line while it stalls');
        expect(timeline['spinnerColor'], 'default-primary',
            reason: 'OLD code: spinner is primary-coloured on a primary button');
      } else {
        expect(timeline['connectingTextAt'], isNotNull,
            reason: 'NEW code: Connecting… must appear on tap');
        expect((timeline['connectingTextAt'] as num), lessThan(5));
        expect(timeline['statusLineText'], 'Waiting for the shop computer');
        expect(timeline['spinnerColor'], isNot('default-primary'),
            reason: 'NEW code: spinner must be visible (white) on the button');
      }
    } else if (scenario == 'denied') {
      if (isOld) {
        // OLD code: the claim-write permission-denied escapes as a raw
        // exception the UI never shows — the button silently resets.
        // Give it 20 s: no loading text, no error, button back.
        expect(timeline['connectingTextAt'], isNull,
            reason: 'OLD code: no visible loading on the denied write');
        expect(timeline['errorAt'], isNull,
            reason: 'OLD code: the denied write must stay silent (the bug)');
        expect(timeline['labelBackAt'], isNotNull,
            reason: 'OLD code: button silently returns to enabled');
        expect((timeline['labelBackAt'] as num), lessThan(20));
        expect(timeline['terminal'], 'silent-after-20s',
            reason: 'OLD code: no terminal state — the dead end');
      } else {
        expect(timeline['terminal'], 'error',
            reason: 'NEW code: denied write must surface an error');
        expect(timeline['errorText'], anyOf('Firestore rules', 'mailbox refused'));
        expect((timeline['errorAt'] as num), lessThan(15),
            reason: 'NEW code: the rules error must appear promptly');
        expect(timeline['connectingTextAt'], isNotNull);
      }
    }

    // Happy path only: finish the PIN step against the live server.
    if (scenario == 'happy' && timeline['terminal'] == 'paired') {
      expect(await pairing.verifyPin(pin), isTrue,
          reason: 'desk PIN must verify server-side');
    }
  });
}
