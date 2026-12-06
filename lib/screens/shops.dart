import 'package:material_ui/material_ui.dart';
import 'package:go_router/go_router.dart';
import 'package:geolocator/geolocator.dart';
import 'package:url_launcher/url_launcher.dart';
import '../config/map_config.dart';
import '../models.dart';
import '../services/booker_http.dart';
import '../state/app_state.dart';
import '../widgets/common.dart';
import '../widgets/karobar_map.dart';

/// Starts an order for [shop], guarding the shop switch (prompt
/// §6.1): when the cart belongs to another shop and is non-empty,
/// the booker chooses save-as-draft / discard / cancel — the cart is
/// never silently transferred to another customer.
Future<void> requestStartOrder(
  BuildContext context,
  AppState state,
  Shop shop,
) async {
  if (!state.shopSwitchNeedsGuard(shop)) {
    state.startOrderFor(shop);
    if (context.mounted) context.push('/catalogue/${shop.id}');
    return;
  }
  final choice = await showDialog<String>(
    context: context,
    builder: (context) => AlertDialog(
      title: const Text('Switch shops?'),
      content: Text(
        'Your cart belongs to ${state.currentShop?.name ?? 'another shop'} '
        'and has ${state.cartLineCount} line(s). It cannot move to '
        '${shop.name}.',
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop('cancel'),
          child: const Text('Cancel'),
        ),
        TextButton(
          onPressed: () => Navigator.of(context).pop('discard'),
          child: const Text('Discard cart'),
        ),
        FilledButton(
          onPressed: () => Navigator.of(context).pop('save'),
          child: const Text('Save as draft'),
        ),
      ],
    ),
  );
  if (choice == null || choice == 'cancel' || !context.mounted) return;
  if (choice == 'save') {
    await state.saveDraftAndSwitch(shop);
  } else {
    state.discardAndSwitch(shop);
  }
  if (context.mounted) context.push('/catalogue/${shop.id}');
}

/// C1 — Shops list. LIVE data only (contract §4.2
/// `GET /api/booker/shops`): exactly the booker's assigned shops plus
/// their own pending requests. Searchable (name/phone/address), with a
/// saved-location indicator and last-order date where the API returns
/// it. No distances — the server has no distance data.
class ShopsScreen extends StatefulWidget {
  const ShopsScreen({super.key});

  @override
  State<ShopsScreen> createState() => _ShopsScreenState();
}

class _ShopsScreenState extends State<ShopsScreen> {
  String _query = '';
  String _chip = 'All';
  int? _selectedAreaId;
  bool _loading = false;
  BookerHttpFailure? _error;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => _ensureData());
  }

  Future<void> _ensureData() async {
    final state = AppStateScope.of(context);
    if (state.shopsRepo.hasData) return;
    await _sync();
  }

  Future<void> _sync() async {
    final state = AppStateScope.of(context);
    if (!state.transportConfigured || !state.paired) return;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      await state.syncShops();
    } on BookerHttpFailure catch (e) {
      if (e.code == 'session_expired') {
        await state.handleSessionExpired();
      }
      if (mounted) setState(() => _error = e);
    } catch (_) {
      if (mounted) {
        setState(
          () => _error = BookerHttpFailure(
            'server_error',
            'Shops could not be synced.',
          ),
        );
      }
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final state = AppStateScope.of(context);
    final repo = state.shopsRepo;
    final approved = repo.activeShops.length;
    final pending = repo.pendingShops.length;
    final searched = repo.search(_query);
    final visitedIds = state.todayVisitedShopIds;
    final filtered = searched.where((shop) {
      if (_selectedAreaId != null && shop.areaId != _selectedAreaId) {
        return false;
      }
      switch (_chip) {
        case 'Visited today':
          return visitedIds.contains(shop.id);
        case 'Unvisited':
          return !visitedIds.contains(shop.id);
        case 'Recent':
          return shop.lastOrder != null;
        case 'Pending approval':
          return shop.isPending;
        case 'With location':
          return shop.hasLocation;
        default:
          return true;
      }
    }).toList();

    return Scaffold(
      appBar: AppBar(title: const Text('Shops')),
      body: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 4, 16, 8),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  repo.hasData
                      ? 'Your assigned shops · $approved approved · '
                          '$pending pending approval · '
                          '${state.lastSyncLabel}'
                      : 'Your assigned shops',
                  style: TextStyle(
                    color: Theme.of(context).colorScheme.onSurfaceVariant,
                  ),
                ),
                const SizedBox(height: 12),
                // Sticky top action bar (v2.3): Add Shop + Map toggle.
                Row(
                  children: [
                    Expanded(
                      child: FilledButton.icon(
                        onPressed: () => context.push('/shops/add'),
                        icon: const Icon(Icons.add),
                        label: const Text('Add Shop'),
                      ),
                    ),
                    const SizedBox(width: 12),
                    Expanded(
                      child: OutlinedButton.icon(
                        onPressed: () => context.push('/shops/map'),
                        icon: const Icon(Icons.map_outlined),
                        label: const Text('Map'),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 12),
                TextField(
                  decoration: const InputDecoration(
                    hintText: 'Search name, phone, address…',
                    prefixIcon: Icon(Icons.search),
                  ),
                  onChanged: (v) => setState(() => _query = v),
                ),
                const SizedBox(height: 8),
                SingleChildScrollView(
                  scrollDirection: Axis.horizontal,
                  child: Row(
                    children: [
                      'All',
                      'Visited today',
                      'Unvisited',
                      'Recent',
                      'Pending approval',
                      'With location',
                    ]
                        .map(
                          (c) => Padding(
                            padding: const EdgeInsets.only(right: 8),
                            child: ChoiceChip(
                              label: Text(c),
                              selected: _chip == c,
                              onSelected: (_) =>
                                  setState(() => _chip = c),
                            ),
                          ),
                        )
                        .toList(),
                  ),
                ),
                if (state.territories.isNotEmpty) ...[
                  const SizedBox(height: 6),
                  SingleChildScrollView(
                    scrollDirection: Axis.horizontal,
                    child: Row(
                      children: [
                        Padding(
                          padding: const EdgeInsets.only(right: 8),
                          child: FilterChip(
                            label: const Text('All areas'),
                            selected: _selectedAreaId == null,
                            onSelected: (_) =>
                                setState(() => _selectedAreaId = null),
                          ),
                        ),
                        for (final t in state.territories)
                          Padding(
                            padding: const EdgeInsets.only(right: 8),
                            child: FilterChip(
                              label: Text(t.name),
                              selected: _selectedAreaId == t.id,
                              onSelected: (_) => setState(
                                () => _selectedAreaId =
                                    _selectedAreaId == t.id ? null : t.id,
                              ),
                            ),
                          ),
                      ],
                    ),
                  ),
                ],
              ],
            ),
          ),
          Expanded(child: _body(state, filtered)),
        ],
      ),
    );
  }

  Widget _body(AppState state, List<Shop> filtered) {
    if (_loading && !state.shopsRepo.hasData) {
      return const Center(child: CircularProgressIndicator());
    }
    if (_error != null && !state.shopsRepo.hasData) {
      final isSession = _error!.code == 'session_expired';
      return _ShopsActionState(
        icon: isSession ? Icons.lock_outline : Icons.cloud_off_outlined,
        title: isSession ? 'Your session expired' : 'Shops could not sync',
        body: _error!.message,
        actionLabel: isSession ? 'Sign in again' : 'Retry sync',
        onAction: isSession ? () => context.push('/pin') : _sync,
      );
    }
    if (!state.shopsRepo.hasData) {
      return _ShopsActionState(
        icon: Icons.store_outlined,
        title: 'No shops assigned yet',
        body: 'No shops are assigned to you yet. Ask the order desk to '
            'assign shops to your route, or add a new shop — it needs '
            'manager approval before you can order from it.',
        actionLabel: 'Add Shop',
        onAction: () => context.push('/shops/add'),
      );
    }
    if (filtered.isEmpty) {
      return Center(
        child: Column(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            const Text('No shops match your search.'),
            const SizedBox(height: 12),
            OutlinedButton.icon(
              onPressed: () => setState(() {
                _query = '';
                _chip = 'All';
              }),
              icon: const Icon(Icons.search_off_outlined),
              label: const Text('Clear search'),
            ),
          ],
        ),
      );
    }
    return RefreshIndicator(
      onRefresh: _sync,
      child: ListView.builder(
        padding: const EdgeInsets.symmetric(horizontal: 16),
        itemCount: filtered.length,
        itemBuilder: (context, i) {
          final shop = filtered[i];
          final cid = shop.serverId ?? int.tryParse(shop.id);
          final visit = cid == null ? null : state.latestVisitForShop(cid);
          final visitLabel = visit != null
              ? visit.displayStateLabel
              : 'Not visited today';
          return Card(
            child: ListTile(
              leading: CircleAvatar(
                backgroundColor:
                    Theme.of(context).colorScheme.primaryContainer,
                child: Text(
                  shop.name.isEmpty ? '?' : shop.name[0],
                  style: TextStyle(
                    color: Theme.of(context).colorScheme.primary,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
              title: Text(
                shop.code != null && shop.code!.isNotEmpty
                    ? '${shop.name} (${shop.code})'
                    : shop.name,
              ),
              subtitle: Text(
                '${shop.phone.isEmpty ? 'No phone' : shop.phone}'
                '${shop.areaName != null ? ' · ${shop.areaName}' : ''}\n'
                '${shop.area.isEmpty ? 'No address' : shop.area} · '
                '${shop.hasLocation ? 'Location saved' : 'No location saved'} · '
                '$visitLabel',
              ),
              isThreeLine: true,
              trailing: shop.approved
                  ? const Icon(Icons.chevron_right)
                  : const StatusPill(
                      label: 'Pending approval',
                      icon: Icons.hourglass_empty,
                      kind: PillKind.warning,
                    ),
              onTap: () => context.push('/shops/${shop.id}'),
            ),
          );
        },
      ),
    );
  }
}

class _ShopsActionState extends StatelessWidget {
  const _ShopsActionState({
    required this.icon,
    required this.title,
    required this.body,
    this.actionLabel,
    this.onAction,
  });

  final IconData icon;
  final String title;
  final String body;
  final String? actionLabel;
  final VoidCallback? onAction;

  @override
  Widget build(BuildContext context) {
    // Scrollable: on a short viewport the icon + title + body +
    // button do not fit the Expanded above the bottom nav — scroll
    // instead of overflowing (2026-12-05 audit: 4px overflow in the
    // empty state, same fix as catalogue's _ActionState).
    return Center(
      child: SingleChildScrollView(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              Icon(icon, size: 48),
              const SizedBox(height: 12),
              Text(
                title,
                style: Theme.of(context).textTheme.titleMedium,
                textAlign: TextAlign.center,
              ),
              const SizedBox(height: 8),
              Text(body, textAlign: TextAlign.center),
              if (actionLabel != null && onAction != null) ...[
                const SizedBox(height: 16),
                FilledButton(onPressed: onAction, child: Text(actionLabel!)),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

/// C2 — Shops map. KEYLESS map (Correction 2, 2026-12-05):
/// OpenStreetMap via `flutter_map` — no API key, no account, no
/// billing; the map works for every user out of the box. Markers ONLY
/// at real saved lat/lng. With 0 located shops the map correctly
/// shows the empty state.
class ShopsMapScreen extends StatefulWidget {
  const ShopsMapScreen({super.key});

  @override
  State<ShopsMapScreen> createState() => _ShopsMapScreenState();
}

class _ShopsMapScreenState extends State<ShopsMapScreen> {
  double? _myLat;
  double? _myLng;
  double? _myAccuracy;
  Shop? _selected;
  String _query = '';
  int? _territoryFilterId;

  @override
  void initState() {
    super.initState();
    _requestLocationPermission();
  }

  Future<void> _requestLocationPermission() async {
    try {
      final serviceEnabled = await Geolocator.isLocationServiceEnabled();
      if (!serviceEnabled) return;
      var permission = await Geolocator.checkPermission();
      if (permission == LocationPermission.denied) {
        permission = await Geolocator.requestPermission();
      }
      final enabled = permission == LocationPermission.always ||
          permission == LocationPermission.whileInUse;
      if (enabled) {
        try {
          final position = await Geolocator.getCurrentPosition();
          if (!mounted) return;
          setState(() {
            _myLat = position.latitude;
            _myLng = position.longitude;
            _myAccuracy = position.accuracy;
          });
        } catch (_) {}
      }
    } catch (_) {}
  }

  @override
  Widget build(BuildContext context) {
    final state = AppStateScope.of(context);
    final allLocated = state.shopsRepo.locatedShops;
    final filtered = allLocated.where((s) {
      if (_territoryFilterId != null && s.areaId != _territoryFilterId) {
        return false;
      }
      if (_query.trim().isNotEmpty) {
        final q = _query.trim().toLowerCase();
        return s.name.toLowerCase().contains(q) ||
            s.area.toLowerCase().contains(q);
      }
      return true;
    }).toList();
    final visitedIds = state.todayVisitedShopIds;
    final activeVisitShopId = state.visits
        .where((v) => v.isCheckedIn)
        .map((v) => v.customerId.toString())
        .firstOrNull;
    final curLat = state.tracking.lastPosition?.latitude ?? _myLat;
    final curLng = state.tracking.lastPosition?.longitude ?? _myLng;
    final curAcc = state.tracking.lastAccuracy ?? _myAccuracy;

    return Scaffold(
      appBar: AppBar(
        title: const Text('Territory Map'),
        actions: [
          IconButton(
            icon: const Icon(Icons.layers_outlined),
            tooltip: 'My Areas',
            onPressed: () => context.push('/areas'),
          ),
        ],
      ),
      body: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(12, 8, 12, 4),
            child: Column(
              children: [
                TextField(
                  decoration: const InputDecoration(
                    hintText: 'Search shops on map…',
                    prefixIcon: Icon(Icons.search),
                    isDense: true,
                  ),
                  onChanged: (v) => setState(() => _query = v),
                ),
                if (state.territories.isNotEmpty) ...[
                  const SizedBox(height: 6),
                  SingleChildScrollView(
                    scrollDirection: Axis.horizontal,
                    child: Row(
                      children: [
                        Padding(
                          padding: const EdgeInsets.only(right: 6),
                          child: ChoiceChip(
                            label: const Text('All areas'),
                            selected: _territoryFilterId == null,
                            onSelected: (_) =>
                                setState(() => _territoryFilterId = null),
                          ),
                        ),
                        for (final t in state.territories)
                          Padding(
                            padding: const EdgeInsets.only(right: 6),
                            child: ChoiceChip(
                              label: Text(t.name),
                              selected: _territoryFilterId == t.id,
                              onSelected: (_) => setState(
                                () => _territoryFilterId =
                                    _territoryFilterId == t.id ? null : t.id,
                              ),
                            ),
                          ),
                      ],
                    ),
                  ),
                ],
              ],
            ),
          ),
          Expanded(
            child: Stack(
              children: [
                KarobarMapView(
                  shops: filtered,
                  territories: _territoryFilterId == null
                      ? state.territories
                      : state.territories
                          .where((t) => t.id == _territoryFilterId)
                          .toList(),
                  routePoints: state.tracking.sessionRoute,
                  visitedShopIds: visitedIds,
                  activeVisitShopId: activeVisitShopId,
                  selectedShopId: _selected?.id,
                  currentLat: curLat,
                  currentLng: curLng,
                  currentAccuracyMeters: curAcc,
                  onShopTap: (shop) => setState(() => _selected = shop),
                  onMapTap: (_, _) {
                    if (_selected != null) {
                      setState(() => _selected = null);
                    }
                  },
                ),
                if (allLocated.isEmpty)
                  Positioned(
                    left: 16,
                    right: 16,
                    top: 16,
                    child: Card(
                      child: Padding(
                        padding: const EdgeInsets.all(12),
                        child: Text(
                          'No shops with saved locations yet. Add a shop '
                          'with a location (Add Shop → Use current '
                          'location) and it will appear here.',
                          style: TextStyle(
                            color: Theme.of(context)
                                .colorScheme
                                .onSurfaceVariant,
                          ),
                        ),
                      ),
                    ),
                  ),
                if (_selected != null)
                  Positioned(
                    left: 16,
                    right: 16,
                    bottom: 16,
                    child: _ShopPreviewCard(
                      shop: _selected!,
                      onClose: () => setState(() => _selected = null),
                    ),
                  ),
              ],
            ),
          ),
          Padding(
            padding: EdgeInsets.fromLTRB(
              16,
              8,
              16,
              16 + MediaQuery.of(context).viewPadding.bottom,
            ),
            child: OutlinedButton.icon(
              onPressed: () => context.go('/shops'),
              icon: const Icon(Icons.list),
              label: const Text('Back to list'),
            ),
          ),
        ],
      ),
    );
  }
}

class _ShopPreviewCard extends StatelessWidget {
  const _ShopPreviewCard({required this.shop, required this.onClose});

  final Shop shop;
  final VoidCallback onClose;

  @override
  Widget build(BuildContext context) {
    final state = AppStateScope.of(context);
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisSize: MainAxisSize.min,
          children: [
            Row(
              children: [
                Expanded(
                  child: Text(
                    shop.name,
                    style: Theme.of(context).textTheme.titleMedium,
                  ),
                ),
                IconButton(
                  icon: const Icon(Icons.close),
                  onPressed: onClose,
                  tooltip: 'Close preview',
                ),
              ],
            ),
            if (shop.area.isNotEmpty) Text(shop.area),
            if (shop.phone.isNotEmpty) Text(shop.phone),
            const SizedBox(height: 8),
            Row(
              children: [
                Expanded(
                  child: OutlinedButton(
                    onPressed: () => context.push('/shops/${shop.id}'),
                    child: const Text('Open Shop'),
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: FilledButton(
                    onPressed: shop.approved
                        ? () => requestStartOrder(context, state, shop)
                        : null,
                    child: const Text('Start Order'),
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

/// C3 — Shop details from the live server record. Unknown id → error
/// state, never a fallback shop. Pending shops: details viewable,
/// ordering blocked.
class ShopDetailsScreen extends StatelessWidget {
  const ShopDetailsScreen({super.key, required this.shopId});

  final String shopId;

  @override
  Widget build(BuildContext context) {
    final state = AppStateScope.of(context);
    final shop = state.shopsRepo.shopById(shopId);
    if (shop == null) {
      return Scaffold(
        appBar: AppBar(title: const Text('Shop')),
        body: const _ShopsActionState(
          icon: Icons.store_outlined,
          title: 'Shop not found',
          body: 'That shop is not on this phone. Sync your shops and '
              'try again.',
        ),
      );
    }
    final scheme = Theme.of(context).colorScheme;
    return Scaffold(
      appBar: AppBar(title: Text(shop.name)),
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
                      CircleAvatar(
                        radius: 28,
                        backgroundColor: scheme.primaryContainer,
                        child: Text(
                          shop.name.isEmpty ? '?' : shop.name[0],
                          style: TextStyle(
                            color: scheme.primary,
                            fontWeight: FontWeight.w700,
                            fontSize: 20,
                          ),
                        ),
                      ),
                      const SizedBox(width: 16),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(
                              shop.name,
                              style:
                                  Theme.of(context).textTheme.titleLarge,
                            ),
                            Text(shop.phone.isEmpty ? 'No phone' : shop.phone),
                            Text(
                              shop.area.isEmpty ? 'No address' : shop.area,
                            ),
                          ],
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 12),
                  Row(
                    children: [
                      const Icon(Icons.location_on_outlined, size: 18),
                      const SizedBox(width: 6),
                      Expanded(child: Text('Location: ${shop.locationStatus}')),
                    ],
                  ),
                  if (shop.areaName != null && shop.areaName!.isNotEmpty) ...[
                    const SizedBox(height: 6),
                    Text('Area: ${shop.areaName}'),
                  ],
                  if (shop.lastOrder != null) ...[
                    const SizedBox(height: 8),
                    Text(
                      'Last order: ${shop.lastOrderRef ?? ''} '
                      '${shop.lastOrder}',
                    ),
                  ],
                  const SizedBox(height: 12),
                  _ShopVisitCard(shop: shop, state: state),
                  if (!shop.approved) ...[
                    const SizedBox(height: 12),
                    Container(
                      padding: const EdgeInsets.all(12),
                      decoration: BoxDecoration(
                        color: KarobarColors.warningBg,
                        borderRadius: BorderRadius.circular(12),
                      ),
                      child: const Row(
                        children: [
                          Icon(
                            Icons.hourglass_empty,
                            color: KarobarColors.warningText,
                          ),
                          SizedBox(width: 8),
                          Expanded(
                            child: Text(
                              'Pending approval — the manager has not '
                              'approved this shop yet. You can view its '
                              'details, but you cannot order from it.',
                              style: TextStyle(
                                color: KarobarColors.warningText,
                              ),
                            ),
                          ),
                        ],
                      ),
                    ),
                  ],
                ],
              ),
            ),
          ),
          const SizedBox(height: 16),
          Row(
            children: [
              Expanded(
                child: OutlinedButton.icon(
                  onPressed: shop.phone.isEmpty
                      ? null
                      : () async {
                          final uri = Uri(
                            scheme: 'tel',
                            path: shop.phone
                                .replaceAll(RegExp(r'[^0-9+]'), ''),
                          );
                          final ok = await launchUrl(uri);
                          if (!ok && context.mounted) {
                            showAppSnack(
                              context,
                              'Could not open the dialler.',
                            );
                          }
                        },
                  icon: const Icon(Icons.call_outlined),
                  label: const Text('Call shop'),
                ),
              ),
              if (shop.hasLocation) ...[
                const SizedBox(width: 12),
                Expanded(
                  child: OutlinedButton.icon(
                    onPressed: () async {
                      // Opens the device map app with the real saved
                      // coordinates (same pattern as "Call shop" dials).
                      final uri = Uri.parse(
                        'geo:${shop.latitude},${shop.longitude}'
                        '?q=${shop.latitude},${shop.longitude}'
                        '(${Uri.encodeComponent(shop.name)})',
                      );
                      final ok = await launchUrl(
                        uri,
                        mode: LaunchMode.externalApplication,
                      );
                      if (!ok && context.mounted) {
                        showAppSnack(
                          context,
                          'Could not open the map app.',
                        );
                      }
                    },
                    icon: const Icon(Icons.navigation_outlined),
                    label: const Text('Navigate'),
                  ),
                ),
              ],
            ],
          ),
          const SizedBox(height: 16),
          FilledButton.icon(
            onPressed: shop.approved
                ? () => requestStartOrder(context, state, shop)
                : null,
            icon: const Icon(Icons.add_shopping_cart_outlined),
            label: Text(
              shop.approved
                  ? 'Start Visit / New Order'
                  : 'Waiting for manager approval',
            ),
          ),
        ],
      ),
    );
  }
}

/// C4 — Add shop. New shops ALWAYS need manager approval (Q2).
/// Persists through `POST /api/booker/shops` (contract §4.2): the
/// server's real required fields + validation. No "Shop added" until
/// the server confirms; entered data is preserved on failure; a
/// duplicate returns the existing shop instead of creating one.
class AddShopScreen extends StatefulWidget {
  const AddShopScreen({super.key});

  @override
  State<AddShopScreen> createState() => _AddShopScreenState();
}

class _AddShopScreenState extends State<AddShopScreen> {
  final _name = TextEditingController();
  final _phone = TextEditingController();
  final _email = TextEditingController();
  final _address = TextEditingController();
  final _lat = TextEditingController();
  final _lng = TextEditingController();
  String? _nameError;
  String? _phoneError;
  String? _emailError;
  String? _addressError;
  String? _latError;
  String? _lngError;
  String? _formError;
  bool _submitting = false;
  bool _locating = false;
  double? _pinLat;
  double? _pinLng;

  @override
  void dispose() {
    _name.dispose();
    _phone.dispose();
    _email.dispose();
    _address.dispose();
    _lat.dispose();
    _lng.dispose();
    super.dispose();
  }

  double? _parseLatLng(
    TextEditingController controller,
    double min,
    double max,
  ) {
    final text = controller.text.trim();
    if (text.isEmpty) return null;
    final value = double.tryParse(text);
    if (value == null || value < min || value > max) return double.nan;
    return value;
  }

  Future<void> _useCurrentLocation() async {
    setState(() {
      _locating = true;
      _formError = null;
    });
    try {
      final serviceEnabled = await Geolocator.isLocationServiceEnabled();
      if (!serviceEnabled) {
        if (mounted) {
          setState(
            () => _formError =
                'Location is turned off on this phone. Turn it on, or '
                'enter the coordinates manually.',
          );
        }
        return;
      }
      var permission = await Geolocator.checkPermission();
      if (permission == LocationPermission.denied) {
        permission = await Geolocator.requestPermission();
      }
      if (permission == LocationPermission.denied ||
          permission == LocationPermission.deniedForever) {
        if (mounted) {
          setState(
            () => _formError =
                'Location permission was denied. Enter the coordinates '
                'manually, or allow location for this app and try again.',
          );
        }
        return;
      }
      final position = await Geolocator.getCurrentPosition();
      if (!mounted) return;
      setState(() {
        _lat.text = position.latitude.toStringAsFixed(7);
        _lng.text = position.longitude.toStringAsFixed(7);
        _pinLat = position.latitude;
        _pinLng = position.longitude;
      });
    } catch (_) {
      if (mounted) {
        setState(
          () => _formError =
              'Could not read the current location. Enter the coordinates '
              'manually.',
        );
      }
    } finally {
      if (mounted) setState(() => _locating = false);
    }
  }

  Future<void> _submit() async {
    if (_submitting) return;
    var ok = true;
    String? nameError;
    String? latError;
    String? lngError;
    if (_name.text.trim().isEmpty) {
      nameError = 'Shop name is required.';
      ok = false;
    }
    final lat = _parseLatLng(_lat, -90, 90);
    final lng = _parseLatLng(_lng, -180, 180);
    if (lat != null && lat.isNaN) {
      latError = 'Latitude must be between -90 and 90.';
      ok = false;
    }
    if (lng != null && lng.isNaN) {
      lngError = 'Longitude must be between -180 and 180.';
      ok = false;
    }
    setState(() {
      _nameError = nameError;
      _latError = latError;
      _lngError = lngError;
      _phoneError = null;
      _emailError = null;
      _addressError = null;
      _formError = null;
    });
    if (!ok) return;

    setState(() => _submitting = true);
    try {
      final state = AppStateScope.of(context);
      final result = await state.createShop(
        name: _name.text.trim(),
        phone: _phone.text.trim().isEmpty ? null : _phone.text.trim(),
        address:
            _address.text.trim().isEmpty ? null : _address.text.trim(),
        email: _email.text.trim().isEmpty ? null : _email.text.trim(),
        latitude: lat,
        longitude: lng,
      );
      if (!mounted) return;
      if (result.alreadyExists) {
        // Duplicate: the server returned the existing shop. Show it
        // and offer to open it — never create a second record.
        showDialog<void>(
          context: context,
          builder: (context) => AlertDialog(
            title: const Text('Shop already exists'),
            content: Text(
              '"${result.shop.name}" is already on your route'
              '${result.shop.isPending ? ' (pending approval)' : ''}. '
              'Open the existing shop instead of creating a duplicate.',
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.of(context).pop(),
                child: const Text('Keep editing'),
              ),
              FilledButton(
                onPressed: () {
                  Navigator.of(context).pop();
                  context.push('/shops/${result.shop.id}');
                },
                child: const Text('Open shop'),
              ),
            ],
          ),
        );
        return;
      }
      showAppSnack(
        context,
        'Sent for approval — the manager will review this shop',
      );
      context.pop();
    } on BookerHttpFailure catch (e) {
      if (!mounted) return;
      // Server validation errors go next to the field they belong to.
      final errors = e.errors ?? {};
      String? first(String field) {
        final v = errors[field];
        if (v is List && v.isNotEmpty) return v.first.toString();
        if (v is String) return v;
        return null;
      }

      setState(() {
        _nameError = first('name');
        _phoneError = first('phone');
        _emailError = first('email');
        _addressError = first('address');
        _latError = first('latitude');
        _lngError = first('longitude');
        _formError = errors.isEmpty ? e.message : null;
      });
    } catch (_) {
      if (mounted) {
        setState(
          () => _formError =
              'Could not reach the shop computer. Your entries are kept — '
              'try again.',
        );
      }
    } finally {
      if (mounted) setState(() => _submitting = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Add Shop')),
      body: Column(
        children: [
          Expanded(
            child: ListView(
              padding: const EdgeInsets.all(16),
              children: [
                TextField(
                  controller: _name,
                  decoration: InputDecoration(
                    labelText: 'Shop name *',
                    prefixIcon: const Icon(Icons.store_outlined),
                    errorText: _nameError,
                  ),
                ),
                const SizedBox(height: 12),
                TextField(
                  controller: _phone,
                  keyboardType: TextInputType.phone,
                  decoration: InputDecoration(
                    labelText: 'Mobile',
                    prefixIcon: const Icon(Icons.phone_outlined),
                    errorText: _phoneError,
                  ),
                ),
                const SizedBox(height: 12),
                TextField(
                  controller: _email,
                  keyboardType: TextInputType.emailAddress,
                  decoration: InputDecoration(
                    labelText: 'Email (optional)',
                    prefixIcon: const Icon(Icons.email_outlined),
                    errorText: _emailError,
                  ),
                ),
                const SizedBox(height: 12),
                TextField(
                  controller: _address,
                  decoration: InputDecoration(
                    labelText: 'Address',
                    prefixIcon: const Icon(Icons.home_outlined),
                    errorText: _addressError,
                  ),
                ),
                const SizedBox(height: 16),
                Row(
                  children: [
                    Icon(
                      Icons.location_on_outlined,
                      size: 20,
                      color: Theme.of(context).colorScheme.primary,
                    ),
                    const SizedBox(width: 8),
                    Text(
                      'Shop location',
                      style: Theme.of(context).textTheme.titleMedium,
                    ),
                  ],
                ),
                const SizedBox(height: 8),
                Row(
                  children: [
                    Expanded(
                      child: TextField(
                        controller: _lat,
                        keyboardType: const TextInputType.numberWithOptions(
                          signed: true,
                          decimal: true,
                        ),
                        decoration: InputDecoration(
                          labelText: 'Latitude',
                          errorText: _latError,
                        ),
                        onChanged: (_) => _syncPinFromFields(),
                      ),
                    ),
                    const SizedBox(width: 12),
                    Expanded(
                      child: TextField(
                        controller: _lng,
                        keyboardType: const TextInputType.numberWithOptions(
                          signed: true,
                          decimal: true,
                        ),
                        decoration: InputDecoration(
                          labelText: 'Longitude',
                          errorText: _lngError,
                        ),
                        onChanged: (_) => _syncPinFromFields(),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 12),
                OutlinedButton.icon(
                  onPressed: _locating ? null : _useCurrentLocation,
                  icon: const Icon(Icons.my_location_outlined),
                  label: Text(
                    _locating ? 'Reading location…' : 'Use current location',
                  ),
                ),
                // Keyless map picker (Correction 2): OpenStreetMap —
                // no key needed, shown for every user. Tap to move
                // the pin; the coordinates stay in sync with the
                // fields above.
                const SizedBox(height: 12),
                SizedBox(
                  height: 220,
                  child: ClipRRect(
                    borderRadius: BorderRadius.circular(12),
                    child: KarobarMapView(
                      pinnedLat: _pinLat,
                      pinnedLng: _pinLng,
                      initialLat: _pinLat ?? MapConfig.defaultLatitude,
                      initialLng: _pinLng ?? MapConfig.defaultLongitude,
                      initialZoom: _pinLat == null ? 6 : 15,
                      showControls: false,
                      onMapTap: (lat, lng) {
                        setState(() {
                          _pinLat = lat;
                          _pinLng = lng;
                          _lat.text = lat.toStringAsFixed(7);
                          _lng.text = lng.toStringAsFixed(7);
                        });
                      },
                    ),
                  ),
                ),
                const Text(
                  'Tap the map to move the pin. ${MapConfig.attributionText}',
                  style: TextStyle(fontSize: 12),
                ),
                const SizedBox(height: 12),
                const Text(
                  'New shops need manager approval before you can order '
                  'from them. Location is optional — a shop can be added '
                  'without GPS.',
                  style: TextStyle(fontSize: 13),
                ),
                if (_formError != null) ...[
                  const SizedBox(height: 12),
                  Container(
                    padding: const EdgeInsets.all(12),
                    decoration: BoxDecoration(
                      color: Theme.of(context).colorScheme.errorContainer,
                      borderRadius: BorderRadius.circular(12),
                    ),
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Icon(
                          Icons.error_outline,
                          color: Theme.of(context)
                              .colorScheme
                              .onErrorContainer,
                        ),
                        const SizedBox(width: 8),
                        Expanded(
                          child: Text(
                            _formError!,
                            style: TextStyle(
                              color: Theme.of(context)
                                  .colorScheme
                                  .onErrorContainer,
                            ),
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
              ],
            ),
          ),
          // Sticky bottom CTA (v2.3). Gesture-bar safe: the button
          // never hides behind the Android gesture navigation bar
          // (2026-12-05 audit).
          Padding(
            padding: bottomActionPadding(context),
            child: FilledButton.icon(
              onPressed: _submitting ? null : _submit,
              icon: const Icon(Icons.send_outlined),
              label: Text(
                _submitting ? 'Sending…' : 'Submit for approval',
              ),
            ),
          ),
        ],
      ),
    );
  }

  void _syncPinFromFields() {
    final lat = double.tryParse(_lat.text.trim());
    final lng = double.tryParse(_lng.text.trim());
    if (lat != null && lng != null && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) {
      setState(() {
        _pinLat = lat;
        _pinLng = lng;
      });
    }
  }
}

class _ShopVisitCard extends StatefulWidget {
  const _ShopVisitCard({required this.shop, required this.state});

  final Shop shop;
  final AppState state;

  @override
  State<_ShopVisitCard> createState() => _ShopVisitCardState();
}

class _ShopVisitCardState extends State<_ShopVisitCard> {
  bool _busy = false;

  Future<void> _checkIn() async {
    if (_busy) return;
    setState(() => _busy = true);
    try {
      await widget.state.checkInToShop(widget.shop);
      if (mounted) showAppSnack(context, 'Checked in at ${widget.shop.name}');
    } on BookerHttpFailure catch (e) {
      if (mounted) showAppSnack(context, e.message);
    } catch (_) {
      if (mounted) showAppSnack(context, 'Check-in failed.');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _checkOut() async {
    if (_busy) return;
    setState(() => _busy = true);
    try {
      await widget.state.checkOutFromShop(widget.shop);
      if (mounted) showAppSnack(context, 'Checked out from ${widget.shop.name}');
    } on BookerHttpFailure catch (e) {
      if (mounted) showAppSnack(context, e.message);
    } catch (_) {
      if (mounted) showAppSnack(context, 'Check-out failed.');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final customerId = widget.shop.serverId ?? int.tryParse(widget.shop.id);
    final activeVisit =
        customerId == null ? null : widget.state.activeVisitForShop(customerId);
    final latestVisit =
        customerId == null ? null : widget.state.latestVisitForShop(customerId);
    final distanceM = widget.state.distanceToShopMeters(widget.shop);
    final nearShop = widget.state.isNearShop(widget.shop);
    final acc = widget.state.tracking.lastAccuracy;
    final statusLabel =
        latestVisit?.displayStateLabel ?? 'Not visited';

    return Container(
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: Theme.of(context).colorScheme.surfaceContainerHighest,
        borderRadius: BorderRadius.circular(12),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            'Visit status: $statusLabel',
            style: const TextStyle(fontWeight: FontWeight.w600),
          ),
          if (distanceM != null)
            Text(
              'Distance: ${distanceM.round()} m'
              '${acc != null ? ' · GPS ±${acc.round()} m' : ''}',
            ),
          if (nearShop && activeVisit == null)
            Padding(
              padding: const EdgeInsets.only(top: 4),
              child: Text(
                'You appear to be at this shop — tap Check In to record arrival.',
                style: TextStyle(
                  fontSize: 12,
                  color: Theme.of(context).colorScheme.primary,
                ),
              ),
            ),
          const SizedBox(height: 8),
          Row(
            children: [
              if (activeVisit == null)
                Expanded(
                  child: FilledButton.tonalIcon(
                    onPressed: _busy ? null : _checkIn,
                    icon: const Icon(Icons.login),
                    label: Text(_busy ? 'Checking in…' : 'Check In'),
                  ),
                )
              else
                Expanded(
                  child: FilledButton.icon(
                    onPressed: _busy ? null : _checkOut,
                    icon: const Icon(Icons.logout),
                    label: Text(_busy ? 'Checking out…' : 'Check Out'),
                  ),
                ),
            ],
          ),
        ],
      ),
    );
  }
}
