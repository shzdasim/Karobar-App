import 'package:material_ui/material_ui.dart';
import 'package:go_router/go_router.dart';

import '../services/booker_http.dart';
import '../state/app_state.dart';
import '../widgets/common.dart';
import '../widgets/karobar_map.dart';

/// Phase 2 — Booker Route & Daily Activity screen (`/activity`).
///
/// Displays working-session start, current & last GPS coordinates,
/// actual recorded route polyline on MapLibre, today's shop visits,
/// remaining assigned shops, and orders booked today.
class RouteActivityScreen extends StatefulWidget {
  const RouteActivityScreen({super.key});

  @override
  State<RouteActivityScreen> createState() => _RouteActivityScreenState();
}

class _RouteActivityScreenState extends State<RouteActivityScreen> {
  bool _loading = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => _refresh());
  }

  Future<void> _refresh() async {
    if (!mounted) return;
    final state = AppStateScope.of(context);
    if (!state.paired) return;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      await state.syncVisits();
      final sessionId = state.tracking.session?.id;
      if (sessionId != null) {
        await state.tracking.fetchSessionRoute(sessionId);
      }
    } on BookerHttpFailure catch (e) {
      if (mounted) setState(() => _error = e.message);
    } catch (_) {
      if (mounted) {
        setState(() => _error = 'Could not refresh activity.');
      }
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final state = AppStateScope.of(context);
    final tracking = state.tracking;
    final session = tracking.session;
    final routePoints = tracking.sessionRoute;
    final visitedIds = state.todayVisitedShopIds;
    final remainingShops =
        state.shops.where((s) => !visitedIds.contains(s.id)).toList();
    final activeVisitShopId = state.visits
        .where((v) => v.isCheckedIn)
        .map((v) => v.customerId.toString())
        .firstOrNull;

    return Scaffold(
      appBar: AppBar(
        title: const Text('Route & Activity'),
        actions: [
          IconButton(
            icon: const Icon(Icons.refresh),
            onPressed: _loading ? null : _refresh,
          ),
        ],
      ),
      body: RefreshIndicator(
        onRefresh: _refresh,
        child: ListView(
          padding: const EdgeInsets.all(16),
          children: [
            if (_loading) const LinearProgressIndicator(),
            if (_error != null)
              Padding(
                padding: const EdgeInsets.only(bottom: 12),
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
                    Text(
                      session != null && session.isActive
                          ? 'Active session #${session.id}'
                          : 'No active working session',
                      style: Theme.of(context).textTheme.titleMedium,
                    ),
                    const SizedBox(height: 6),
                    Text('Started: ${session?.startedAt ?? '—'}'),
                    Text(
                      'Current GPS: ${tracking.lastPosition != null ? '${tracking.lastPosition!.latitude.toStringAsFixed(5)}, ${tracking.lastPosition!.longitude.toStringAsFixed(5)} (±${tracking.lastPosition!.accuracy.round()} m)' : 'Unavailable'}',
                    ),
                    Text('Recorded route points: ${routePoints.length}'),
                    Text('Pending GPS sync: ${tracking.pendingCount}'),
                    Text('Orders booked today: ${state.todayOrdersCount}'),
                  ],
                ),
              ),
            ),
            const SizedBox(height: 12),
            SizedBox(
              height: 240,
              child: ClipRRect(
                borderRadius: BorderRadius.circular(14),
                child: KarobarMapView(
                  shops: state.shops,
                  territories: state.territories,
                  routePoints: routePoints,
                  visitedShopIds: visitedIds,
                  activeVisitShopId: activeVisitShopId,
                  currentLat: tracking.lastPosition?.latitude,
                  currentLng: tracking.lastPosition?.longitude,
                  currentAccuracyMeters: tracking.lastAccuracy,
                  onShopTap: (shop) => context.push('/shops/${shop.id}'),
                ),
              ),
            ),
            const SizedBox(height: 16),
            const SectionHeader(
              icon: Icons.storefront_outlined,
              title: 'Shop Visits',
            ),
            const SizedBox(height: 8),
            if (state.visits.isEmpty)
              const Card(
                child: Padding(
                  padding: EdgeInsets.all(20),
                  child: Column(
                    children: [
                      Icon(Icons.location_off_outlined, size: 36),
                      SizedBox(height: 8),
                      Text(
                        'No visits recorded yet',
                        style: TextStyle(fontWeight: FontWeight.w600),
                      ),
                      SizedBox(height: 4),
                      Text(
                        'Check in when you arrive at an assigned shop.',
                        textAlign: TextAlign.center,
                      ),
                    ],
                  ),
                ),
              ),
            for (final v in state.visits.take(20))
              Card(
                child: ListTile(
                  leading: Icon(
                    v.isCheckedIn
                        ? Icons.login
                        : Icons.check_circle_outline,
                  ),
                  title: Text(v.shopName ?? 'Shop #${v.customerId}'),
                  subtitle: Text(
                    '${v.displayStateLabel}\nArrived: ${v.arrivedAt}'
                    '${v.departedAt != null ? ' · Departed: ${v.departedAt}' : ''}',
                  ),
                  isThreeLine: true,
                  onTap: () => context.push('/shops/${v.customerId}'),
                ),
              ),
            const SizedBox(height: 16),
            SectionHeader(
              icon: Icons.pending_actions_outlined,
              title: 'Remaining Assigned Shops (${remainingShops.length})',
            ),
            const SizedBox(height: 8),
            for (final s in remainingShops.take(20))
              ListTile(
                leading: const Icon(Icons.store_outlined),
                title: Text(s.name),
                subtitle: Text(s.area.isEmpty ? 'No address' : s.area),
                trailing: const Icon(Icons.chevron_right),
                onTap: () => context.push('/shops/${s.id}'),
              ),
          ],
        ),
      ),
    );
  }
}
