import 'package:material_ui/material_ui.dart';
import 'package:go_router/go_router.dart';
import '../models.dart';
import '../state/app_state.dart';
import '../services/booker_http.dart';
import '../services/pairing_service.dart';
import '../services/sync_service.dart';
import '../widgets/common.dart';
/// A6 — Initial data sync. Named stages, no fake percentages
/// (design.md §5.18). Runs through [SyncService]; when not paired the
/// stages complete against local sample data and the screen says so.
class FirstSyncScreen extends StatefulWidget {
  const FirstSyncScreen({super.key});

  @override
  State<FirstSyncScreen> createState() => _FirstSyncScreenState();
}

class _FirstSyncScreenState extends State<FirstSyncScreen> {
  List<SyncStageStatus> _stages = [];
  bool _running = false;
  bool _done = false;
  bool _demo = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      // The "PIN set" snackbar from A5 floats over this screen's bottom
      // CTA — dismiss it so Continue stays tappable. It must be
      // clearSnackBars(), not hideCurrentSnackBar(): the snackbar is
      // still queued (not yet displayed) when this callback runs, and
      // hide only removes the currently displayed one.
      ScaffoldMessenger.of(context).clearSnackBars();
      _run();
    });
  }

  Future<void> _run() async {
    if (!mounted) return;
    final state = AppStateScope.of(context);
    setState(() {
      _running = true;
      _error = null;
      _done = false;
      _stages = state.sync.stages;
    });
    try {
      final result = await state.sync.runFirstSync(
        onStage: (stage) {
          if (!mounted) return;
          setState(() {
            for (final s in _stages) {
              if (s.stage == stage.stage) s.done = stage.done;
            }
          });
        },
      );
      if (!mounted) return;
      // Live path: the stamps are in — now pull the real catalogue +
      // shops (full pull on first sync, with progress in the catalogue
      // screen if this fails here the user can retry from here).
      if (!result.demo) {
        try {
          await state.syncCatalogueAndShops(
            preFetchedStamps: state.sync.syncState,
          );
        } on BookerHttpFailure catch (e) {
          if (e.code == 'session_expired') {
            await state.handleSessionExpired();
          }
          if (!mounted) return;
          setState(() {
            _running = false;
            _done = false;
            _error = 'Catalogue/shops sync failed: ${e.message}';
          });
          return;
        }
      }
      if (!mounted) return;
      setState(() {
        _stages = result.stages;
        _demo = result.demo;
        _done = true;
        _running = false;
      });
    } on PairingFailure catch (e) {
      if (e.code == 'session_expired') {
        await state.handleSessionExpired();
      }
      if (!mounted) return;
      setState(() {
        _running = false;
        _done = false;
        _error = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _running = false;
        _error = 'Sync failed. Your data is safe on this phone.';
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Scaffold(
      appBar: AppBar(title: const Text('Setting up your business')),
      // Gesture-bar safe (2026-12-05 audit): the Continue/Retry
      // button never hides behind the Android gesture bar.
      body: Padding(
        padding: bottomPagePadding(context),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            const Text(
              'First sync',
              style: TextStyle(fontSize: 22, fontWeight: FontWeight.w700),
            ),
            const SizedBox(height: 8),
            const Text(
              'Downloading your shops, products, prices and stock so the '
              'app works offline.',
              style: TextStyle(fontSize: 15),
            ),
            const SizedBox(height: 24),
            for (final stage in _stages)
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 8),
                child: Row(
                  children: [
                    Icon(
                      stage.done
                          ? Icons.check_circle
                          : Icons.radio_button_unchecked,
                      color: stage.done
                          ? scheme.primary
                          : scheme.onSurfaceVariant,
                    ),
                    const SizedBox(width: 12),
                    Expanded(
                      child: Text(
                        stage.label,
                        style: const TextStyle(fontSize: 16),
                      ),
                    ),
                    if (!stage.done && _running)
                      const SizedBox(
                        width: 18,
                        height: 18,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      ),
                  ],
                ),
              ),
            if (_error != null) ...[
              const SizedBox(height: 16),
              Container(
                padding: const EdgeInsets.all(12),
                decoration: BoxDecoration(
                  color: scheme.errorContainer,
                  borderRadius: BorderRadius.circular(12),
                ),
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Icon(
                      Icons.error_outline,
                      color: scheme.onErrorContainer,
                    ),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        _error!,
                        style: TextStyle(color: scheme.onErrorContainer),
                      ),
                    ),
                  ],
                ),
              ),
            ],
            const Spacer(),
            if (_done) ...[
              if (_demo)
                const Padding(
                  padding: EdgeInsets.only(bottom: 12),
                  child: Text(
                    'Not connected to the shop computer yet — connect '
                    'to sync real data.',
                    textAlign: TextAlign.center,
                    style: TextStyle(fontSize: 13),
                  ),
                ),
              FilledButton(
                onPressed: () => context.go('/pair/ready'),
                child: const Text('Continue'),
              ),
            ] else if (_error != null)
              FilledButton(
                onPressed: _run,
                child: const Text('Retry sync'),
              )
            else
              const FilledButton(
                onPressed: null,
                child: Text('Syncing…'),
              ),
          ],
        ),
      ),
    );
  }
}

/// A7 — Connection ready.
class ConnectionReadyScreen extends StatelessWidget {
  const ConnectionReadyScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final state = AppStateScope.of(context);
    final business = state.business;
    return Scaffold(
      body: SafeArea(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              const Spacer(),
              Icon(
                Icons.check_circle,
                size: 72,
                // Theme success green, not a hardcoded green
                // (2026-12-05 audit).
                color: Theme.of(context).colorScheme.tertiary,
              ),
              const SizedBox(height: 20),
              Text(
                business?.name ?? 'Not connected',
                textAlign: TextAlign.center,
                style: Theme.of(context).textTheme.headlineMedium,
              ),
              const SizedBox(height: 8),
              Text(
                'Booker: ${business?.bookerName ?? '—'}',
                textAlign: TextAlign.center,
              ),
              const SizedBox(height: 8),
              Text(
                'Last sync: ${state.lastSyncLabel}',
                textAlign: TextAlign.center,
              ),
              const SizedBox(height: 8),
              Text(
                'Available offline: ${state.shops.length} shops · '
                '${state.catalogueRepo.count} products',
                textAlign: TextAlign.center,
              ),
              if (state.demoMode) ...[
                const SizedBox(height: 12),
                const Text(
                  'Not paired yet — scan the shop\'s QR to connect.',
                  textAlign: TextAlign.center,
                  style: TextStyle(fontSize: 13),
                ),
                const SizedBox(height: 8),
                TextButton(
                  onPressed: () => context.go('/pair/qr'),
                  child: const Text('Scan QR to connect'),
                ),
              ],
              const Spacer(),
              FilledButton(
                onPressed: () => context.go('/home'),
                child: const Text('Start booking'),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// F2 — Offline explainer: what works offline, what needs a connection.
/// The last-sync time is the real one from the app state — never a
/// hardcoded time.
class OfflineExplainerScreen extends StatelessWidget {
  const OfflineExplainerScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final state = AppStateScope.of(context);
    final lastSync = state.lastSyncLabel;
    return Scaffold(
      appBar: AppBar(title: const Text('How offline works')),
      body: ListView(
        padding: const EdgeInsets.all(24),
        children: [
          Text(
            'You are offline — $lastSync',
            style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w700),
          ),
          const SizedBox(height: 12),
          const Text(
            'Everything below works with no connection. Nothing is lost.',
            style: TextStyle(fontSize: 15),
          ),
          const SizedBox(height: 16),
          _OfflineRow(
            icon: Icons.store_outlined,
            text: 'Browse last-synced shops and products (labelled '
                '"$lastSync" — never shown as live).',
          ),
          const _OfflineRow(
            icon: Icons.edit_note_outlined,
            text: 'Create and edit drafts on this phone.',
          ),
          const _OfflineRow(
            icon: Icons.cloud_upload_outlined,
            text: 'Queue an order — "Saved on this phone — waiting to '
                'sync". It sends automatically when you are back online.',
          ),
          const SizedBox(height: 16),
          const Text(
            'What needs a connection: live stock figures and new orders '
            'from the desk.',
            style: TextStyle(fontSize: 15),
          ),
        ],
      ),
    );
  }
}

class _OfflineRow extends StatelessWidget {
  const _OfflineRow({required this.icon, required this.text});

  final IconData icon;
  final String text;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 6),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Icon(icon, color: Theme.of(context).colorScheme.primary),
          const SizedBox(width: 12),
          Expanded(child: Text(text, style: const TextStyle(fontSize: 15))),
        ],
      ),
    );
  }
}

/// F3 — Sync conflict / stale data. The server has newer data; the booker
/// decides — never a silent rewrite. Everything shown here is real:
/// drafts that failed to push (with their recorded error), price
/// conflicts from the last 409, and orders the desk rejected. When
/// there is nothing to review, the screen says so honestly instead
/// of showing example products and prices.
class SyncConflictScreen extends StatelessWidget {
  const SyncConflictScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final state = AppStateScope.of(context);
    final problemDrafts =
        state.drafts.where((d) => d.lastError != null).toList();
    final rejected = state.rejectedOrders;
    final conflicts = state.lastPriceConflicts;
    final hasAnything = problemDrafts.isNotEmpty ||
        rejected.isNotEmpty ||
        conflicts.isNotEmpty;
    return Scaffold(
      appBar: AppBar(title: const Text('Sync conflict')),
      // Gesture-bar safe (2026-12-05 audit).
      body: Padding(
        padding: bottomPagePadding(context),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            const Text(
              'The server has newer data.',
              style: TextStyle(fontSize: 20, fontWeight: FontWeight.w700),
            ),
            const SizedBox(height: 12),
            if (!hasAnything)
              const Text(
                'No conflicts right now. Drafts that fail to send, '
                'prices that moved since your last sync, and orders '
                'the desk rejected will appear here with the old and '
                'new values, so you can review them before anything '
                'changes. Your requested quantities are never changed '
                'without you deciding.',
                style: TextStyle(fontSize: 15),
              )
            else ...[
              for (final draft in problemDrafts)
                Card(
                  child: Padding(
                    padding: const EdgeInsets.all(16),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Row(
                          children: [
                            Icon(
                              Icons.error_outline,
                              size: 20,
                              color: Theme.of(context).colorScheme.error,
                            ),
                            const SizedBox(width: 8),
                            Expanded(
                              child: Text(
                                'Draft — ${draft.shopName}',
                                style: const TextStyle(
                                  fontSize: 16,
                                  fontWeight: FontWeight.w600,
                                ),
                              ),
                            ),
                          ],
                        ),
                        const SizedBox(height: 8),
                        Text(draft.lastError!),
                        const SizedBox(height: 4),
                        Text(
                          '${draft.lines.length} lines · '
                          'requested quantities kept as entered.',
                          style: const TextStyle(fontSize: 13),
                        ),
                      ],
                    ),
                  ),
                ),
              for (final c in conflicts)
                Card(
                  child: Padding(
                    padding: const EdgeInsets.all(16),
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Icon(
                          Icons.price_change_outlined,
                          color: Theme.of(context).colorScheme.primary,
                        ),
                        const SizedBox(width: 12),
                        Expanded(
                          child: Text(
                            '${c.productName}\n'
                            'Your draft: ${formatMoney(c.packPriceSent)}/pack\n'
                            'Server now: ${formatMoney(c.packPriceCurrent)}/pack'
                            '${c.priceSource.isNotEmpty ? ' (${c.priceSource})' : ''}\n'
                            'No order was created.',
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
              for (final order in rejected)
                Card(
                  child: Padding(
                    padding: const EdgeInsets.all(16),
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Icon(
                          Icons.cancel_outlined,
                          color: Theme.of(context).colorScheme.error,
                        ),
                        const SizedBox(width: 12),
                        Expanded(
                          child: Text(
                            'Order ${order.reference} was rejected by the desk'
                            '${order.rejectedReason != null ? ': ${order.rejectedReason}' : '.'}',
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
            ],
            const Spacer(),
            FilledButton(
              onPressed: () => context.go('/orders?tab=drafts'),
              child: const Text('Review drafts'),
            ),
            const SizedBox(height: 12),
            OutlinedButton(
              onPressed: () => context.go('/home'),
              child: const Text('Back to Home'),
            ),
          ],
        ),
      ),
    );
  }
}

/// F4 — Error states gallery. Each entry: what happened / what data is
/// safe / next action. Entry from G6 "Error messages".
class ErrorGalleryScreen extends StatelessWidget {
  const ErrorGalleryScreen({super.key});

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Error messages')),
      body: ListView.builder(
        padding: const EdgeInsets.all(16),
        itemCount: ErrorGallery.allCodes.length,
        itemBuilder: (context, index) {
          final info =
              ErrorGallery.forCode(ErrorGallery.allCodes[index]);
          return Card(
            child: Padding(
              padding: const EdgeInsets.all(16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Icon(
                        Icons.error_outline,
                        size: 20,
                        color: Theme.of(context).colorScheme.error,
                      ),
                      const SizedBox(width: 8),
                      Expanded(
                        child: Text(
                          info.title,
                          style: const TextStyle(
                            fontSize: 16,
                            fontWeight: FontWeight.w700,
                          ),
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 6),
                  Text(info.whatHappened),
                  const SizedBox(height: 4),
                  Text(
                    'Your data: ${info.dataSafe}',
                    style: const TextStyle(fontSize: 13),
                  ),
                  const SizedBox(height: 8),
                  Text(
                    'Next: ${info.nextAction}',
                    style: const TextStyle(fontSize: 14),
                  ),
                  const SizedBox(height: 8),
                  OutlinedButton(
                    onPressed: () {
                      if (info.actionLabel == 'Sign in again') {
                        context.push('/pin');
                      } else if (info.actionLabel == 'Scan again') {
                        context.push('/pair/qr');
                      } else {
                        context.pop();
                      }
                    },
                    child: Text(info.actionLabel),
                  ),
                ],
              ),
            ),
          );
        },
      ),
    );
  }
}
