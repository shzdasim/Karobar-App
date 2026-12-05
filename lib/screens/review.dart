import 'package:material_ui/material_ui.dart';
import 'package:go_router/go_router.dart';
import '../models.dart';
import '../services/booker_http.dart';
import '../state/app_state.dart';
import '../widgets/common.dart';

/// D8 — Order review. Live draft only: shop identity + contact,
/// complete lines (quantities + units, price per unit, line totals),
/// estimated total, notes, stock warnings with actual last-synced
/// figures, and price/stock freshness. No invoice is created here.
class ReviewScreen extends StatelessWidget {
  const ReviewScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final state = AppStateScope.of(context);
    final shop = state.currentShop;
    final warnings =
        state.cartLines.where((l) => l.needsStockConfirmation).toList();
    return Scaffold(
      appBar: AppBar(title: const Text('Review Order Request')),
      body: Column(
        children: [
          Expanded(
            child: ListView(
              padding: const EdgeInsets.all(16),
              children: [
                if (shop != null)
                  Card(
                    child: ListTile(
                      leading: const Icon(Icons.store_outlined),
                      title: Text(shop.name),
                      subtitle: Text(
                        [
                          if (shop.phone.isNotEmpty) shop.phone,
                          if (shop.area.isNotEmpty) shop.area,
                        ].join(' · '),
                      ),
                      trailing: TextButton.icon(
                        onPressed: () =>
                            context.push('/shops/${shop.id}'),
                        icon: const Icon(Icons.store_outlined, size: 18),
                        label: const Text('View shop'),
                      ),
                    ),
                  ),
                const SizedBox(height: 8),
                ...state.cartLines.map(
                  (line) => Card(
                    child: ListTile(
                      title: Text(line.product.name),
                      subtitle: Text(
                        '${line.product.packDefinition} · '
                        '${formatMoney(line.unitPrice)}/${line.unit.singular} · '
                        '${line.qty} ${line.unit.label}'
                        '${line.needsStockConfirmation ? ' · Needs stock confirmation' : ''}',
                      ),
                      trailing: Text(
                        formatMoney(line.lineTotal),
                        style: const TextStyle(fontWeight: FontWeight.w700),
                      ),
                    ),
                  ),
                ),
                Align(
                  alignment: Alignment.centerRight,
                  child: TextButton.icon(
                    onPressed: () => context.pop(),
                    icon: const Icon(Icons.edit_outlined, size: 18),
                    label: const Text('Edit order'),
                  ),
                ),
                if (warnings.isNotEmpty) ...[
                  Row(
                    children: [
                      Icon(
                        Icons.warning_amber_rounded,
                        size: 20,
                        color: Theme.of(context).colorScheme.error,
                      ),
                      const SizedBox(width: 8),
                      const Text(
                        'Stock warnings',
                        style: TextStyle(fontWeight: FontWeight.w600),
                      ),
                    ],
                  ),
                  const SizedBox(height: 8),
                  ...warnings.map(
                    (line) => Padding(
                      padding: const EdgeInsets.only(bottom: 8),
                      child: OverStockWarning(
                        compact: false,
                        detail:
                            'Needs stock confirmation — ${line.product.name}: '
                            'requested ${line.qty} ${line.unit.label}, last '
                            'synced available ${line.available} '
                            '${line.unit.label}. The quantity is kept as '
                            'requested. The order desk confirms availability.',
                      ),
                    ),
                  ),
                ],
                Card(
                  child: Padding(
                    padding: const EdgeInsets.all(16),
                    child: Column(
                      children: [
                        Row(
                          mainAxisAlignment: MainAxisAlignment.spaceBetween,
                          children: [
                            Text(
                              '${state.cartLineCount} products · '
                              '${state.cartPackCount} packs · '
                              '${state.cartUnitCount} units',
                            ),
                            Text(formatMoney(state.cartTotal)),
                          ],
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
                              formatMoney(state.cartTotal),
                              style: Theme.of(context)
                                  .textTheme
                                  .displaySmall,
                            ),
                          ],
                        ),
                      ],
                    ),
                  ),
                ),
                const SizedBox(height: 12),
                Text(
                  'Prices and stock as of last sync: '
                  '${state.lastSyncLabel}.',
                ),
                if (state.orderNote.isNotEmpty) ...[
                  const SizedBox(height: 8),
                  Text('Delivery note: ${state.orderNote}'),
                ],
                const SizedBox(height: 12),
                TextField(
                  decoration: const InputDecoration(
                    labelText: 'Delivery note (for the order desk)',
                    prefixIcon: Icon(Icons.edit_note_outlined),
                  ),
                  maxLines: 2,
                  onChanged: (v) => state.setOrderNote(v),
                ),
                const SizedBox(height: 16),
                Container(
                  padding: const EdgeInsets.all(12),
                  decoration: BoxDecoration(
                    color: Theme.of(context)
                        .colorScheme
                        .surfaceContainerHigh,
                    borderRadius: BorderRadius.circular(12),
                  ),
                  child: const Text(
                    'This request will be sent to Karobar-App for '
                    'processing. Stock and final pricing will be confirmed '
                    'by the order desk. This does not reserve stock and '
                    'does not create an invoice.',
                  ),
                ),
              ],
            ),
          ),
          Padding(
            // Gesture-bar safe (2026-12-05 audit).
            padding: bottomActionPadding(context),
            child: FilledButton.icon(
              onPressed: state.cartLineCount == 0
                  ? null
                  : () => context.push('/review/confirm'),
              icon: const Icon(Icons.send_outlined),
              label: const Text('Submit Order Request'),
            ),
          ),
        ],
      ),
    );
  }
}

/// D9 — Submit confirmation. The real submit runs here
/// ([AppState.submitCurrentOrder]); the button is disabled while a
/// submit is in progress, and the idempotency key is the draft's
/// persisted key — a double tap can never create a second order.
class ConfirmSubmitScreen extends StatefulWidget {
  const ConfirmSubmitScreen({super.key});

  @override
  State<ConfirmSubmitScreen> createState() => _ConfirmSubmitScreenState();
}

class _ConfirmSubmitScreenState extends State<ConfirmSubmitScreen> {
  bool _submitting = false;

  Future<void> _confirm() async {
    if (_submitting) return;
    setState(() => _submitting = true);
    final state = AppStateScope.of(context);
    SubmitOutcome outcome;
    try {
      outcome = await state.submitCurrentOrder();
    } on BookerHttpFailure catch (e) {
      if (e.code == 'session_expired') {
        await state.handleSessionExpired();
        if (!mounted) return;
        context.go('/pin');
        return;
      }
      if (!mounted) return;
      setState(() => _submitting = false);
      showAppSnack(context, e.message);
      return;
    }
    if (!mounted) return;
    setState(() => _submitting = false);
    switch (outcome.kind) {
      case SubmitOutcomeKind.submitted:
      case SubmitOutcomeKind.alreadySubmitted:
        context.go(
          '/result?ref=${outcome.order!.reference}&outcome=submitted',
        );
      case SubmitOutcomeKind.priceConflict:
        await _showPriceConflict(outcome.conflicts ?? const []);
      case SubmitOutcomeKind.failed:
        context.go(
          '/result?outcome=failed&message=${Uri.encodeComponent(outcome.message ?? 'Submission failed.')}',
        );
      case SubmitOutcomeKind.unknown:
        context.go('/result?outcome=unknown');
    }
  }

  /// Price-conflict dialog: old displayed price + latest server
  /// price per product; the booker decides — never silently
  /// submitted at the changed price.
  Future<void> _showPriceConflict(List<PriceConflict> conflicts) async {
    final state = AppStateScope.of(context);
    final accept = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('Prices changed since you synced'),
        content: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const Text(
                'The shop computer has new prices for these products. '
                'No order was created. Review the new prices, then '
                'decide.',
              ),
              const SizedBox(height: 12),
              ...conflicts.map(
                (c) => Padding(
                  padding: const EdgeInsets.only(bottom: 8),
                  child: Text(
                    '${c.productName}\n'
                    'Your draft: ${formatMoney(c.packPriceSent)}/pack\n'
                    'Server now: ${formatMoney(c.packPriceCurrent)}/pack'
                    '${c.priceSource.isNotEmpty ? ' (${c.priceSource})' : ''}',
                  ),
                ),
              ),
            ],
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(context).pop(false),
            child: const Text('Keep my prices — go back'),
          ),
          FilledButton(
            onPressed: () => Navigator.of(context).pop(true),
            child: const Text('Use new prices & submit'),
          ),
        ],
      ),
    );
    if (accept != true || !mounted) return;
    setState(() => _submitting = true);
    final outcome = await state.confirmPricesAndResubmit(conflicts);
    if (!mounted) return;
    setState(() => _submitting = false);
    switch (outcome.kind) {
      case SubmitOutcomeKind.submitted:
      case SubmitOutcomeKind.alreadySubmitted:
        context.go(
          '/result?ref=${outcome.order!.reference}&outcome=submitted',
        );
      case SubmitOutcomeKind.priceConflict:
        await _showPriceConflict(outcome.conflicts ?? const []);
      case SubmitOutcomeKind.failed:
        context.go(
          '/result?outcome=failed&message=${Uri.encodeComponent(outcome.message ?? 'Submission failed.')}',
        );
      case SubmitOutcomeKind.unknown:
        context.go('/result?outcome=unknown');
    }
  }

  @override
  Widget build(BuildContext context) {
    final state = AppStateScope.of(context);
    return Scaffold(
      appBar: AppBar(title: const Text('Submit this order request?')),
      body: Padding(
        // Gesture-bar safe (2026-12-05 audit).
        padding: EdgeInsets.fromLTRB(
          16,
          16,
          16,
          16 + MediaQuery.of(context).viewPadding.bottom,
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Card(
              child: Padding(
                padding: const EdgeInsets.all(16),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      state.currentShop?.name ?? '—',
                      style: Theme.of(context).textTheme.titleLarge,
                    ),
                    const SizedBox(height: 8),
                    Text('Total items: ${state.cartLines.fold<int>(0, (s, l) => s + l.qty)}'),
                    Text(
                      'Estimated order total: ${formatMoney(state.cartTotal)}',
                      style: const TextStyle(fontWeight: FontWeight.w700),
                    ),
                    Text(
                      '${state.cartLineCount} lines',
                    ),
                  ],
                ),
              ),
            ),
            const Spacer(),
            FilledButton(
              onPressed: _submitting ? null : _confirm,
              child: Text(_submitting ? 'Submitting…' : 'Confirm & Submit'),
            ),
            const SizedBox(height: 12),
            OutlinedButton.icon(
              onPressed: _submitting ? null : () => context.pop(),
              icon: const Icon(Icons.arrow_back),
              label: const Text('Go back and edit'),
            ),
          ],
        ),
      ),
    );
  }
}

/// D10 — Submission result. The four real outcomes (prompt §6.11):
/// server-acknowledged (reference + status + timestamp + View order),
/// saved-locally-waiting-to-sync (never a success checkmark), failed
/// (draft preserved + error + safe retry), outcome-unknown (check
/// status first — no unsafe duplicate submit).
class ResultScreen extends StatefulWidget {
  const ResultScreen({
    super.key,
    required this.ref,
    required this.outcome,
    this.message,
  });

  final String ref;
  final String outcome;
  final String? message;

  @override
  State<ResultScreen> createState() => _ResultScreenState();
}

class _ResultScreenState extends State<ResultScreen> {
  bool _checking = false;
  String? _checkResult;

  Future<void> _checkStatus() async {
    final state = AppStateScope.of(context);
    setState(() {
      _checking = true;
      _checkResult = null;
    });
    ServerOrder? found;
    try {
      found = await state.checkSubmissionStatus();
    } on BookerHttpFailure catch (e) {
      if (e.code == 'session_expired') {
        await state.handleSessionExpired();
        if (mounted) context.go('/pin');
        return;
      }
      if (mounted) {
        setState(() {
          _checking = false;
          _checkResult = 'Could not check status: ${e.message}';
        });
      }
      return;
    }
    if (!mounted) return;
    if (found != null) {
      context.go('/result?ref=${found.reference}&outcome=submitted');
      return;
    }
    setState(() {
      _checking = false;
      _checkResult =
          'Karobar-App has no order for this submission — it is safe to '
          'submit again.';
    });
  }

  @override
  Widget build(BuildContext context) {
    final state = AppStateScope.of(context);
    final order = widget.ref.isEmpty
        ? null
        : state.ordersRepo.orderByRef(widget.ref);
    final outcome = widget.outcome;
    final (icon, title, body) = switch (outcome) {
      'queued' => (
          Icons.cloud_upload_outlined,
          'Saved on this phone — waiting to sync',
          'The server has not received this order yet. It will send '
              'when you are back online. This is not a submitted order.',
        ),
      'failed' => (
          Icons.error_outline,
          'Submission failed — safe to retry',
          widget.message ??
              'The server did not receive this order. Your draft is '
                  'preserved — nothing is lost.',
        ),
      'unknown' => (
          Icons.help_outline,
          'We couldn\'t confirm whether Karobar-App received this order. '
              'Check order status before submitting again.',
          'Do not submit it again — you could create a duplicate. '
              'Check the order status first.',
        ),
      _ => (
          Icons.check_circle_outline,
          'Order Request submitted — received by Karobar-App',
          'The order desk will confirm stock and pricing. This is an '
              'order request, not an invoice.',
        ),
    };
    return Scaffold(
      appBar: AppBar(title: const Text('Order result')),
      body: Padding(
        // Gesture-bar safe (2026-12-05 audit).
        padding: EdgeInsets.fromLTRB(
          16,
          16,
          16,
          16 + MediaQuery.of(context).viewPadding.bottom,
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Icon(icon, size: 72, color: Theme.of(context).colorScheme.primary),
            const SizedBox(height: 16),
            Text(
              title,
              textAlign: TextAlign.center,
              style: Theme.of(context).textTheme.headlineMedium,
            ),
            const SizedBox(height: 8),
            Text(body, textAlign: TextAlign.center),
            if (outcome == 'submitted' && order != null) ...[
              const SizedBox(height: 8),
              Text(
                'Reference: ${order.reference}',
                textAlign: TextAlign.center,
                style: const TextStyle(fontWeight: FontWeight.w700),
              ),
              Text(
                'Status: ${order.statusLabel}'
                '${order.receivedAt != null ? ' · ${order.receivedAt}' : ''}',
                textAlign: TextAlign.center,
              ),
            ],
            if (outcome == 'submitted' && order == null &&
                widget.ref.isNotEmpty) ...[
              const SizedBox(height: 8),
              Text(
                'Reference: ${widget.ref}',
                textAlign: TextAlign.center,
                style: const TextStyle(fontWeight: FontWeight.w700),
              ),
            ],
            if (order != null) ...[
              const SizedBox(height: 16),
              Card(
                child: Padding(
                  padding: const EdgeInsets.all(16),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text('Shop: ${state.shopNameFor(order)}'),
                      Text('Lines: ${order.lines.length}'),
                      Text(
                        'Estimated total ${formatMoney(order.estimatedTotal)}',
                        style: const TextStyle(fontWeight: FontWeight.w700),
                      ),
                    ],
                  ),
                ),
              ),
            ],
            if (_checkResult != null) ...[
              const SizedBox(height: 12),
              Text(_checkResult!, textAlign: TextAlign.center),
            ],
            const Spacer(),
            if (outcome == 'unknown') ...[
              FilledButton(
                onPressed: _checking ? null : _checkStatus,
                child: Text(
                  _checking ? 'Checking submission status…' : 'Check order status',
                ),
              ),
              const SizedBox(height: 12),
              OutlinedButton(
                onPressed: _checkResult == null
                    ? null
                    : () => context.go('/review'),
                child: const Text('Submit again (confirmed safe)'),
              ),
              const SizedBox(height: 12),
            ],
            if (outcome == 'failed') ...[
              FilledButton(
                onPressed: () => context.go('/review'),
                child: const Text('Back to review — retry safely'),
              ),
              const SizedBox(height: 12),
            ],
            if (outcome == 'submitted' && order != null) ...[
              OutlinedButton(
                onPressed: () => context.push('/orders/${order.reference}'),
                child: const Text('View order details'),
              ),
              const SizedBox(height: 12),
            ],
            FilledButton(
              onPressed: () => context.go('/home'),
              child: const Text('Done — back to Home'),
            ),
          ],
        ),
      ),
    );
  }
}
