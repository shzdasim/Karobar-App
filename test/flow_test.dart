import 'dart:convert';
import 'dart:io';

import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:orderbooker/main.dart';
import 'package:orderbooker/models.dart';
import 'package:orderbooker/screens/home.dart';
import 'package:orderbooker/services/api_contract.dart';
import 'package:orderbooker/services/mailbox_service.dart';
import 'package:orderbooker/services/pairing_service.dart';
import 'package:orderbooker/services/sync_service.dart';
import 'package:orderbooker/services/sync_store.dart';
import 'package:orderbooker/state/app_state.dart';

/// Test app state: the mailbox is the in-memory fake (offline demo mode)
/// and the PIN/token store is in-memory, so no platform channels are
/// needed. The pairing/PIN behaviour under test is identical.
AppState testAppState({SyncStore? syncStore}) {
  final mailbox = MailboxService(gateway: FakeMailboxGateway(online: false));
  // The fixture phone is a PAIRED phone: a device token is stored, so
  // the mailbox transport runs (and fails with `server_unreachable`
  // on the offline fake) instead of failing with `session_expired`
  // for a missing token. Correction 1: the transport needs no
  // address, so the token is the only credential standing between
  // the fixture and the server. (MemorySecureStore.write runs its
  // body synchronously — no await inside — so the token is stored
  // before the state below reads it.)
  final secure = MemorySecureStore();
  secure.write('pairing_device_token', '1|fixture-device-token');
  final pairing = PairingService(
    mailbox: mailbox,
    secureStore: secure,
  );
  return AppState(
    mailbox: mailbox,
    pairing: pairing,
    sync: SyncService(mailbox: mailbox),
    syncStore: syncStore,
  );
}

/// Test-only fixtures (never imported by lib/): two products + one shop
/// seeded through the real [SyncStore] cache, so the catalogue/shops
/// screens run their live-data path in widget tests.
Future<AppState> testAppStateWithLiveFixtures() async {
  final dir = await Directory.systemTemp.createTemp('orderbooker-test-');
  final store = SyncStore(directory: dir);
  await store.saveShops([
    const Shop(
      id: 'al-madina',
      serverId: 1,
      name: 'Al-Madina Medical Store',
      owner: '',
      phone: '0301-1112233',
      area: 'Saddar',
      distanceKm: 0,
      lastOrder: '2 Dec',
      approved: true,
      status: 'active',
    ),
  ]);
  await store.saveCatalogue([
    const Product(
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
    ),
    const Product(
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
    ),
  ]);
  final state = testAppState(syncStore: store);
  await state.loadCachedData();
  return state;
}

/// Full first-slice flow: splash -> welcome -> QR -> pairing -> PIN ->
/// home -> shops -> shop details -> catalogue -> add to cart (x2) ->
/// cart -> review -> confirm -> result. Also covers reorder from home.
void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
  });

  testWidgets('splash auto-advances to Welcome on first run',
      (tester) async {
    await tester.pumpWidget(OrderBookerApp(state: testAppState()));
    expect(find.text('Karobar-App'), findsWidgets);
    await tester.pumpAndSettle();
    expect(find.text('Book orders from the field'), findsOneWidget);
    expect(
      find.text(
        'Connect to your Karobar business to view products, prices '
        'and stock, and book customer orders.',
      ),
      findsOneWidget,
    );
  });

  testWidgets('pairing flow reaches Home after PIN entry', (tester) async {
    // Online fake so the claim can complete: the mailbox connects to
    // the TEST project from the QR payload, and the test itself plays
    // the PC watcher by answering the claim (the fake never answers on
    // its own). The offline demo pairing is gone — an unreachable
    // mailbox now fails pairing instead (see pairing_service_test).
    final gateway = FakeMailboxGateway(online: true);
    final mailbox = MailboxService(gateway: gateway);
    final pairing = PairingService(
      mailbox: mailbox,
      secureStore: MemorySecureStore(),
    );
    final state = AppState(
      mailbox: mailbox,
      pairing: pairing,
      sync: SyncService(mailbox: mailbox),
    );
    await tester.pumpWidget(OrderBookerApp(state: state));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Connect to Karobar-App'));
    await tester.pumpAndSettle();
    expect(find.text('Scan pairing QR'), findsOneWidget);

    // No simulate button in the production UI (the camera cannot run
    // under flutter test): drive the QR accept directly through the
    // pairing service with the same v2 payload the desk QR carries,
    // then navigate to the confirm screen.
    final qrPayload = {
      'v': 2,
      'project': 'test-shop-project',
      'b': 'City Care Pharmacy',
      'c': '0123456789abcdef0123456789abcdef',
      'e': DateTime.now().add(const Duration(minutes: 10))
          .millisecondsSinceEpoch,
      'w': {
        'apiKey': 'TEST-API-KEY',
        'authDomain': 'test-shop-project.firebaseapp.com',
        'projectId': 'test-shop-project',
        'storageBucket': 'test-shop-project.firebasestorage.app',
        'messagingSenderId': '000000000000',
        'appId': '1:000000000000:web:0000000000000000000000',
      },
    };
    pairing.acceptQr(jsonEncode(qrPayload));
    GoRouter.of(
      tester.element(find.text('Scan pairing QR')),
    ).push('/pair/confirm');
    await tester.pumpAndSettle();
    expect(find.text('Connect business'), findsOneWidget);

    await tester.tap(find.text('Connect this business'));
    // Wait until the claim is written, then answer it as the PC
    // watcher would. (Answering before the write would be overwritten
    // by the pending claim document.)
    for (var i = 0; i < 20; i++) {
      await tester.pump(const Duration(milliseconds: 50));
      final written = await gateway.readDocument(
        MailboxCollections.pairingClaims,
        'fake-doc-0',
      );
      if (written != null) break;
    }
    gateway.answerDocument(
      MailboxCollections.pairingClaims,
      'fake-doc-0',
      {
        MailboxFields.status: MailboxStatus.paired,
        MailboxFields.deviceToken:
            '7|aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        MailboxFields.pairingId: 4,
        MailboxFields.booker: {
          MailboxFields.bookerId: 28,
          MailboxFields.bookerName: 'Ahmed Raza',
          MailboxFields.bookerEmail: 'ahmed@karobar.local',
        },
        MailboxFields.businessName: 'City Care Pharmacy',
      },
    );
    await tester.pumpAndSettle();
    expect(find.text('Enter your PIN'), findsWidgets);

    for (final d in ['1', '2', '3', '4']) {
      await tester.tap(find.text(d));
      await tester.pump();
    }
    await tester.pumpAndSettle();
    // PIN entry advances to first sync (A6), then ready (A7), then Home.
    expect(find.text('First sync'), findsOneWidget);
    await tester.pumpAndSettle();
    await tester.tap(find.text('Continue'));
    await tester.pumpAndSettle();
    expect(find.text('Start booking'), findsOneWidget);
    await tester.tap(find.text('Start booking'));
    await tester.pumpAndSettle();
    expect(find.text('${greetingForHour(DateTime.now().hour)}, Ahmed Raza'), findsOneWidget);
    // 'My route' is below the fold in the test viewport — scroll to it.
    await tester.scrollUntilVisible(find.text('My route'), 300);
    expect(find.text('My route'), findsOneWidget);
  });

  testWidgets('QR code entry rejects a short code, accepts 6 digits',
      (tester) async {
    await tester.pumpWidget(OrderBookerApp(state: testAppState()));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Connect to Karobar-App'));
    await tester.pumpAndSettle();

    await tester.enterText(find.byType(TextField), '123');
    await tester.tap(find.text('Continue with code'));
    await tester.pumpAndSettle();
    expect(find.text('Enter the 6-digit pairing code.'), findsOneWidget);
    expect(find.text('Scan pairing QR'), findsOneWidget);

    await tester.enterText(find.byType(TextField), '123456');
    await tester.tap(find.text('Continue with code'));
    await tester.pumpAndSettle();
    expect(find.text('Connect business'), findsOneWidget);
  });

  testWidgets('catalogue -> cart -> review -> submit totals Rs. 8,700',
      (tester) async {
    // Tall viewport so the quantity sheet + keypad fits without scrolling.
    tester.view.physicalSize = const Size(800, 1400);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    // Fixture seeding does real file I/O: inside testWidgets it must
    // run in the real async zone (FakeAsync otherwise never completes
    // it — the test hangs at startup).
    final state =
        await tester.runAsync(() => testAppStateWithLiveFixtures());
    await tester.pumpWidget(OrderBookerApp(state: state));
    await tester.pumpAndSettle();
    // Pair quickly: welcome -> I already connected -> PIN.
    await tester.tap(find.text('I already connected'));
    await tester.pumpAndSettle();
    for (final d in ['5', '5', '5', '5']) {
      await tester.tap(find.text(d));
      await tester.pump();
    }
    await tester.pumpAndSettle();
    // Demo PIN: no live business identity, so the generic greeting.
    expect(find.text('${greetingForHour(DateTime.now().hour)}, Booker'), findsOneWidget);

    // New Order -> shops -> Al-Madina details -> catalogue.
    await tester.tap(find.text('New Order'));
    await tester.pumpAndSettle();
    expect(find.textContaining('Your assigned shops'), findsOneWidget);
    await tester.tap(find.text('Al-Madina Medical Store').first);
    await tester.pumpAndSettle();
    await tester.tap(find.text('Start Visit / New Order'));
    await tester.pumpAndSettle();
    expect(find.text('Paracetamol Tablets'), findsOneWidget);

    // Add Paracetamol x10 packs via keypad.
    await tester.tap(find.widgetWithText(FilledButton, 'Add').first);
    await tester.pumpAndSettle();
    await tester.tap(find.text('Keypad'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('1'));
    await tester.tap(find.text('0'));
    await tester.pump();
    await tester.tap(find.text('Add to order'));
    await tester.pumpAndSettle();
    expect(
      find.text('1 lines · 10 packs | Estimated total Rs. 6,400'),
      findsOneWidget,
    );

    // Add Vitamin C x2 packs.
    await tester.tap(find.widgetWithText(FilledButton, 'Add').at(1));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Keypad'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('2'));
    await tester.pump();
    await tester.tap(find.text('Add to order'));
    await tester.pumpAndSettle();
    expect(
      find.text('2 lines · 12 packs | Estimated total Rs. 8,700'),
      findsOneWidget,
    );

    // Let the "Product added" snackbar (floating, bottom) dismiss so it
    // cannot cover the bottom-bar button.
    await tester.pump(const Duration(seconds: 5));
    await tester.pumpAndSettle();

    // Cart -> Review -> Confirm -> Result.
    await tester.tap(find.text('Review Order'));
    await tester.pumpAndSettle();
    expect(find.text('Cart'), findsOneWidget);
    expect(find.text('Rs. 8,700'), findsWidgets);

    await tester.tap(find.text('Review Order'));
    await tester.pumpAndSettle();
    expect(find.text('Review Order Request'), findsOneWidget);
    expect(
      find.text(
        'This request will be sent to Karobar-App for processing. '
        'Stock and final pricing will be confirmed by the order desk. '
        'This does not reserve stock and does not create an invoice.',
      ),
      findsOneWidget,
    );

    await tester.tap(find.text('Submit Order Request'));
    await tester.pumpAndSettle();
    // The whole confirm interaction runs in the real async zone:
    // submitting awaits the draft persistence (real file I/O), which
    // never completes inside testWidgets' fake-async zone — neither
    // the tap alone nor the pump alone in the real zone is enough,
    // because the press is dispatched on the pump and _confirm must
    // both start and finish there (same root cause as the
    // fixture-setup runAsync fix above).
    await tester.runAsync(() async {
      await tester.tap(find.text('Confirm & Submit'));
      // _confirm awaits real file I/O (the draft persistence) plus
      // the mailbox call: neither completes inside testWidgets'
      // fake-async zone, and pumpAndSettle returns early because no
      // frames are scheduled while it awaits — so poll in real time,
      // pumping frames as they arrive, until the result screen
      // appears (same root cause as the fixture-setup runAsync fix).
      for (var i = 0; i < 100; i++) {
        await Future.delayed(const Duration(milliseconds: 100));
        await tester.pump();
        if (find.text('Check order status').evaluate().isNotEmpty) {
          break;
        }
      }
    });
    await tester.pumpAndSettle();
    // The fixture mailbox is offline and the phone holds a device
    // token, so the real submit fails with an UNKNOWN outcome — the
    // request never left the phone, but the app cannot prove that
    // from a dead mailbox, so it says so honestly instead of
    // claiming a failure. No fake success, draft preserved.
    expect(
      find.text(
        'We couldn\'t confirm whether Karobar-App received this order. '
        'Check order status before submitting again.',
      ),
      findsOneWidget,
    );
    // Check status: the mailbox is still offline, so the check
    // reports it could not confirm — and only then is a retry
    // offered (the unknown-outcome recovery, prompt §6.11).
    await tester.tap(find.text('Check order status'));
    await tester.pumpAndSettle();
    expect(find.textContaining('Could not check status'), findsOneWidget);
    await tester.tap(find.text('Submit again (confirmed safe)'));
    await tester.pumpAndSettle();
    expect(find.text('Review Order Request'), findsOneWidget);
    expect(find.text('Rs. 8,700'), findsWidgets);
  });

  testWidgets('Home shows honest empty states with no orders or drafts',
      (tester) async {
    await tester.pumpWidget(OrderBookerApp(state: testAppState()));
    await tester.pumpAndSettle();
    await tester.tap(find.text('I already connected'));
    await tester.pumpAndSettle();
    for (final d in ['1', '2', '3', '4']) {
      await tester.tap(find.text(d));
      await tester.pump();
    }
    await tester.pumpAndSettle();

    expect(find.text('No saved drafts yet. Start a new order from a shop.'),
        findsOneWidget);
    expect(find.text('No orders submitted yet.'), findsOneWidget);
  });

  testWidgets('Order again from Orders copies the order into a new draft',
      (tester) async {
    final state = testAppState();
    state.ordersRepo.upsert(
      ServerOrder.fromJson({
        'id': 42,
        'reference': 'ORD-2026-0001',
        'booker_user_id': 28,
        'customer_id': 1,
        'status': 'received',
        'delivery_note': null,
        'estimated_total': 8700,
        'idempotency_key': 'key-1',
        'sale_invoice_id': null,
        'sale_invoice': null,
        'rejected_reason': null,
        'over_stock': false,
        'lines': [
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
        'timeline': [
          {'status': 'received', 'at': '2026-12-05 10:00:00'},
        ],
        'received_at': '2026-12-05 10:00:00',
        'created_at': '2026-12-05 10:00:00',
        'updated_at': '2026-12-05 10:00:00',
      }),
    );
    await tester.pumpWidget(OrderBookerApp(state: state));
    await tester.pumpAndSettle();
    await tester.tap(find.text('I already connected'));
    await tester.pumpAndSettle();
    for (final d in ['1', '2', '3', '4']) {
      await tester.tap(find.text(d));
      await tester.pump();
    }
    await tester.pumpAndSettle();

    await tester.tap(find.text('View all orders'));
    await tester.pumpAndSettle();
    expect(find.textContaining('ORD-2026-0001'), findsWidgets);
    await tester.tap(find.textContaining('ORD-2026-0001').first);
    await tester.pumpAndSettle();
    expect(find.text('ORD-2026-0001'), findsWidgets);
    await tester.scrollUntilVisible(find.text('Order again'), 300);
    await tester.tap(find.text('Order again'));
    await tester.pumpAndSettle();
    expect(find.text('Cart'), findsOneWidget);
    expect(find.text('Rs. 8,700'), findsWidgets);
  });
}
