import '../models.dart';
import 'booker_api_client.dart';
import 'sync_store.dart';

/// Live shops repository: exactly the booker's assigned shops plus
/// their own pending new-shop requests (contract §4.2
/// `GET /api/booker/shops`). The list is the server's answer — never
/// filtered client-side to add shops, and never seeded with samples.
class ShopsRepository {
  ShopsRepository({
    required this.api,
    required this.store,
  });

  final BookerApiClient api;
  final SyncStore store;

  List<Shop> _shops = [];
  DateTime? _lastSyncedAt;

  List<Shop> get shops => List.unmodifiable(_shops);
  DateTime? get lastSyncedAt => _lastSyncedAt;
  bool get hasData => _shops.isNotEmpty;

  List<Shop> get activeShops =>
      _shops.where((s) => s.status == 'active').toList();
  List<Shop> get pendingShops =>
      _shops.where((s) => s.status == 'pending_approval').toList();
  List<Shop> get locatedShops =>
      _shops.where((s) => s.hasLocation).toList();

  /// Loads the on-disk cache into memory (no network).
  Future<bool> loadFromCache() async {
    final cached = await store.loadShops();
    if (cached == null) return false;
    _shops = List.of(cached.shops);
    _lastSyncedAt = cached.savedAt;
    return _shops.isNotEmpty;
  }

  /// Pulls the assigned shops from the server and persists them.
  Future<List<Shop>> sync() async {
    _shops = await api.fetchAllShops();
    _lastSyncedAt = DateTime.now();
    await store.saveShops(_shops);
    return shops;
  }

  Shop? shopById(String id) {
    for (final s in _shops) {
      if (s.id == id) return s;
    }
    return null;
  }

  /// Local search over the synced shops (name / phone / address).
  List<Shop> search(String query) {
    final q = query.trim().toLowerCase();
    if (q.isEmpty) return shops;
    return _shops.where((s) {
      return s.name.toLowerCase().contains(q) ||
          s.phone.toLowerCase().contains(q) ||
          s.area.toLowerCase().contains(q);
    }).toList();
  }

  /// Creates a new shop on the server (contract §4.2
  /// `POST /api/booker/shops`) and refreshes the list so the new
  /// shop appears. The returned [CreateShopResult] tells the UI
  /// whether the shop was created (pending approval) or already
  /// existed (open the existing shop). Nothing is reported as added
  /// until the server confirms it.
  Future<CreateShopResult> createShop({
    required String name,
    String? phone,
    String? address,
    String? email,
    double? latitude,
    double? longitude,
  }) async {
    final result = await api.createShop(
      name: name,
      phone: phone,
      address: address,
      email: email,
      latitude: latitude,
      longitude: longitude,
    );
    await sync();
    return result;
  }

  /// Wipes the in-memory shops (disconnect / session expiry).
  void clear() {
    _shops = [];
    _lastSyncedAt = null;
  }
}
