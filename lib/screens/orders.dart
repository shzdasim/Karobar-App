import 'package:material_ui/material_ui.dart';
import 'package:go_router/go_router.dart';
import '../models.dart';
import '../services/booker_http.dart';
import '../state/app_state.dart';
import '../widgets/common.dart';

/// E1 — Orders list. Live only: drafts (local [OrderDraft]s) and
/// submitted orders ([ServerOrder]s from
/// `GET /api/booker/order-requests`). Tabs map ONLY to real
/// server/local states: Drafts / Waiting to sync / Submitted /
/// Processing / Completed / Rejected-cancelled / All.
class OrdersScreen extends StatefulWidget {
  const OrdersScreen({super.key, this.initialTab = 'all'});

  final String initialTab;

  @override
  State<OrdersScreen> createState() => _OrdersScreenState();
}

class _OrdersScreenState extends State<OrdersScreen>
    with SingleTickerProviderStateMixin {
  late final TabController _tabs;
  String _query = '';
  bool _loading = false;
  String? _error;

  static const _tabKeys = [
    'drafts',
    'waiting',
    'submitted',
    'processing',
    'completed',
    'rejected',
    'all',
  ];

  @override
  void initState() {
    super.initState();
    final start = _tabKeys.contains(widget.initialTab)
        ? _tabKeys.indexOf(widget.initialTab)
        : 6;
    _tabs = TabController(length: _tabKeys.length, vsync: this, initialIndex: start);
    WidgetsBinding.instance.addPostFrameCallback((_) => _refresh());
  }

  @override
  void dispose() {
    _tabs.dispose();
    super.dispose();
  }

  Future<void> _refresh() async {
    final state = AppStateScope.of(context);
    if (!state.paired) return;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      await state.refreshOrders();
    } on BookerHttpFailure catch (e) {
      if (e.code == 'session_expired') {
        await state.handleSessionExpired();
      }
      if (mounted) setState(() => _error = e.message);
    } catch (_) {
      if (mounted) {
        setState(() => _error = 'Orders could not be refreshed.');
      }
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final state = AppStateScope.of(context);
    return Scaffold(
      appBar: AppBar(
        title: const Text('Orders'),
        bottom: TabBar(
          controller: _tabs,
          isScrollable: true,
          // Icon beside the label, not above it: the standard
          // icon-above-text Tab is ~72px tall and pushed the order
          // list below the fold on a 600px-tall phone (2026-12-05
          // audit regression — the order card's centre fell under
          // the bottom nav and taps missed). Row tabs are ~28px,
          // the same height as text-only tabs, with the icon kept.
          tabs: const [
            Tab(child: _TabLabel(icon: Icons.edit_outlined, text: 'Drafts')),
            Tab(
              child: _TabLabel(
                icon: Icons.cloud_upload_outlined,
                text: 'Waiting to sync',
              ),
            ),
            Tab(child: _TabLabel(icon: Icons.send_outlined, text: 'Submitted')),
            Tab(
              child: _TabLabel(icon: Icons.hourglass_empty, text: 'Processing'),
            ),
            Tab(
              child: _TabLabel(
                icon: Icons.check_circle_outline,
                text: 'Completed',
              ),
            ),
            Tab(
              child: _TabLabel(
                icon: Icons.cancel_outlined,
                text: 'Rejected/Cancelled',
              ),
            ),
            Tab(child: _TabLabel(icon: Icons.list_outlined, text: 'All')),
          ],
        ),
      ),
      body: Column(
        children: [
          Padding(
            padding: const EdgeInsets.all(16),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                FilledButton.icon(
                  onPressed: () => context.go('/shops'),
                  icon: const Icon(Icons.add),
                  label: const Text('New Order'),
                ),
                const SizedBox(height: 12),
                TextField(
                  decoration: const InputDecoration(
                    hintText: 'Search by reference or shop…',
                    prefixIcon: Icon(Icons.search),
                  ),
                  onChanged: (v) => setState(() => _query = v),
                ),
                if (_loading)
                  const Padding(
                    padding: EdgeInsets.only(top: 8),
                    child: LinearProgressIndicator(),
                  ),
                if (_error != null)
                  Padding(
                    padding: const EdgeInsets.only(top: 8),
                    child: Row(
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
                            _error!,
                            style: TextStyle(
                              color: Theme.of(context).colorScheme.error,
                            ),
                          ),
                        ),
                      ],
                    ),
                  ),
              ],
            ),
          ),
          Expanded(
            child: TabBarView(
              controller: _tabs,
              children: [
                for (final tab in _tabKeys) _tabList(context, state, tab),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _tabList(BuildContext context, AppState state, String tab) {
    final q = _query.toLowerCase();
    final drafts = state.drafts.where(
      (d) =>
          q.isEmpty ||
          d.shopName.toLowerCase().contains(q),
    ).toList();
    final waiting =
        drafts.where((d) => d.waitingToSync).toList();
    final orders = state.orders.where(
      (o) =>
          q.isEmpty ||
          o.reference.toLowerCase().contains(q) ||
          state.shopNameFor(o).toLowerCase().contains(q),
    ).toList();
    if (tab == 'drafts') {
      if (drafts.isEmpty) return _empty('No drafts yet.', context);
      return RefreshIndicator(
        onRefresh: _refresh,
        child: ListView.builder(
          padding: const EdgeInsets.symmetric(horizontal: 16),
          itemCount: drafts.length,
          itemBuilder: (context, i) => _DraftCard(draft: drafts[i]),
        ),
      );
    }
    if (tab == 'waiting') {
      if (waiting.isEmpty) return _empty('Nothing waiting to sync.', context);
      return RefreshIndicator(
        onRefresh: _refresh,
        child: ListView.builder(
          padding: const EdgeInsets.symmetric(horizontal: 16),
          itemCount: waiting.length,
          itemBuilder: (context, i) => _DraftCard(draft: waiting[i]),
        ),
      );
    }
    final List<ServerOrder> list;
    if (tab == 'all') {
      list = orders;
    } else {
      list = orders.where((o) => o.filterBucket == tab).toList();
    }
    if (list.isEmpty) {
      return _empty('No orders in this tab yet.', context);
    }
    return RefreshIndicator(
      onRefresh: _refresh,
      child: ListView.builder(
        padding: const EdgeInsets.symmetric(horizontal: 16),
        itemCount: list.length,
        itemBuilder: (context, i) =>
            _OrderCard(order: list[i], shopName: state.shopNameFor(list[i])),
      ),
    );
  }

  Widget _empty(String text, BuildContext context) {
    return Center(
      child: Column(
        mainAxisAlignment: MainAxisAlignment.center,
        children: [
          Icon(
            Icons.inbox_outlined,
            size: 48,
            color: Theme.of(context).colorScheme.onSurfaceVariant,
          ),
          const SizedBox(height: 12),
          Text(text),
          const SizedBox(height: 12),
          FilledButton.icon(
            onPressed: () => context.go('/shops'),
            icon: const Icon(Icons.add),
            label: const Text('New Order'),
          ),
        ],
      ),
    );
  }
}

/// Tab label with the icon beside the text (see the TabBar comment
/// above): keeps the tab strip at text-only height. The TabBar
/// supplies the label style/colour and icon theme, so this only
/// lays the two out.
class _TabLabel extends StatelessWidget {
  const _TabLabel({required this.icon, required this.text});

  final IconData icon;
  final String text;

  @override
  Widget build(BuildContext context) {
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        Icon(icon, size: 18),
        const SizedBox(width: 6),
        Text(text),
      ],
    );
  }
}

class _DraftCard extends StatelessWidget {
  const _DraftCard({required this.draft});

  final OrderDraft draft;

  @override
  Widget build(BuildContext context) {
    final state = AppStateScope.of(context);
    return Card(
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
                      draft.shopName,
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
              const SizedBox(height: 4),
              Text(
                '${draft.lines.length} lines · '
                '${draft.totalPacks} packs · '
                '${draft.totalUnits} units · '
                'Estimated ${formatMoney(draft.total)}',
              ),
              const SizedBox(height: 12),
              Row(
                children: [
                  OutlinedButton.icon(
                    onPressed: () {
                      state.loadDraft(draft);
                      context.push('/cart');
                    },
                    icon: const Icon(Icons.edit_outlined),
                    label: const Text('Continue draft'),
                  ),
                  const SizedBox(width: 8),
                  TextButton.icon(
                    onPressed: () async {
                      final yes = await showDialog<bool>(
                        context: context,
                        builder: (context) => AlertDialog(
                          title: const Text('Delete this draft?'),
                          content: const Text(
                            'The draft will be removed from this phone.',
                          ),
                          actions: [
                            TextButton(
                              onPressed: () =>
                                  Navigator.of(context).pop(false),
                              child: const Text('Keep draft'),
                            ),
                            FilledButton(
                              onPressed: () =>
                                  Navigator.of(context).pop(true),
                              child: const Text('Delete'),
                            ),
                          ],
                        ),
                      );
                      if (yes == true && context.mounted) {
                        await state.deleteDraft(draft.id);
                      }
                    },
                    icon: const Icon(Icons.delete_outline),
                    label: const Text('Delete'),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _OrderCard extends StatelessWidget {
  const _OrderCard({required this.order, required this.shopName});

  final ServerOrder order;
  final String shopName;

  @override
  Widget build(BuildContext context) {
    final state = AppStateScope.of(context);
    return Card(
      child: InkWell(
        borderRadius: BorderRadius.circular(16),
        onTap: () => context.push('/orders/${order.reference}'),
        child: Padding(
          padding: const EdgeInsets.all(16),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  Expanded(
                    child: Text(
                      '${order.reference} · $shopName',
                      style: Theme.of(context).textTheme.titleMedium,
                    ),
                  ),
                  StatusPill(
                    label: order.statusLabel,
                    icon: order.isCancelled || order.isRejected
                        ? Icons.cancel_outlined
                        : Icons.check_circle_outline,
                    kind: order.isCancelled || order.isRejected
                        ? PillKind.danger
                        : PillKind.success,
                  ),
                ],
              ),
              const SizedBox(height: 4),
              Text(
                '${order.createdAt ?? ''} · ${order.lines.length} lines · '
                '${order.totalPacks} packs · '
                '${order.totalUnits} units · '
                'Estimated ${formatMoney(order.estimatedTotal)}',
              ),
              if (order.overStock) ...[
                const SizedBox(height: 8),
                const OverStockWarning(compact: true),
              ],
              const SizedBox(height: 12),
              OutlinedButton.icon(
                onPressed: () {
                  state.reorder(order);
                  context.push('/cart');
                  showAppSnack(context, 'Order copied into a new draft');
                },
                icon: const Icon(Icons.refresh),
                label: const Text('Order again'),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// E2 — Order details. Server data only: reference, shop, booker,
/// created/submitted timestamps, lines, server totals, notes, status
/// + stage timeline (server timestamps only; unsupported stages are
/// hidden). The booker can NEVER mark an order packed / invoiced /
/// delivered — no such actions exist in this UI.
class OrderDetailsScreen extends StatefulWidget {
  const OrderDetailsScreen({super.key, required this.ref});

  final String ref;

  @override
  State<OrderDetailsScreen> createState() => _OrderDetailsScreenState();
}

class _OrderDetailsScreenState extends State<OrderDetailsScreen> {
  bool _loading = false;
  String? _error;

  Future<void> _refresh(AppState state) async {
    final cached = state.ordersRepo.orderByRef(widget.ref);
    if (cached == null) {
      setState(() => _error = 'Order not found on this phone.');
      return;
    }
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      await state.refreshOrder(cached.id);
    } on BookerHttpFailure catch (e) {
      if (e.code == 'session_expired') {
        await state.handleSessionExpired();
        if (mounted) context.go('/pin');
        return;
      }
      if (mounted) setState(() => _error = e.message);
    } catch (_) {
      if (mounted) setState(() => _error = 'Order could not be refreshed.');
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final state = AppStateScope.of(context);
    final order = state.ordersRepo.orderByRef(widget.ref);
    if (order == null) {
      return Scaffold(
        appBar: AppBar(title: Text(widget.ref)),
        body: const Center(
          child: Padding(
            padding: EdgeInsets.all(24),
            child: Text(
              'Order not found on this phone. Pull the orders list to '
              'sync, then try again.',
              textAlign: TextAlign.center,
            ),
          ),
        ),
      );
    }
    final bookerName =
        state.business?.bookerName ?? state.syncMeta?.bookerName ?? 'Booker';
    return Scaffold(
      appBar: AppBar(title: Text(order.reference)),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          if (_loading) const LinearProgressIndicator(),
          if (_error != null)
            Padding(
              padding: const EdgeInsets.only(bottom: 8),
              child: Text(
                _error!,
                style: TextStyle(color: Theme.of(context).colorScheme.error),
              ),
            ),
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
                          state.shopNameFor(order),
                          style: Theme.of(context).textTheme.titleLarge,
                        ),
                      ),
                      StatusPill(
                        label: order.statusLabel,
                        icon: order.isCancelled || order.isRejected
                            ? Icons.cancel_outlined
                            : Icons.check_circle_outline,
                        kind: order.isCancelled || order.isRejected
                            ? PillKind.danger
                            : PillKind.success,
                      ),
                    ],
                  ),
                  const SizedBox(height: 4),
                  Text('Booker: $bookerName'),
                  Text('Created: ${order.createdAt ?? '—'}'),
                  if (order.receivedAt != null)
                    Text('Submitted: ${order.receivedAt}'),
                  if (order.rejectedReason != null)
                    Text('Rejected: ${order.rejectedReason}'),
                  if (order.saleInvoicePostedNumber != null)
                    Text(
                      'Invoice: ${order.saleInvoicePostedNumber} '
                      '(created by the order desk)',
                    ),
                ],
              ),
            ),
          ),
          const SizedBox(height: 12),
          if (order.isEditable)
            Row(
              children: [
                Expanded(
                  child: OutlinedButton.icon(
                    onPressed: () => _editOrder(context, state, order),
                    icon: const Icon(Icons.edit_outlined),
                    label: const Text('Edit order'),
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: OutlinedButton.icon(
                    onPressed: () => _confirmCancel(context, state, order),
                    icon: const Icon(Icons.cancel_outlined),
                    label: const Text('Cancel order'),
                  ),
                ),
              ],
            )
          else if (!order.isCancelled)
            const Card(
              child: Padding(
                padding: EdgeInsets.all(16),
                child: Text(
                  'This order can no longer be changed here — '
                  'contact the order desk.',
                ),
              ),
            ),
          const SizedBox(height: 12),
          Text(
            'Order lines',
            style: Theme.of(context).textTheme.titleLarge,
          ),
          const SizedBox(height: 8),
          ...order.lines.map(
            (line) => Card(
              child: ListTile(
                title: Text(line.productName),
                subtitle: Text(
                  '${line.packDefinition} · ${line.qty} '
                  '${line.unit.label}'
                  '${line.needsStockConfirmation ? ' · Needs stock confirmation' : ''}',
                ),
                trailing: Text(
                  formatMoney(line.lineTotal),
                  style: const TextStyle(fontWeight: FontWeight.w700),
                ),
              ),
            ),
          ),
          const SizedBox(height: 8),
          Row(
            mainAxisAlignment: MainAxisAlignment.spaceBetween,
            children: [
              const Text(
                'Estimated order total',
                style: TextStyle(fontWeight: FontWeight.w700),
              ),
              Text(
                formatMoney(order.estimatedTotal),
                style: const TextStyle(
                  fontSize: 18,
                  fontWeight: FontWeight.w700,
                ),
              ),
            ],
          ),
          if (order.deliveryNote != null &&
              order.deliveryNote!.isNotEmpty) ...[
            const SizedBox(height: 8),
            Text('Delivery note: ${order.deliveryNote}'),
          ],
          const SizedBox(height: 16),
          Text(
            'Status timeline',
            style: Theme.of(context).textTheme.titleLarge,
          ),
          const SizedBox(height: 8),
          if (order.timeline.isEmpty)
            const Text('No stages recorded yet.')
          else
            ...order.timeline.map(
              (step) => ListTile(
                leading: const Icon(Icons.check_circle),
                title: Text(serverStatusLabel(step.status)),
                subtitle: Text(step.at),
              ),
            ),
          const SizedBox(height: 16),
          OutlinedButton.icon(
            onPressed: () {
              state.reorder(order);
              context.push('/cart');
              showAppSnack(context, 'Order copied into a new draft');
            },
            icon: const Icon(Icons.refresh),
            label: const Text('Order again'),
          ),
          const SizedBox(height: 12),
          OutlinedButton.icon(
            onPressed: () => _refresh(state),
            icon: const Icon(Icons.refresh),
            label: const Text('Refresh status'),
          ),
        ],
      ),
    );
  }

  /// In-place edit: one quantity dialog per line, then a single
  /// PUT to `PUT /api/booker/order-requests/:id`. The server
  /// re-validates and re-prices; a 409 price conflict or a 422
  /// "Contact the order desk" is shown honestly.
  Future<void> _editOrder(
    BuildContext context,
    AppState state,
    ServerOrder order,
  ) async {
    // In-place edit: one quantity dialog per line, then a single PUT.
    final edited = order.lines.map((l) => l.toCartLine()).toList();
    var changed = false;
    for (final line in edited) {
      if (!context.mounted) return;
      final qty = await showDialog<int>(
        context: context,
        builder: (context) {
          final controller =
              TextEditingController(text: '${line.qty}');
          return AlertDialog(
            title: Text(line.product.name),
            content: TextField(
              controller: controller,
              keyboardType: TextInputType.number,
              decoration: InputDecoration(
                labelText: 'Quantity (${line.unit.singular})',
              ),
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.of(context).pop(null),
                child: const Text('Keep'),
              ),
              FilledButton(
                onPressed: () => Navigator.of(context).pop(
                  int.tryParse(controller.text.trim()),
                ),
                child: const Text('Set quantity'),
              ),
            ],
          );
        },
      );
      if (qty != null && qty >= 0) {
        if (qty != line.qty) changed = true;
        line.qty = qty;
      }
    }
    final lines = edited.where((l) => l.qty > 0).toList();
    if (lines.isEmpty) {
      if (context.mounted) {
        showAppSnack(context, 'An order needs at least one line.');
      }
      return;
    }
    if (!changed) return;
    try {
      await state.editOrder(order, lines: lines);
      if (context.mounted) {
        showAppSnack(context, '${order.reference} updated');
      }
    } on BookerHttpFailure catch (e) {
      if (context.mounted) showAppSnack(context, e.message);
    }
  }

  Future<void> _confirmCancel(
    BuildContext context,
    AppState state,
    ServerOrder order,
  ) async {
    final yes = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text('Cancel ${order.reference}?'),
        content: const Text(
          'The order desk will be told it was cancelled. '
          'This cannot be undone.',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(context).pop(false),
            child: const Text('Keep order'),
          ),
          FilledButton(
            onPressed: () => Navigator.of(context).pop(true),
            child: const Text('Yes, cancel it'),
          ),
        ],
      ),
    );
    if (yes == true && context.mounted) {
      try {
        await state.cancelOrder(order);
        if (context.mounted) {
          showAppSnack(context, '${order.reference} cancelled');
        }
      } on BookerHttpFailure catch (e) {
        if (context.mounted) showAppSnack(context, e.message);
      }
    }
  }
}
