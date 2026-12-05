// Smoke test: the app builds and reaches the Welcome screen.
// (Restored 2026-12-05: `flutter create --platforms=web .` overwrote
// this file with the default counter template, which references a
// non-existent MyApp.)
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:orderbooker/main.dart';
import 'package:orderbooker/services/mailbox_service.dart';
import 'package:orderbooker/services/pairing_service.dart';
import 'package:orderbooker/services/sync_service.dart';
import 'package:orderbooker/state/app_state.dart';

void main() {
  testWidgets('app smoke test: splash advances to Welcome', (tester) async {
    SharedPreferences.setMockInitialValues({});
    final mailbox = MailboxService(gateway: FakeMailboxGateway(online: false));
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
    expect(find.text('Karobar-App'), findsWidgets);
    await tester.pumpAndSettle();
    expect(find.text('Book orders from the field'), findsOneWidget);
  });
}
