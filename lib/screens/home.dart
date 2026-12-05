import 'package:material_ui/material_ui.dart';
import 'package:go_router/go_router.dart';
import '../models.dart';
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
