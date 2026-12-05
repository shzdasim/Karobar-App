import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:orderbooker/services/booker_http.dart';
import 'package:orderbooker/services/mailbox_service.dart';
import 'package:orderbooker/services/pairing_service.dart';
import 'package:orderbooker/services/shop_firebase_config.dart';
import 'package:orderbooker/services/sync_service.dart';

import 'rest_mailbox_gateway.dart';

/// LIVE proof: drives the real PairingService / SyncService against the
/// live Firebase project for the shop under test and the live Karobar-App
/// server (port 3001).
///
/// Skipped unless RUN_LIVE_PROOF=1. Input comes from the file named by
/// LIVE_PROOF_INPUT (written by app/tool/phone_proof.cjs — never
/// committed): {qrPayload?, manualCode, pin, wrongPin, bookerId,
/// businessName, serverBaseUrl}. The pairing code and PIN are
/// single-use TEST values; they are never printed. The result is
/// written to the file named by LIVE_PROOF_RESULT — no secrets in it,
/// only shapes and statuses (the device token is checked for shape,
/// never written out).
///
/// What this proves, end to end: the phone's pairing service writes a
/// real claim to `booker_pairing_claims`, the PC watcher answers it
/// with a device token + business identity, the app reaches the paired
/// state, the desk-issued PIN verifies server-side, sync/state
/// authenticates with the token, and disconnect revokes the token.
void main() {
  final live = Platform.environment['RUN_LIVE_PROOF'] == '1';

  test(
    'live pairing end-to-end (Firebase + server)',
    () async {
      SharedPreferences.setMockInitialValues({});
      final inputPath = Platform.environment['LIVE_PROOF_INPUT'];
      final resultPath = Platform.environment['LIVE_PROOF_RESULT'];
      expect(inputPath, isNotNull, reason: 'LIVE_PROOF_INPUT is not set');
      final input = jsonDecode(
        await File(inputPath!).readAsString(),
      ) as Map<String, dynamic>;

      final usedQr = (input['qrPayload'] as String?)?.isNotEmpty == true;
      // The mailbox gateway MUST be built from the config the QR
      // carried (multi-shop): when the driver decoded the real desk
      // QR, its `w` object IS the shop's Firebase config. The baked
      // phone-config.json is only the out-of-band fallback for the
      // manual-code path (a 6-digit code carries no config).
      // (Fixed 2026-12-04: the gateway used to be built from
      // phone-config.json unconditionally, so the QR path was never
      // actually driven from the scanned config.)
      final Map<String, dynamic> config;
      if (usedQr) {
        final qrJson = jsonDecode(input['qrPayload'] as String)
            as Map<String, dynamic>;
        final w = qrJson['w'];
        expect(w, isNotNull, reason: 'QR payload has no w config');
        expect(
          (w as Map<String, dynamic>)['projectId'],
          qrJson['project'],
          reason: 'QR w.projectId must equal QR project',
        );
        config = w;
      } else {
        config = _readPhoneConfig();
      }
      final gateway = RestMailboxGateway(
        apiKey: config['apiKey'] as String,
        projectId: config['projectId'] as String,
      );
      final mailbox = MailboxService(gateway: gateway);
      final bookerHttp = BookerHttpClient(
        baseUrl: input['serverBaseUrl'] as String,
      );
      final pairing = PairingService(
        mailbox: mailbox,
        secureStore: MemorySecureStore(),
        bookerHttp: bookerHttp,
        deviceName: 'Live proof harness (VM)',
      );
      final sync = SyncService(
        mailbox: mailbox,
        pairing: pairing,
        bookerHttp: bookerHttp,
      );

      final result = <String, dynamic>{};
      result['usedQr'] = usedQr;
      result['mailboxProject'] = config['projectId'];

      // 1. Anonymous sign-in (the proven spike pattern).
      final availability = await mailbox.ensureOnline();
      expect(availability, MailboxAvailability.online);
      expect(mailbox.anonymousUid, isNotNull);
      result['anonymousSignIn'] = true;

      // 2. Accept the real code — the QR path when the driver decoded
      // the desk QR, the manual-code path otherwise. Both write the
      // same claim document. The QR carries the shop's Firebase config
      // (multi-shop); a manual code carries none, so the harness
      // supplies the shop's config from phone-config.json out-of-band
      // (the same values the QR would have carried).
      pairing.beginPairing();
      if (usedQr) {
        pairing.acceptQr(input['qrPayload'] as String);
      } else {
        pairing.setKnownFirebaseConfig(
          ShopFirebaseConfig.fromJson(config),
        );
        pairing.acceptManualCode(input['manualCode'] as String);
      }
      expect(pairing.state, PairingState.awaitingConfirmation);

      // 3. Claim → the watcher answers with token + identity.
      final identity = await pairing.confirmPairing();
      expect(pairing.state, PairingState.paired);
      expect(pairing.demoMode, isFalse);
      expect(identity.name, input['businessName']);
      expect(identity.bookerId, input['bookerId']);
      expect(identity.bookerName, isNotEmpty);
      result['paired'] = true;
      result['businessName'] = identity.name;
      result['bookerId'] = identity.bookerId;
      result['bookerName'] = identity.bookerName;

      // The token is checked for shape only — never printed, never
      // written to the result file.
      final token = await pairing.deviceToken();
      expect(token, isNotNull);
      final tokenShapeOk =
          RegExp(r'^\d+\|[0-9a-f]{64}$').hasMatch(token!);
      expect(tokenShapeOk, isTrue);
      result['tokenShapeOk'] = tokenShapeOk;

      // 4. PIN against the server: wrong → false, desk PIN → true.
      expect(
        await pairing.verifyPin(input['wrongPin'] as String),
        isFalse,
      );
      result['pinWrongFalse'] = true;
      expect(await pairing.verifyPin(input['pin'] as String), isTrue);
      result['pinOkTrue'] = true;

      // 5. First sync: sync/state authenticates with the token.
      final firstSync = await sync.runFirstSync();
      expect(firstSync.demo, isFalse);
      expect(sync.syncState, isNotNull);
      expect(sync.syncState!.businessName, input['businessName']);
      expect(sync.syncState!.catalogueVersion, isNotEmpty);
      result['syncStateOk'] = true;
      result['catalogueVersion'] = sync.syncState!.catalogueVersion;
      result['shopsVersion'] = sync.syncState!.shopsVersion;

      // 6. Disconnect revokes the token: the next call 401s.
      await pairing.disconnect();
      expect(pairing.state, PairingState.disconnected);
      expect(await pairing.deviceToken(), isNull);
      result['disconnectOk'] = true;
      var got401 = false;
      try {
        await bookerHttp.fetchSyncState(deviceToken: token);
      } on BookerHttpFailure catch (e) {
        got401 = e.code == 'session_expired' && e.status == 401;
      }
      expect(got401, isTrue);
      result['token401AfterDisconnect'] = true;

      if (resultPath != null) {
        await File(resultPath).writeAsString(jsonEncode(result));
      }
    },
    timeout: const Timeout(Duration(minutes: 3)),
    skip: live ? false : 'Set RUN_LIVE_PROOF=1 with LIVE_PROOF_INPUT to run the live proof.',
  );
}

/// Reads the phone Firebase config (apiKey + projectId) from the file.
/// The driver passes the project-2 config via LIVE_PROOF_CONFIG when
/// the proof runs against a second shop's project; otherwise the
/// project-1 phone-config.json is used. The values are never printed.
Map<String, dynamic> _readPhoneConfig() {
  final envPath = Platform.environment['LIVE_PROOF_CONFIG'];
  final candidates = <String>[
    '../stage-0-spike/phone-config.json',
    '/home/hatch/workspace/karobar-order-booker/stage-0-spike/phone-config.json',
  ];
  if (envPath != null) candidates.insert(0, envPath);
  for (final path in candidates) {
    final file = File(path);
    if (file.existsSync()) {
      return jsonDecode(file.readAsStringSync()) as Map<String, dynamic>;
    }
  }
  throw StateError('phone-config.json not found in any known location');
}
