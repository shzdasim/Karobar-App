import 'package:material_ui/material_ui.dart';
import 'package:go_router/go_router.dart';

import '../models.dart';
import '../services/booker_http.dart';
import '../state/app_state.dart';
import '../widgets/karobar_map.dart';

/// Phase 2 — MY AREAS screen (`/areas`).
///
/// Displays actual assigned territories from
/// `GET /api/booker/tracking/territories` with GeoJSON boundaries rendered
/// via MapLibre + OpenFreeMap Liberty.
class MyAreasScreen extends StatefulWidget {
  const MyAreasScreen({super.key});

  @override
  State<MyAreasScreen> createState() => _MyAreasScreenState();
}

class _MyAreasScreenState extends State<MyAreasScreen> {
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
      await state.syncTerritories();
      await state.syncVisits();
    } on BookerHttpFailure catch (e) {
      if (e.code == 'session_expired') {
        await state.handleSessionExpired();
        if (mounted) context.go('/pin');
        return;
      }
      if (mounted) setState(() => _error = e.message);
    } catch (_) {
      if (mounted) {
        setState(() => _error = 'Could not load assigned territories.');
      }
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final state = AppStateScope.of(context);
    final scheme = Theme.of(context).colorScheme;
    final territories = state.territories;
    final visitedIds = state.todayVisitedShopIds;
    final activeVisitShopId = state.visits
        .where((v) => v.isCheckedIn)
        .map((v) => v.customerId.toString())
        .firstOrNull;

    final isStale = state.territoriesSyncedAt == null ||
        DateTime.now().difference(state.territoriesSyncedAt!).inHours >= 6;

    return Scaffold(
      appBar: AppBar(
        title: const Text('My Areas'),
        actions: [
          IconButton(
            icon: const Icon(Icons.map_outlined),
            tooltip: 'Territory map',
            onPressed: () => context.push('/shops/map'),
          ),
          IconButton(
            icon: const Icon(Icons.refresh),
            tooltip: 'Refresh territories',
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
            if (territories.isNotEmpty && isStale)
              Padding(
                padding: const EdgeInsets.only(bottom: 12),
                child: Card(
                  color: scheme.secondaryContainer,
                  child: Padding(
                    padding: const EdgeInsets.all(12),
                    child: Row(
                      children: [
                        Icon(
                          Icons.info_outline,
                          color: scheme.onSecondaryContainer,
                        ),
                        const SizedBox(width: 8),
                        Expanded(
                          child: Text(
                            'Showing cached territories '
                            '(${lastSyncedLabel(state.territoriesSyncedAt)}). '
                            'Pull to refresh for latest assignments.',
                            style: TextStyle(
                              fontSize: 13,
                              color: scheme.onSecondaryContainer,
                            ),
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
              ),
            if (_error != null)
              Padding(
                padding: const EdgeInsets.only(bottom: 12),
                child: Card(
                  color: scheme.errorContainer,
                  child: Padding(
                    padding: const EdgeInsets.all(12),
                    child: Text(
                      _error!,
                      style: TextStyle(color: scheme.onErrorContainer),
                    ),
                  ),
                ),
              ),
            if (territories.isNotEmpty) ...[
              SizedBox(
                height: 220,
                child: ClipRRect(
                  borderRadius: BorderRadius.circular(14),
                  child: KarobarMapView(
                    shops: state.shops,
                    territories: territories,
                    visitedShopIds: visitedIds,
                    activeVisitShopId: activeVisitShopId,
                    currentLat: state.tracking.lastPosition?.latitude,
                    currentLng: state.tracking.lastPosition?.longitude,
                    currentAccuracyMeters: state.tracking.lastAccuracy,
                  ),
                ),
              ),
              const SizedBox(height: 16),
            ],
            if (territories.isEmpty && !_loading)
              const Card(
                child: Padding(
                  padding: EdgeInsets.all(20),
                  child: Column(
                    children: [
                      Icon(Icons.layers_clear_outlined, size: 36),
                      SizedBox(height: 8),
                      Text(
                        'No territories assigned',
                        style: TextStyle(fontWeight: FontWeight.w600),
                      ),
                      SizedBox(height: 4),
                      Text(
                        'Your manager has not assigned any active territories yet.',
                        textAlign: TextAlign.center,
                      ),
                    ],
                  ),
                ),
              ),
            for (final t in territories)
              _TerritoryCard(
                territory: t,
                shops: state.shops,
                visitedIds: visitedIds,
              ),
          ],
        ),
      ),
    );
  }
}

class _TerritoryCard extends StatelessWidget {
  const _TerritoryCard({
    required this.territory,
    required this.shops,
    required this.visitedIds,
  });

  final TrackingTerritory territory;
  final List<Shop> shops;
  final Set<String> visitedIds;

  @override
  Widget build(BuildContext context) {
    final areaShops = shops.where((s) => s.areaId == territory.id).toList();
    final totalCount = territory.shopCount ?? areaShops.length;
    final visitedToday =
        areaShops.where((s) => visitedIds.contains(s.id)).length;
    final remaining = (totalCount - visitedToday).clamp(0, totalCount);

    return Card(
      margin: const EdgeInsets.only(bottom: 12),
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Expanded(
                  child: Text(
                    territory.name,
                    style: Theme.of(context).textTheme.titleMedium,
                  ),
                ),
                if (territory.code != null && territory.code!.isNotEmpty)
                  Chip(label: Text(territory.code!)),
              ],
            ),
            if (territory.description != null &&
                territory.description!.isNotEmpty) ...[
              const SizedBox(height: 4),
              Text(territory.description!),
            ],
            const SizedBox(height: 10),
            Wrap(
              spacing: 12,
              runSpacing: 6,
              children: [
                Text('Assigned shops: $totalCount'),
                Text('Visited today: $visitedToday'),
                Text('Remaining: $remaining'),
                if (territory.bookingDays.isNotEmpty)
                  Text('Days: ${territory.bookingDays.join(', ')}'),
              ],
            ),
            if (territory.effectiveFrom != null ||
                territory.effectiveTo != null) ...[
              const SizedBox(height: 6),
              Text(
                'Active: ${territory.effectiveFrom ?? '—'} to '
                '${territory.effectiveTo ?? 'ongoing'}',
                style: Theme.of(context).textTheme.bodySmall,
              ),
            ],
          ],
        ),
      ),
    );
  }
}
