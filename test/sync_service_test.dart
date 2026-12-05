import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:orderbooker/services/api_contract.dart';
import 'package:orderbooker/services/booker_http.dart';
import 'package:orderbooker/services/mailbox_service.dart';
import 'package:orderbooker/services/pairing_service.dart';
import 'package:orderbooker/services/sync_service.dart';

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
  });

  group('first sync', () {
    test('live sync calls sync/state and stores the stamps', () async {
      // Fake a paired phone: claim answered by the watcher.
      final gateway = FakeMailboxGateway(online: true);
      final mailbox = MailboxService(gateway: gateway);
      final pairing = PairingService(
        mailbox: mailbox,
        secureStore: MemorySecureStore(),
      );
      pairing.beginPairing();
      pairing.acceptQr(jsonEncode({
        'v': 1,
        'project': 'test-shop-project',
        'b': 'CITY PHARMACY',
        'c': '0123456789abcdef0123456789abcdef',
        'e': DateTime.now()
            .add(const Duration(minutes: 10))
            .millisecondsSinceEpoch,
        // TEST Firebase config — obviously fake demo-only values.
        'firebase': {
          'apiKey': 'TEST-API-KEY',
          'authDomain': 'test-shop-project.firebaseapp.com',
          'projectId': 'test-shop-project',
          'storageBucket': 'test-shop-project.firebasestorage.app',
          'messagingSenderId': '000000000000',
          'appId': '1:000000000000:web:0000000000000000000000',
        },
      }));
      final claim = pairing.confirmPairing();
      await Future<void>.delayed(const Duration(milliseconds: 50));
      gateway.answerDocument(
        MailboxCollections.pairingClaims,
        'fake-doc-0',
        {
          MailboxFields.status: MailboxStatus.paired,
          MailboxFields.deviceToken:
              '7|aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          MailboxFields.businessName: 'CITY PHARMACY',
          MailboxFields.booker: {
            MailboxFields.bookerId: 28,
            MailboxFields.bookerName: 'TEST-Booker-Stage1',
          },
        },
      );
      await claim;
      final httpClient = BookerHttpClient(
        baseUrl: 'http://test.invalid',
        client: MockClient((request) async {
          expect(request.url.path, BookerApi.syncState);
          return http.Response(
            '{"business_name": "CITY PHARMACY", "booker": {"id": 28, '
            '"name": "TEST-Booker-Stage1"}, '
            '"catalogue_version": "14203:2026-12-04 06:29:13", '
            '"shops_version": "4", "schemes_version": "3:2026-12-04", '
            '"stock_as_of": "2026-12-04T10:00:00.000Z"}',
            200,
          );
        }),
      );
      final sync = SyncService(
        mailbox: mailbox,
        pairing: pairing,
        bookerHttp: httpClient,
      );
      final seen = <SyncStage>[];
      final result = await sync.runFirstSync(
        onStage: (stage) => seen.add(stage.stage),
      );
      expect(result.demo, isFalse);
      expect(seen, [
        SyncStage.connecting,
        SyncStage.loadingShops,
        SyncStage.loadingProducts,
        SyncStage.preparingOfflineData,
      ]);
      expect(result.stages.every((s) => s.done), isTrue);
      expect(sync.lastSuccessfulSync, isNotNull);
      expect(sync.syncState, isNotNull);
      expect(sync.syncState!.businessName, 'CITY PHARMACY');
      expect(sync.syncState!.catalogueVersion, startsWith('14203:'));
      expect(sync.health, SyncHealth.online);
    });

    test('demo mode when the mailbox is offline', () async {
      final mailbox =
          MailboxService(gateway: FakeMailboxGateway(online: false));
      final sync = SyncService(mailbox: mailbox);
      final result = await sync.runFirstSync();
      expect(result.demo, isTrue);
      expect(result.stages.every((s) => s.done), isTrue);
      expect(sync.health, SyncHealth.attention);
    });

    test('demo mode when no server address is configured', () async {
      // Mailbox online, but sync/state has nowhere to go — the app
      // stays in demo mode and says so honestly.
      final mailbox =
          MailboxService(gateway: FakeMailboxGateway(online: true));
      final sync = SyncService(mailbox: mailbox);
      final result = await sync.runFirstSync();
      expect(result.demo, isTrue);
      expect(sync.syncState, isNull);
    });

    test('failure recording and clearing', () {
      final mailbox =
          MailboxService(gateway: FakeMailboxGateway(online: true));
      final sync = SyncService(mailbox: mailbox);
      sync.recordFailure();
      expect(sync.failedItems, 1);
      expect(sync.health, SyncHealth.failed);
      sync.clearFailures();
      expect(sync.failedItems, 0);
      expect(sync.health, SyncHealth.online);
    });
  });

  group('error gallery', () {
    test('every gallery code maps to actionable copy', () {
      for (final code in ErrorGallery.allCodes) {
        final info = ErrorGallery.forCode(code);
        expect(info.title, isNotEmpty);
        expect(info.whatHappened, isNotEmpty);
        expect(info.dataSafe, isNotEmpty);
        expect(info.nextAction, isNotEmpty);
        expect(info.actionLabel, isNotEmpty);
      }
    });

    test('expired-code copy tells the booker to ask the desk', () {
      final info = ErrorGallery.forCode(BookerErrorCodes.codeExpired);
      expect(info.whatHappened, contains('expired'));
      expect(info.nextAction, contains('fresh QR'));
    });

    test('unknown code falls back to a generic entry', () {
      final info = ErrorGallery.forCode('no_such_code');
      expect(info.title, 'Something went wrong');
    });
  });
}
