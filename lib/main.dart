import 'package:material_ui/material_ui.dart';
import 'package:go_router/go_router.dart';
import 'state/app_state.dart';
import 'theme.dart';
import 'services/mailbox_service.dart';
import 'services/mailbox_transport.dart';
import 'services/pairing_service.dart';
import 'services/sync_service.dart';
import 'screens/pairing.dart';
import 'screens/diagnostics.dart';
import 'screens/sync.dart';
import 'screens/home.dart';
import 'screens/shops.dart';
import 'screens/catalogue.dart';
import 'screens/cart.dart';
import 'screens/review.dart';
import 'screens/orders.dart';
import 'screens/more.dart';
import 'screens/areas.dart';
import 'screens/route_activity.dart';

/// Karobar-App Order Booker — first working slice + Stage 1 pairing/auth
/// + P1/P2 live catalogue/shops (contract §4.2) + Correction 1 mailbox
/// transport.
///
/// Navigation: go_router with a ShellRoute for the four bottom-nav tabs
/// (Home / Shops / Orders / More). Pairing runs through the Firebase
/// mailbox for the shop in the scanned QR (multi-shop: the QR carries
/// the shop's Firebase config); every post-pairing call (PIN, sync,
/// catalogue, shops, orders) travels through that SAME mailbox — the
/// phone never types, stores, or is asked for a server address.
Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  final mailbox = MailboxService();
  // The mailbox IS the transport (Correction 1): no server address
  // exists anywhere in the app any more. The transport reads the
  // device token / device id through the pairing layer's public
  // surface; the pairing service holds this same transport instance
  // for PIN verification and disconnect (the pairing files are
  // locked, so the late-variable wiring below is how the two
  // reference each other without changing them).
  late final PairingService pairing;
  final bookerHttp = MailboxTransport(
    mailbox: mailbox,
    deviceToken: () => pairing.deviceToken(),
    deviceId: () => pairing.deviceId(),
  );
  pairing = PairingService(mailbox: mailbox, bookerHttp: bookerHttp);
  final sync = SyncService(
    mailbox: mailbox,
    pairing: pairing,
    bookerHttp: bookerHttp,
  );
  // Restore a saved pairing. Any failure here (no storage, corrupt
  // record) means "not paired" — the demo flow still works.
  var wasPaired = false;
  try {
    wasPaired = await pairing.restore();
  } catch (_) {
    wasPaired = false;
  }
  final state = AppState(
    mailbox: mailbox,
    pairing: pairing,
    sync: sync,
    bookerHttp: bookerHttp,
    initiallyPaired: wasPaired,
  );
  // Warm the live-data cache so the app can browse last-synced
  // catalogue/shops offline. Failures here mean "no cache" — the
  // screens show their empty / not-synced states.
  try {
    await state.loadCachedData();
  } catch (_) {
    // No cache — screens show their empty states.
  }
  runApp(OrderBookerApp(state: state));
}

class OrderBookerApp extends StatefulWidget {
  OrderBookerApp({super.key, AppState? state}) : state = state ?? AppState();

  final AppState state;

  @override
  State<OrderBookerApp> createState() => _OrderBookerAppState();
}

class _OrderBookerAppState extends State<OrderBookerApp> {
  late final AppState _state;
  late final GoRouter _router;

  @override
  void initState() {
    super.initState();
    _state = widget.state;
    _router = GoRouter(
      initialLocation: '/',
      routes: [
        GoRoute(
          path: '/',
          builder: (context, state) => const SplashScreen(),
        ),
        GoRoute(
          path: '/welcome',
          builder: (context, state) => const WelcomeScreen(),
        ),
        GoRoute(
          path: '/pair/qr',
          builder: (context, state) => const QrScanScreen(),
        ),
        GoRoute(
          path: '/pair/confirm',
          builder: (context, state) => const PairingConfirmScreen(),
        ),
        GoRoute(
          path: '/pin',
          builder: (context, state) => PinScreen(
            next: state.uri.queryParameters['next'] ?? '/home',
          ),
        ),
        GoRoute(
          path: '/pair/sync',
          builder: (context, state) => const FirstSyncScreen(),
        ),
        GoRoute(
          path: '/pair/ready',
          builder: (context, state) => const ConnectionReadyScreen(),
        ),
        GoRoute(
          path: '/sync/conflict',
          builder: (context, state) => const SyncConflictScreen(),
        ),
        GoRoute(
          path: '/sync/offline',
          builder: (context, state) => const OfflineExplainerScreen(),
        ),
        GoRoute(
          path: '/errors',
          builder: (context, state) => const ErrorGalleryScreen(),
        ),
        GoRoute(
          path: '/notifications',
          builder: (context, state) => const NotificationsScreen(),
        ),
        GoRoute(
          path: '/sync',
          builder: (context, state) => const SyncScreen(),
        ),
        GoRoute(
          path: '/shops/add',
          builder: (context, state) => const AddShopScreen(),
        ),
        GoRoute(
          path: '/shops/map',
          builder: (context, state) => const ShopsMapScreen(),
        ),
        GoRoute(
          path: '/areas',
          builder: (context, state) => const MyAreasScreen(),
        ),
        GoRoute(
          path: '/activity',
          builder: (context, state) => const RouteActivityScreen(),
        ),
        GoRoute(
          path: '/shops/:id',
          builder: (context, state) => ShopDetailsScreen(
            shopId: state.pathParameters['id']!,
          ),
        ),
        GoRoute(
          path: '/catalogue/:shopId',
          builder: (context, state) => CatalogueScreen(
            shopId: state.pathParameters['shopId']!,
          ),
        ),
        GoRoute(
          path: '/product/:id',
          builder: (context, state) => ProductDetailScreen(
            productId: state.pathParameters['id']!,
          ),
        ),
        GoRoute(
          path: '/cart',
          builder: (context, state) => const CartScreen(),
        ),
        GoRoute(
          path: '/review',
          builder: (context, state) => const ReviewScreen(),
        ),
        GoRoute(
          path: '/review/confirm',
          builder: (context, state) => const ConfirmSubmitScreen(),
        ),
        GoRoute(
          path: '/result',
          builder: (context, state) => ResultScreen(
            ref: state.uri.queryParameters['ref'] ?? '',
            outcome:
                state.uri.queryParameters['outcome'] ?? 'submitted',
            message: state.uri.queryParameters['message'],
          ),
        ),
        GoRoute(
          path: '/orders/:ref',
          builder: (context, state) => OrderDetailsScreen(
            ref: state.pathParameters['ref']!,
          ),
        ),
        GoRoute(
          path: '/more/diagnostics',
          builder: (context, state) => const DiagnosticsScreen(),
        ),
        GoRoute(
          path: '/more/business',
          builder: (context, state) => const BusinessScreen(),
        ),
        GoRoute(
          path: '/more/settings',
          builder: (context, state) => const SettingsScreen(),
        ),
        GoRoute(
          path: '/more/language',
          builder: (context, state) => const LanguageScreen(),
        ),
        GoRoute(
          path: '/more/help',
          builder: (context, state) => const HelpScreen(),
        ),
        ShellRoute(
          builder: (context, state, child) => ScaffoldShell(child: child),
          routes: [
            GoRoute(
              path: '/home',
              builder: (context, state) => const HomeScreen(),
            ),
            GoRoute(
              path: '/shops',
              builder: (context, state) => const ShopsScreen(),
            ),
            GoRoute(
              path: '/orders',
              builder: (context, state) => OrdersScreen(
                initialTab:
                    state.uri.queryParameters['tab'] ?? 'all',
              ),
            ),
            GoRoute(
              path: '/more',
              builder: (context, state) => const MoreScreen(),
            ),
          ],
        ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    return AppStateScope(
      state: _state,
      child: ListenableBuilder(
        listenable: _state,
        builder: (context, child) => MaterialApp.router(
          title: 'Karobar-App Order Booker',
          theme: KarobarTheme.light(),
          darkTheme: KarobarTheme.dark(),
          themeMode: _state.themeMode,
          routerConfig: _router,
        ),
      ),
    );
  }
}

/// Bottom navigation shell for the four main tabs.
class ScaffoldShell extends StatelessWidget {
  const ScaffoldShell({super.key, required this.child});

  final Widget child;

  static const _tabs = ['/home', '/shops', '/orders', '/more'];

  int _indexFor(String location) {
    for (var i = 0; i < _tabs.length; i++) {
      if (location == _tabs[i] || location.startsWith('${_tabs[i]}?')) {
        return i;
      }
    }
    return 0;
  }

  @override
  Widget build(BuildContext context) {
    final location = GoRouterState.of(context).matchedLocation;
    final index = _indexFor(location);
    final state = AppStateScope.of(context);
    final attentionCount =
        state.draftCount + state.waitingToSyncCount;
    return Scaffold(
      body: Column(
        children: [
          // P5 — persistent, compact offline banner. Shown only after
          // a real call failed with `server_unreachable` (AppState
          // tracks it from HTTP outcomes — there is no separate
          // connectivity watcher to drift out of sync with). It never
          // claims "offline" while calls succeed, and it always shows
          // the last successful sync so cached data is never mistaken
          // for live data.
          if (state.isOffline)
            Material(
              color: Theme.of(context).colorScheme.errorContainer,
              child: InkWell(
                onTap: () => context.push('/sync'),
                child: Padding(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 16,
                    vertical: 8,
                  ),
                  child: Row(
                    children: [
                      Icon(
                        Icons.cloud_off_outlined,
                        size: 18,
                        color: Theme.of(context).colorScheme.onErrorContainer,
                      ),
                      const SizedBox(width: 8),
                      Expanded(
                        child: Text(
                          'You\'re offline — ${state.lastSyncLabel}. '
                          'Drafts and queued orders are safe on this '
                          'phone. Tap for the Sync Center.',
                          style: TextStyle(
                            fontSize: 13,
                            color: Theme.of(context)
                                .colorScheme
                                .onErrorContainer,
                          ),
                        ),
                      ),
                      const Icon(Icons.chevron_right, size: 18),
                    ],
                  ),
                ),
              ),
            ),
          Expanded(child: child),
        ],
      ),
      bottomNavigationBar: NavigationBar(
        selectedIndex: index,
        onDestinationSelected: (i) => context.go(_tabs[i]),
        destinations: [
          const NavigationDestination(
            icon: Icon(Icons.home_outlined),
            selectedIcon: Icon(Icons.home),
            label: 'Home',
          ),
          const NavigationDestination(
            icon: Icon(Icons.store_outlined),
            selectedIcon: Icon(Icons.store),
            label: 'Shops',
          ),
          NavigationDestination(
            icon: Badge(
              label: Text('$attentionCount'),
              isLabelVisible: attentionCount > 0,
              child: const Icon(Icons.receipt_long_outlined),
            ),
            selectedIcon: Badge(
              label: Text('$attentionCount'),
              isLabelVisible: attentionCount > 0,
              child: const Icon(Icons.receipt_long),
            ),
            label: 'Orders',
          ),
          const NavigationDestination(
            icon: Icon(Icons.more_horiz),
            label: 'More',
          ),
        ],
      ),
    );
  }
}
