import 'package:material_ui/material_ui.dart';
import 'package:go_router/go_router.dart';
import '../models.dart';
import '../services/booker_http.dart';
import '../state/app_state.dart';
import '../widgets/common.dart';

/// B1 — Home dashboard.
class HomeScreen extends StatelessWidget {
  const HomeScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final state = AppStateScope.of(context);
    final scheme = Theme.of(context).colorScheme;
    final latest = state.orders.isEmpty ? null : state.orders.first;
    final draft = state.drafts.isEmpty ? null : state.drafts.first;
    return Scaffold(
      appBar: AppBar(
        title: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const Text('Karobar-App'),
            Text(
              state.business?.name ?? 'Not connected',
              style: TextStyle(
                fontSize: 13,
                fontWeight: FontWeight.w400,
                color: scheme.onSurfaceVariant,
              ),
            ),
          ],
        ),
        actions: [
          IconButton(
            icon: const Badge(
              smallSize: 8,
              child: Icon(Icons.notifications_outlined),
            ),
            onPressed: () => context.push('/notifications'),
            tooltip: 'Notifications',
          ),
        ],
      ),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          Text(
            '${greetingForHour(DateTime.now().hour)}, ${state.business?.bookerName ?? 'Booker'}',
            style: Theme.of(context).textTheme.headlineMedium,
          ),
          const SizedBox(height: 2),
          Text(
            _todayLabel(),
            style: TextStyle(color: scheme.onSurfaceVariant),
          ),
          const SizedBox(height: 16),
          // Summary cards — each opens E1 on that tab.
          Row(
            children: [
              _summaryCard(
                context,
                '${state.draftCount}',
                'Drafts',
                'drafts',
                Icons.edit_outlined,
              ),
              const SizedBox(width: 8),
              _summaryCard(
                context,
                '${state.submittedCount}',
                'Submitted',
                'submitted',
                Icons.send_outlined,
              ),
              const SizedBox(width: 8),
              _summaryCard(
                context,
                '${state.waitingToSyncCount}',
                'Waiting to sync',
                'waiting',
                Icons.cloud_upload_outlined,
              ),
            ],
          ),
          const SizedBox(height: 16),
          // Quick actions — top, above the fold (v2.3).
          Row(
            children: [
              Expanded(
                child: FilledButton.icon(
                  onPressed: () => context.go('/shops'),
                  icon: const Icon(Icons.add),
                  label: const Text('New Order'),
                ),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: OutlinedButton.icon(
                  onPressed: () => context.push('/shops/add'),
                  icon: const Icon(Icons.store_outlined),
                  label: const Text('Add Shop'),
                ),
              ),
            ],
          ),
          const SizedBox(height: 16),
          // Continue where you left off — the newest saved draft, or
          // an honest empty state (never a sample draft).
          const SectionHeader(
            icon: Icons.history_outlined,
            title: 'Continue where you left off',
          ),
          const SizedBox(height: 8),
          if (draft == null)
            Card(
              child: Padding(
                padding: const EdgeInsets.all(16),
                child: Row(
                  children: [
                    Icon(
                      Icons.inbox_outlined,
                      color: scheme.onSurfaceVariant,
                    ),
                    const SizedBox(width: 12),
                    const Expanded(
                      child: Text(
                        'No saved drafts yet. Start a new order from a shop.',
                      ),
                    ),
                  ],
                ),
              ),
            )
          else
            Card(
              child: InkWell(
                borderRadius: BorderRadius.circular(16),
                onTap: () {
                  state.loadDraft(draft);
                  context.push('/cart');
                },
                child: Padding(
                  padding: const EdgeInsets.all(16),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          Expanded(
                            child: Text(
                              'Draft — ${draft.shopName}',
                              style: Theme.of(context).textTheme.titleMedium,
                            ),
                          ),
                          StatusPill(
                            label: draft.waitingToSync
                                ? 'Saved on this phone — waiting to sync'
                                : 'Draft — not submitted',
                            icon: Icons.edit_outlined,
                            kind: PillKind.neutral,
                          ),
                        ],
                      ),
                      const SizedBox(height: 6),
                      Text(
                        '${draft.lines.length} lines · Estimated ${formatMoney(draft.total)}',
                        style: TextStyle(color: scheme.onSurfaceVariant),
                      ),
                    ],
                  ),
                ),
              ),
            ),
          const SizedBox(height: 16),
          // Previous orders — the newest real server order, or an
          // honest empty state.
          SectionHeader(
            icon: Icons.receipt_long_outlined,
            title: 'Previous orders',
            trailing: TextButton.icon(
              onPressed: () => context.go('/orders'),
              icon: const Icon(Icons.arrow_forward, size: 18),
              label: const Text('View all orders'),
            ),
          ),
          if (latest == null)
            Card(
              child: Padding(
                padding: const EdgeInsets.all(16),
                child: Row(
                  children: [
                    Icon(
                      Icons.receipt_long_outlined,
                      color: scheme.onSurfaceVariant,
                    ),
                    const SizedBox(width: 12),
                    const Expanded(
                      child: Text('No orders submitted yet.'),
                    ),
                  ],
                ),
              ),
            )
          else
            Card(
              child: Padding(
                padding: const EdgeInsets.all(16),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Expanded(
                          child: Text(
                            '${latest.reference} · ${state.shopNameFor(latest)}',
                            style: Theme.of(context).textTheme.titleMedium,
                          ),
                        ),
                        StatusPill(
                          label: latest.statusLabel,
                          icon: Icons.check_circle_outline,
                          kind: PillKind.success,
                        ),
                      ],
                    ),
                    const SizedBox(height: 4),
                    Text(
                      '${latest.lines.length} lines · '
                      'Estimated ${formatMoney(latest.estimatedTotal)}',
                    ),
                    const SizedBox(height: 12),
                    OutlinedButton.icon(
                      onPressed: () {
                        state.reorder(latest);
                        context.push('/cart');
                        showAppSnack(
                          context,
                          'Order copied into a new draft',
                        );
                      },
                      icon: const Icon(Icons.refresh),
                      label: const Text('Order again'),
                    ),
                  ],
                ),
              ),
            ),
          const SizedBox(height: 16),
          _WorkSessionCard(state: state),
          const SizedBox(height: 16),
          const SectionHeader(
            icon: Icons.route_outlined,
            title: 'My route',
          ),
          const SizedBox(height: 8),
          ...state.shops.where((s) => s.approved).map(
                (shop) => Card(
                  child: ListTile(
                    leading: CircleAvatar(
                      backgroundColor: scheme.primaryContainer,
                      child: Text(
                        shop.name.isEmpty ? '?' : shop.name[0],
                        style: TextStyle(
                          color: scheme.primary,
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                    ),
                    title: Text(shop.name),
                    subtitle: Text('${shop.area} · ${shop.distanceLabel}'),
                    trailing: const Icon(Icons.chevron_right),
                    onTap: () => context.push('/shops/${shop.id}'),
                  ),
                ),
              ),
          const SizedBox(height: 16),
          Card(
            child: ListTile(
              leading: const Icon(Icons.cloud_done_outlined),
              title: Text(state.lastSyncLabel),
              subtitle: const Text(
                'Stock figures are as-synced',
              ),
              onTap: () => context.push('/sync'),
            ),
          ),
        ],
      ),
    );
  }

  Widget _summaryCard(
    BuildContext context,
    String count,
    String label,
    String tab,
    IconData icon,
  ) {
    return Expanded(
      child: Card(
        child: InkWell(
          borderRadius: BorderRadius.circular(16),
          onTap: () => context.go('/orders?tab=$tab'),
          child: Padding(
            padding: const EdgeInsets.symmetric(vertical: 12, horizontal: 8),
            child: Column(
              children: [
                // Icon inline with the count, not stacked above it:
                // a stacked icon made the cards ~30px taller and
                // pushed 'Previous orders' below the fold on a
                // 600px-tall phone (2026-12-05 audit regression —
                // flow_test's Home empty-state expects it visible).
                Row(
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    Icon(
                      icon,
                      size: 20,
                      color: Theme.of(context).colorScheme.primary,
                    ),
                    const SizedBox(width: 6),
                    Text(
                      count,
                      style: const TextStyle(
                        fontSize: 24,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 2),
                Text(
                  label,
                  textAlign: TextAlign.center,
                  style: const TextStyle(fontSize: 12),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// Phase 2 — Work Session & GPS Tracking card on the Home screen.
class _WorkSessionCard extends StatelessWidget {
  const _WorkSessionCard({required this.state});

  final AppState state;

  Future<void> _confirmStartWorking(BuildContext context) async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Start working session?'),
        content: const Text(
          'Karobar-App will record your GPS location during your active '
          'working session (including in the background with a persistent '
          'notification) so your manager can see your route and shop visits. '
          'Tracking stops as soon as you tap End Working.',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(false),
            child: const Text('Cancel'),
          ),
          FilledButton(
            onPressed: () => Navigator.of(ctx).pop(true),
            child: const Text('Start Working'),
          ),
        ],
      ),
    );
    if (confirmed != true || !context.mounted) return;
    try {
      await state.tracking.startWorking();
      // Refresh territories & visits in background when session starts.
      state.syncTerritories().catchError((_) => state.territories);
      state.syncVisits().catchError((_) => state.visits);
      if (context.mounted) {
        showAppSnack(context, 'Working session started');
      }
    } on BookerHttpFailure catch (e) {
      if (context.mounted) showAppSnack(context, e.message);
    } catch (_) {
      if (context.mounted) {
        showAppSnack(context, 'Could not start working session.');
      }
    }
  }

  Future<void> _endWorking(BuildContext context) async {
    try {
      await state.tracking.endWorking();
      if (context.mounted) {
        showAppSnack(context, 'Working session ended');
      }
    } on BookerHttpFailure catch (e) {
      if (context.mounted) showAppSnack(context, e.message);
    } catch (_) {
      if (context.mounted) {
        showAppSnack(
          context,
          'Could not end session online. Pending GPS points are saved.',
        );
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final tracking = state.tracking;
    final isWorking = tracking.isWorking;
    final bookerName =
        state.syncMeta?.bookerName ?? state.business?.bookerName ?? 'Booker';
    final territoryNames = state.territories.map((t) => t.name).join(', ');
    final acc = tracking.lastAccuracy;
    final accLabel = acc == null
        ? '—'
        : tracking.isPoorAccuracy
            ? '${acc.round()} m (Poor)'
            : '${acc.round()} m';
    final uploadLabel = tracking.lastUploadAt == null
        ? 'None yet'
        : lastSyncedLabel(tracking.lastUploadAt);

    return Card(
      color: isWorking ? scheme.primaryContainer : null,
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Icon(
                  isWorking ? Icons.gps_fixed : Icons.gps_not_fixed,
                  color: isWorking
                      ? scheme.onPrimaryContainer
                      : scheme.onSurfaceVariant,
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    isWorking
                        ? 'Working Session Active (#${tracking.session?.id})'
                        : 'Work Session Not Started',
                    style: Theme.of(context).textTheme.titleMedium?.copyWith(
                          color: isWorking ? scheme.onPrimaryContainer : null,
                        ),
                  ),
                ),
                Chip(
                  label: Text(state.isOffline ? 'Offline' : 'Online'),
                  visualDensity: VisualDensity.compact,
                ),
              ],
            ),
            const SizedBox(height: 8),
            Text('Booker: $bookerName'),
            Text(
              'Territory: ${territoryNames.isEmpty ? 'Tap My Areas to sync' : territoryNames}',
            ),
            Text('GPS: ${tracking.gpsStatus} · Accuracy: $accLabel'),
            Text('Last upload: $uploadLabel · Pending GPS: ${tracking.pendingCount}'),
            Text(
              'Today: ${state.todayVisitedCount} shops visited · '
              '${state.todayOrdersCount} orders booked',
            ),
            if (tracking.lastSyncError != null) ...[
              const SizedBox(height: 4),
              Text(
                tracking.lastSyncError!,
                style: TextStyle(fontSize: 12, color: scheme.error),
              ),
            ],
            const SizedBox(height: 12),
            Row(
              children: [
                Expanded(
                  child: isWorking
                      ? FilledButton.icon(
                          style: FilledButton.styleFrom(
                            backgroundColor: scheme.error,
                            foregroundColor: scheme.onError,
                          ),
                          onPressed: tracking.isStopping
                              ? null
                              : () => _endWorking(context),
                          icon: const Icon(Icons.stop_circle_outlined),
                          label: Text(
                            tracking.isStopping
                                ? 'Ending…'
                                : 'END WORKING',
                          ),
                        )
                      : FilledButton.icon(
                          onPressed: tracking.isStarting
                              ? null
                              : () => _confirmStartWorking(context),
                          icon: const Icon(Icons.play_circle_outline),
                          label: Text(
                            tracking.isStarting
                                ? 'Starting…'
                                : 'START WORKING',
                          ),
                        ),
                ),
              ],
            ),
            const SizedBox(height: 8),
            Wrap(
              spacing: 8,
              children: [
                TextButton.icon(
                  onPressed: () => context.push('/areas'),
                  icon: const Icon(Icons.layers_outlined, size: 18),
                  label: const Text('My Areas'),
                ),
                TextButton.icon(
                  onPressed: () => context.push('/activity'),
                  icon: const Icon(Icons.directions_outlined, size: 18),
                  label: const Text('Route & Activity'),
                ),
                if (tracking.pendingCount > 0)
                  TextButton.icon(
                    onPressed: () => tracking.flushQueue(),
                    icon: const Icon(Icons.sync, size: 18),
                    label: const Text('Sync GPS'),
                  ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

/// B3 — Notifications / activity: real order activity from the
/// synced orders + saved drafts. Empty when there is nothing yet —
/// never sample rows.
class NotificationsScreen extends StatelessWidget {
  const NotificationsScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final state = AppStateScope.of(context);
    final rows = <_ActivityRow>[];
    for (final order in state.orders.take(10)) {
      rows.add(
        _ActivityRow(
          icon: order.isCancelled || order.isRejected
              ? Icons.cancel_outlined
              : Icons.check_circle_outline,
          title:
              'Order ${order.reference} ${order.statusLabel} — ${state.shopNameFor(order)}',
          subtitle: 'Server · ${order.updatedAt ?? order.createdAt ?? ''}',
        ),
      );
    }
    for (final draft in state.drafts) {
      rows.add(
        _ActivityRow(
          icon: Icons.edit_outlined,
          title:
              'Reminder (on this phone only): you have an unfinished draft for ${draft.shopName}',
          subtitle: 'Local',
        ),
      );
    }
    return Scaffold(
      appBar: AppBar(title: const Text('Notifications')),
      body: rows.isEmpty
          ? const Center(
              child: Padding(
                padding: EdgeInsets.all(24),
                child: Text(
                  'No activity yet. Submitted orders and drafts will appear here.',
                  textAlign: TextAlign.center,
                ),
              ),
            )
          : ListView(
              padding: const EdgeInsets.all(16),
              children: rows,
            ),
    );
  }
}

class _ActivityRow extends StatelessWidget {
  const _ActivityRow({
    required this.icon,
    required this.title,
    required this.subtitle,
  });

  final IconData icon;
  final String title;
  final String subtitle;

  @override
  Widget build(BuildContext context) {
    return Card(
      child: ListTile(
        leading: Icon(icon),
        title: Text(title),
        subtitle: Text(subtitle),
      ),
    );
  }
}


/// Time-of-day greeting (2026-12-05 audit: the greeting was
/// hardcoded "Good morning" at every hour of the day).
String greetingForHour(int hour) {
  if (hour < 12) return 'Good morning';
  if (hour < 17) return 'Good afternoon';
  return 'Good evening';
}

/// Today's date label (e.g. "Sat 5 Dec 2026") — never a hardcoded date.
String _todayLabel() {
  const weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const months = [
    'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
    'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
  ];
  final now = DateTime.now();
  return '${weekdays[now.weekday - 1]} ${now.day} ${months[now.month - 1]} ${now.year}';
}
