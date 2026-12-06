import 'package:material_ui/material_ui.dart';
import 'package:go_router/go_router.dart';
import '../models.dart';
import '../state/app_state.dart';
import '../services/booker_http.dart';
import '../widgets/common.dart';

/// G1 — More menu.
class MoreScreen extends StatelessWidget {
  const MoreScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final state = AppStateScope.of(context);
    final businessName = state.business?.name ?? 'Not connected';
    final bookerName = state.business?.bookerName ?? '';
    final initials = bookerName.isEmpty
        ? 'KB'
        : bookerName
            .split(' ')
            .take(2)
            .map((w) => w.isEmpty ? '' : w[0])
            .join();
    return Scaffold(
      appBar: AppBar(title: const Text('More')),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          Card(
            child: ListTile(
              leading: CircleAvatar(child: Text(initials)),
              title: Text(bookerName.isEmpty ? 'Booker' : bookerName),
              subtitle: Text('Booker · $businessName'),
              trailing: const Icon(Icons.chevron_right),
              onTap: () => context.push('/more/settings'),
            ),
          ),
          const SizedBox(height: 8),
          Card(
            child: ListTile(
              leading: const Icon(Icons.business_outlined),
              title: Text(businessName),
              subtitle: Text(
                state.demoMode
                    ? 'Not paired yet'
                    : 'Online · ${state.lastSyncLabel}',
              ),
              trailing: const Icon(Icons.chevron_right),
              onTap: () => context.push('/more/business'),
            ),
          ),
          Card(
            child: ListTile(
              leading: const Icon(Icons.layers_outlined),
              title: const Text('My Areas'),
              subtitle: Text(
                '${state.territories.length} assigned territories',
              ),
              trailing: const Icon(Icons.chevron_right),
              onTap: () => context.push('/areas'),
            ),
          ),
          Card(
            child: ListTile(
              leading: const Icon(Icons.route_outlined),
              title: const Text('Route & Activity'),
              subtitle: Text(
                '${state.todayVisitedCount} visited today · '
                '${state.todayOrdersCount} orders',
              ),
              trailing: const Icon(Icons.chevron_right),
              onTap: () => context.push('/activity'),
            ),
          ),
          Card(
            child: ListTile(
              leading: const Icon(Icons.sync_outlined),
              title: const Text('Sync center'),
              subtitle: Text(
                '${state.waitingToSyncCount} orders waiting to sync',
              ),
              trailing: const Icon(Icons.chevron_right),
              onTap: () => context.push('/sync'),
            ),
          ),
          Card(
            child: ListTile(
              leading: const Icon(Icons.settings_outlined),
              title: const Text('App settings'),
              subtitle: const Text('Theme · Language · Notifications'),
              trailing: const Icon(Icons.chevron_right),
              onTap: () => context.push('/more/settings'),
            ),
          ),
          Card(
            child: ListTile(
              leading: const Icon(Icons.help_outline),
              title: const Text('Help and support'),
              subtitle: const Text('Guides and error messages'),
              trailing: const Icon(Icons.chevron_right),
              onTap: () => context.push('/more/help'),
            ),
          ),
          Card(
            child: ListTile(
              leading: const Icon(Icons.info_outline),
              title: const Text('About'),
              subtitle: const Text(
                'Karobar-App Order Booker · Version 1.0.0',
              ),
              onTap: () => showModalBottomSheet<void>(
                context: context,
                shape: const RoundedRectangleBorder(
                  borderRadius:
                      BorderRadius.vertical(top: Radius.circular(28)),
                ),
                builder: (context) => Padding(
                  padding: const EdgeInsets.all(24),
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      ClipRRect(
                        borderRadius: BorderRadius.circular(20),
                        child: Image.asset(
                          'assets/karobar-app-logo.jpg',
                          width: 80,
                          height: 80,
                          fit: BoxFit.cover,
                        ),
                      ),
                      const SizedBox(height: 12),
                      const Text(
                        'Karobar-App Order Booker',
                        style: TextStyle(
                          fontSize: 18,
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                      const Text('Version 1.0.0'),
                      Text(state.business?.name ?? 'Not connected'),
                    ],
                  ),
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }
}

/// G4 — Settings: appearance, connection (mailbox, no address), map key.
class SettingsScreen extends StatefulWidget {
  const SettingsScreen({super.key});

  @override
  State<SettingsScreen> createState() => _SettingsScreenState();
}

class _SettingsScreenState extends State<SettingsScreen> {
  bool _notifications = true;
  bool _mapPreference = true;
  String? _connectionError;
  String? _connectionStatus;
  bool _testingConnection = false;

  Future<void> _testConnection() async {
    final state = AppStateScope.of(context);
    setState(() {
      _testingConnection = true;
      _connectionError = null;
      _connectionStatus = null;
    });
    try {
      final stamps = await state.testServerConnection();
      if (!mounted) return;
      setState(() {
        _connectionStatus =
            'Connected — ${stamps.businessName} · Booker ${stamps.bookerName}';
      });
    } on BookerHttpFailure catch (e) {
      if (!mounted) return;
      setState(() => _connectionError = e.message);
    } catch (_) {
      if (!mounted) return;
      setState(
        () => _connectionError = 'Could not reach the shop computer.',
      );
    } finally {
      if (mounted) setState(() => _testingConnection = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final state = AppStateScope.of(context);
    return Scaffold(
      appBar: AppBar(title: const Text('Settings')),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          const SectionHeader(
            icon: Icons.link_outlined,
            title: 'Connection',
          ),
          const SizedBox(height: 4),
          const Text(
            'This phone reaches the shop computer through the shop\'s '
            'Firebase mailbox — the same connection pairing used. No '
            'server address is needed, and none is asked for.',
            style: TextStyle(fontSize: 13),
          ),
          const SizedBox(height: 8),
          Row(
            children: [
              Expanded(
                child: OutlinedButton.icon(
                  onPressed: _testingConnection || !state.paired
                      ? null
                      : _testConnection,
                  icon: const Icon(Icons.wifi_outlined),
                  label: Text(
                    _testingConnection ? 'Testing…' : 'Test connection',
                  ),
                ),
              ),
            ],
          ),
          if (_connectionStatus != null) ...[
            const SizedBox(height: 8),
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Icon(
                  Icons.check_circle_outline,
                  size: 18,
                  color: Theme.of(context).colorScheme.primary,
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    _connectionStatus!,
                    style: TextStyle(
                      color: Theme.of(context).colorScheme.primary,
                    ),
                  ),
                ),
              ],
            ),
          ],
          if (_connectionError != null) ...[
            const SizedBox(height: 8),
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Icon(
                  Icons.error_outline,
                  size: 18,
                  color: Theme.of(context).colorScheme.error,
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    _connectionError!,
                    style: TextStyle(
                      color: Theme.of(context).colorScheme.error,
                    ),
                  ),
                ),
              ],
            ),
          ],
          if (!state.paired) ...[
            const SizedBox(height: 8),
            const Text(
              'Not paired yet — pair this phone from the shop computer '
              'to connect.',
              style: TextStyle(fontSize: 13),
            ),
          ],
          const SizedBox(height: 24),
          const SectionHeader(
            icon: Icons.map_outlined,
            title: 'Map',
          ),
          const SizedBox(height: 4),
          const Text(
            'The shops map is OpenStreetMap — it works for every user '
            'with no key, no account and no setup. Use the "Show map" '
            'switch below to hide the map view.',
            style: TextStyle(fontSize: 13),
          ),
          const SizedBox(height: 24),
          const SectionHeader(
            icon: Icons.palette_outlined,
            title: 'Appearance — Karobar Blue (one theme)',
          ),
          const SizedBox(height: 8),
          SegmentedButton<ThemeMode>(
            segments: const [
              ButtonSegment(
                value: ThemeMode.light,
                label: Text('Light'),
                icon: Icon(Icons.light_mode_outlined),
              ),
              ButtonSegment(
                value: ThemeMode.dark,
                label: Text('Dark'),
                icon: Icon(Icons.dark_mode_outlined),
              ),
              ButtonSegment(
                value: ThemeMode.system,
                label: Text('System'),
                icon: Icon(Icons.settings_outlined),
              ),
            ],
            selected: {state.themeMode},
            onSelectionChanged: (s) =>
                state.setThemeMode(s.first),
          ),
          const SizedBox(height: 16),
          Card(
            child: ListTile(
              leading: const Icon(Icons.language_outlined),
              title: const Text('Language'),
              subtitle: const Text('English'),
              trailing: const Icon(Icons.chevron_right),
              onTap: () => context.push('/more/language'),
            ),
          ),
          Card(
            child: SwitchListTile(
              secondary: const Icon(Icons.notifications_outlined),
              title: const Text('Notifications'),
              value: _notifications,
              onChanged: (v) => setState(() => _notifications = v),
            ),
          ),
          Card(
            child: SwitchListTile(
              secondary: const Icon(Icons.map_outlined),
              title: const Text('Show map'),
              subtitle: const Text('Map view for shops'),
              value: _mapPreference,
              onChanged: (v) => setState(() => _mapPreference = v),
            ),
          ),
          const SizedBox(height: 16),
          OutlinedButton(
            onPressed: () async {
              final yes = await showDialog<bool>(
                context: context,
                builder: (context) => AlertDialog(
                  title: const Text('Lock the app?'),
                  content: const Text(
                    'You will need your PIN to continue. Drafts and '
                    'queued orders on this phone are safe.',
                  ),
                  actions: [
                    TextButton(
                      onPressed: () =>
                          Navigator.of(context).pop(false),
                      child: const Text('Stay signed in'),
                    ),
                    FilledButton(
                      onPressed: () =>
                          Navigator.of(context).pop(true),
                      child: const Text('Lock app'),
                    ),
                  ],
                ),
              );
              if (yes == true && context.mounted) {
                context.go('/pin');
              }
            },
            child: const Text('Lock app — PIN required to continue'),
          ),
        ],
      ),
    );
  }
}

/// G5 — Language (English-only v1).
class LanguageScreen extends StatelessWidget {
  const LanguageScreen({super.key});

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Language')),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: const [
          Card(
            child: ListTile(
              leading: Icon(Icons.check_circle),
              title: Text('English'),
              subtitle: Text('Current language'),
            ),
          ),
          Card(
            child: ListTile(
              leading: Icon(Icons.language_outlined),
              title: Text('Urdu'),
              subtitle: Text('Urdu coming in a later version'),
            ),
          ),
          Padding(
            padding: EdgeInsets.all(8),
            child: Text(
              'Layouts stay RTL-ready; numbers, phones, codes and '
              'currency always stay left-to-right.',
              style: TextStyle(fontSize: 13),
            ),
          ),
        ],
      ),
    );
  }
}

/// G3 — Connected business (one business per phone).
class BusinessScreen extends StatelessWidget {
  const BusinessScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final state = AppStateScope.of(context);
    final business = state.business;
    return Scaffold(
      appBar: AppBar(title: const Text('Connected business')),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          Card(
            child: Padding(
              padding: const EdgeInsets.all(16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  if (state.demoMode) ...[
                    Row(
                      children: [
                        Icon(
                          Icons.business_outlined,
                          color: Theme.of(context).colorScheme.primary,
                        ),
                        const SizedBox(width: 8),
                        Expanded(
                          child: Text(
                            'No business connected',
                            style:
                                Theme.of(context).textTheme.titleLarge,
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 8),
                    const Text(
                      'Scan the shop\'s QR to connect this phone.',
                      style: TextStyle(fontSize: 15),
                    ),
                    const SizedBox(height: 16),
                    FilledButton.icon(
                      onPressed: () => context.push('/pair/qr'),
                      icon: const Icon(Icons.qr_code_scanner),
                      label: const Text('Scan QR'),
                    ),
                  ] else ...[
                    Row(
                      children: [
                        Icon(
                          Icons.business_outlined,
                          color: Theme.of(context).colorScheme.primary,
                        ),
                        const SizedBox(width: 8),
                        Expanded(
                          child: Text(
                            business?.name ?? 'Not connected',
                            style:
                                Theme.of(context).textTheme.titleLarge,
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 8),
                    Row(
                      children: [
                        Icon(
                          state.isOffline
                              ? Icons.cloud_off_outlined
                              : Icons.cloud_done_outlined,
                          size: 18,
                          color:
                              Theme.of(context).colorScheme.onSurfaceVariant,
                        ),
                        const SizedBox(width: 6),
                        Expanded(
                          child: Text(
                            state.isOffline
                                ? 'Offline — ${state.lastSyncLabel}'
                                : 'Online',
                          ),
                        ),
                      ],
                    ),
                    Text(state.lastSyncLabel),
                    const SizedBox(height: 8),
                    const Row(
                      children: [
                        Icon(Icons.verified_outlined, size: 18),
                        SizedBox(width: 6),
                        Expanded(
                          child: Text(
                            'Access scope: Products · Prices · Stock · '
                            'Shops · Orders',
                          ),
                        ),
                      ],
                    ),
                  ],
                ],
              ),
            ),
          ),
          const SizedBox(height: 16),
          OutlinedButton.icon(
            onPressed: state.demoMode
                ? () => context.push('/pair/qr')
                : () async {
              final yes = await showDialog<bool>(
                context: context,
                builder: (context) => AlertDialog(
                  title: const Text('Disconnect this business?'),
                  content: const Text(
                    'One phone pairs to one business. To switch '
                    'businesses, disconnect and pair again.',
                  ),
                  actions: [
                    TextButton(
                      onPressed: () =>
                          Navigator.of(context).pop(false),
                      child: const Text('Keep connected'),
                    ),
                    FilledButton(
                      onPressed: () =>
                          Navigator.of(context).pop(true),
                      child: const Text('Disconnect / Re-pair'),
                    ),
                  ],
                ),
              );
              if (yes == true && context.mounted) {
                await AppStateScope.of(context).disconnectBusiness();
                if (context.mounted) context.go('/welcome');
              }
            },
            icon: Icon(
              state.demoMode
                  ? Icons.qr_code_scanner
                  : Icons.link_off_outlined,
            ),
            label: Text(
              state.demoMode
                  ? 'Scan QR to connect'
                  : 'Disconnect / Re-pair…',
            ),
          ),
        ],
      ),
    );
  }
}

/// F1 — Sync center: live sync state (stamps, counts, last sync).
class SyncScreen extends StatefulWidget {
  const SyncScreen({super.key});

  @override
  State<SyncScreen> createState() => _SyncScreenState();
}

class _SyncScreenState extends State<SyncScreen> {
  bool _syncing = false;
  String? _message;

  Future<void> _syncNow() async {
    final state = AppStateScope.of(context);
    setState(() {
      _syncing = true;
      _message = null;
    });
    try {
      // Pull-then-push (contract §5): sync/state first, then the
      // queued orders, then catalogue/shops/orders.
      final result = await state.syncAll();
      if (!mounted) return;
      setState(() {
        _message = result.cataloguePartial
            ? 'Partial sync — ${result.catalogueFetched} of '
                '${result.catalogueTotal} products. Retry to finish.'
            : 'Sync complete — ${result.pushed} queued order(s) sent, '
                '${result.stillQueued} still waiting, '
                '${result.catalogueTotal} products, '
                '${state.shops.length} shops, '
                '${result.ordersPulled} orders pulled.';
      });
    } on BookerHttpFailure catch (e) {
      if (e.code == 'session_expired') {
        await state.handleSessionExpired();
        if (mounted) context.push('/pin');
        return;
      }
      if (mounted) setState(() => _message = e.message);
    } catch (_) {
      if (mounted) {
        setState(() => _message = 'Sync failed. Try again.');
      }
    } finally {
      if (mounted) setState(() => _syncing = false);
    }
  }

  Future<void> _retryDraft(String draftId) async {
    final state = AppStateScope.of(context);
    OrderDraft? draft;
    for (final d in state.drafts) {
      if (d.id == draftId) draft = d;
    }
    if (draft == null) return;
    setState(() {
      _syncing = true;
      _message = null;
    });
    final order = await state.pushQueuedDraft(draft);
    if (!mounted) return;
    setState(() {
      _syncing = false;
      _message = order == null
          ? 'Still waiting — the draft was kept with its error shown '
              'above. Nothing was dropped.'
          : 'Sent — order ${order.reference} received by Karobar-App.';
    });
  }

  @override
  Widget build(BuildContext context) {
    final state = AppStateScope.of(context);
    final repo = state.catalogueRepo;
    final shops = state.shopsRepo;
    return Scaffold(
      appBar: AppBar(title: const Text('Sync center')),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          Card(
            child: Padding(
              padding: const EdgeInsets.all(16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Icon(
                        state.isOffline
                            ? Icons.cloud_off_outlined
                            : Icons.cloud_done_outlined,
                        color: Theme.of(context).colorScheme.primary,
                      ),
                      const SizedBox(width: 8),
                      Expanded(
                        child: Text(
                          state.isOffline
                              ? 'Offline — the shop computer did not answer'
                              : 'Online — connected',
                          style: const TextStyle(fontWeight: FontWeight.w700),
                        ),
                      ),
                    ],
                  ),
                  Text(
                    state.lastSyncLabel,
                  ),
                  if (state.syncMeta?.catalogueVersion != null)
                    Text(
                      'Catalogue version: '
                      '${state.syncMeta!.catalogueVersion}',
                      style: const TextStyle(fontSize: 13),
                    ),
                  if (state.syncMeta?.shopsVersion != null)
                    Text(
                      'Shops version: ${state.syncMeta!.shopsVersion}',
                      style: const TextStyle(fontSize: 13),
                    ),
                ],
              ),
            ),
          ),
          const SizedBox(height: 8),
          Card(
            child: ListTile(
              // 2026-12-05 audit: this tile showed a success check
              // even when nothing was synced yet — the icon must
              // match the state.
              leading: Icon(
                repo.hasData
                    ? Icons.check_circle_outline
                    : Icons.schedule_outlined,
              ),
              title: const Text('Product catalogue'),
              subtitle: Text(
                repo.hasData
                    ? 'Last synced ${state.lastSyncLabel} · '
                        '${repo.count} products'
                    : 'Not synced yet',
              ),
            ),
          ),
          Card(
            child: ListTile(
              leading: Icon(
                shops.hasData
                    ? Icons.check_circle_outline
                    : Icons.schedule_outlined,
              ),
              title: const Text('Shop data'),
              subtitle: Text(
                shops.hasData
                    ? 'Last synced ${state.lastSyncLabel} · '
                        '${state.shops.length} shops '
                        '(${shops.activeShops.length} approved · '
                        '${shops.pendingShops.length} pending approval)'
                    : 'Not synced yet',
              ),
            ),
          ),
          // Pending queue — every queued draft with its shop, lines,
          // total and last error (if any), plus a per-draft retry.
          // A failed push stays here with its error visible; nothing
          // is silently dropped.
          Card(
            child: Padding(
              padding: const EdgeInsets.all(16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      const Icon(Icons.cloud_upload_outlined),
                      const SizedBox(width: 8),
                      Text(
                        'Orders waiting to sync '
                        '(${state.waitingToSyncCount})',
                        style: const TextStyle(fontWeight: FontWeight.w700),
                      ),
                    ],
                  ),
                  const SizedBox(height: 8),
                  if (state.waitingToSyncCount == 0)
                    const Text(
                      'No queued orders. Drafts you queue while '
                      'offline appear here until the shop computer '
                      'receives them.',
                      style: TextStyle(fontSize: 13),
                    )
                  else
                    ...state.drafts
                        .where((d) => d.waitingToSync)
                        .map(
                          (draft) => Padding(
                            padding: const EdgeInsets.only(bottom: 12),
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  '${draft.shopName} · '
                                  '${draft.lines.length} lines · '
                                  'Estimated ${formatMoney(draft.total)}',
                                  style: const TextStyle(
                                    fontWeight: FontWeight.w600,
                                  ),
                                ),
                                const Text(
                                  'Saved on this phone — the server has '
                                  'not received this order yet.',
                                  style: TextStyle(fontSize: 13),
                                ),
                                if (draft.lastError != null)
                                  Text(
                                    'Last try failed: ${draft.lastError}',
                                    style: const TextStyle(fontSize: 13),
                                  ),
                                const SizedBox(height: 4),
                                OutlinedButton.icon(
                                  onPressed: _syncing
                                      ? null
                                      : () => _retryDraft(draft.id),
                                  icon: const Icon(Icons.refresh),
                                  label: const Text('Retry this order'),
                                ),
                              ],
                            ),
                          ),
                        ),
                ],
              ),
            ),
          ),
          if (state.hasFailedSync)
            Card(
              child: ListTile(
                leading: const Icon(Icons.error_outline),
                title: const Text('Failed sync'),
                subtitle: Text(
                  '${state.lastSyncError}'
                  '${state.lastSyncErrorAt != null ? ' · ${state.lastSyncErrorAt}' : ''} '
                  'Your drafts and queued orders are safe on this phone.',
                ),
                trailing: TextButton(
                  onPressed: _syncing ? null : _syncNow,
                  child: const Text('Retry'),
                ),
              ),
            ),
          if (state.lastPriceConflicts.isNotEmpty)
            Card(
              child: Padding(
                padding: const EdgeInsets.all(16),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Icon(
                          Icons.price_change_outlined,
                          size: 20,
                          color: Theme.of(context).colorScheme.primary,
                        ),
                        const SizedBox(width: 8),
                        const Expanded(
                          child: Text(
                            'Price conflicts — review before sending',
                            style: TextStyle(fontWeight: FontWeight.w700),
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 8),
                    ...state.lastPriceConflicts.map(
                      (c) => Text(
                        '${c.productName}: your draft '
                        '${formatMoney(c.packPriceSent)}/pack · server now '
                        '${formatMoney(c.packPriceCurrent)}/pack. '
                        'No order was created.',
                        style: const TextStyle(fontSize: 13),
                      ),
                    ),
                    const SizedBox(height: 8),
                    OutlinedButton(
                      onPressed: () => context.push('/orders?tab=drafts'),
                      child: const Text('Review drafts'),
                    ),
                  ],
                ),
              ),
            ),
          if (state.rejectedOrders.isNotEmpty)
            Card(
              child: Padding(
                padding: const EdgeInsets.all(16),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Icon(
                          Icons.cancel_outlined,
                          size: 20,
                          color: Theme.of(context).colorScheme.error,
                        ),
                        const SizedBox(width: 8),
                        const Expanded(
                          child: Text(
                            'Orders rejected by the desk',
                            style: TextStyle(fontWeight: FontWeight.w700),
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 8),
                    ...state.rejectedOrders.map(
                      (o) => Padding(
                        padding: const EdgeInsets.only(bottom: 6),
                        child: Text(
                          '${o.reference} · ${state.shopNameFor(o)}'
                          '${o.rejectedReason != null ? ' — ${o.rejectedReason}' : ''}',
                          style: const TextStyle(fontSize: 13),
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ),
          if (state.demoMode)
            Card(
              child: ListTile(
                leading: const Icon(Icons.link_off_outlined),
                title: const Text('Not paired yet'),
                subtitle: const Text(
                  'Scan the shop\'s QR to connect this phone to the '
                  'business.',
                ),
                trailing: const Icon(Icons.chevron_right),
                onTap: () => context.push('/pair/qr'),
              ),
            ),
          const SizedBox(height: 8),
          Card(
            child: ListTile(
              leading: const Icon(Icons.cloud_off_outlined),
              title: const Text('How offline works'),
              trailing: const Icon(Icons.chevron_right),
              onTap: () => context.push('/sync/offline'),
            ),
          ),
          const SizedBox(height: 8),
          const Text(
            'Available offline: last-synced shops, products, prices and '
            'stock; drafts; queued orders. Live stock and new orders from '
            'the desk need a connection.',
          ),
          if (_message != null) ...[
            const SizedBox(height: 8),
            Text(_message!),
          ],
          const SizedBox(height: 16),
          FilledButton.icon(
            onPressed: _syncing ? null : _syncNow,
            icon: const Icon(Icons.sync),
            label: Text(_syncing ? 'Syncing…' : 'Sync now'),
          ),
        ],
      ),
    );
  }
}

/// G6 — Help / first-use tips (lite).
class HelpScreen extends StatelessWidget {
  const HelpScreen({super.key});

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Help')),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          const _HelpRow(
            icon: Icons.qr_code_scanner,
            title: 'How to pair',
            body: 'Scan the pairing QR inside Karobar-App on the shop '
                'computer, or enter the 6-digit pairing code.',
          ),
          const _HelpRow(
            icon: Icons.inventory_2_outlined,
            title: 'How pack quantities work',
            body: 'Order in packs or units. The pack definition is on '
                'every product — e.g. "1 pack = 10 units". Use the Packs / '
                'Units switcher — the price and available quantity change '
                'to match, and the unit is always shown beside the number.',
          ),
          const _HelpRow(
            icon: Icons.cloud_upload_outlined,
            title: 'Draft vs queued vs submitted',
            body: '"Draft — not submitted" lives only on this phone. '
                '"Saved on this phone — waiting to sync" means the server '
                'has not received the order yet. "Order Request submitted — '
                'received by Karobar-App" means the server acknowledged it.',
          ),
          const _HelpRow(
            icon: Icons.cloud_off_outlined,
            title: 'What to do offline',
            body: 'Browse last-synced products and shops, create and edit '
                'drafts, and queue orders. Nothing is worded "Order '
                'submitted" until the server acknowledges it.',
          ),
          Card(
            child: ListTile(
              leading: const Icon(Icons.error_outline),
              title: const Text('Error messages'),
              subtitle: const Text(
                'What each error means and what to do about it.',
              ),
              trailing: const Icon(Icons.chevron_right),
              onTap: () => context.push('/errors'),
            ),
          ),
        ],
      ),
    );
  }
}

class _HelpRow extends StatelessWidget {
  const _HelpRow({
    required this.icon,
    required this.title,
    required this.body,
  });

  final IconData icon;
  final String title;
  final String body;

  @override
  Widget build(BuildContext context) {
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Icon(
              icon,
              color: Theme.of(context).colorScheme.primary,
            ),
            const SizedBox(width: 12),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    title,
                    style: Theme.of(context).textTheme.titleMedium,
                  ),
                  const SizedBox(height: 4),
                  Text(body),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}
