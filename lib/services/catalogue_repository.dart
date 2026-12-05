import '../models.dart';
import 'booker_api_client.dart';
import 'sync_store.dart';

/// Stock filter for the catalogue screen.
enum StockFilter { all, inStock, lowStock, outOfStock }

/// Local, indexed search over the synced catalogue — no network per
/// keystroke (prompt §3.5). Matches name, product code, barcode,
/// generic/formula, brand and category (substring, case-insensitive).
class CatalogueRepository {
  CatalogueRepository({
    required this.api,
    required this.store,
  });

  final BookerApiClient api;
  final SyncStore store;

  List<Product> _products = [];
  final Map<String, String> _haystacks = {};

  int? _customerId;
  DateTime? _lastSyncedAt;
  String? _stockAsOf;
  String? _catalogueVersion;
  bool _partialSync = false;
  List<String> _duplicateIds = [];

  List<Product> get products => List.unmodifiable(_products);
  int get count => _products.length;
  int? get customerId => _customerId;
  DateTime? get lastSyncedAt => _lastSyncedAt;
  String? get stockAsOf => _stockAsOf;
  String? get catalogueVersion => _catalogueVersion;

  /// True when the last sync did not finish cleanly (fewer rows than
  /// the server total, or duplicate ids across pages). The UI shows
  /// the partial-sync warning; cached data is still usable.
  bool get partialSync => _partialSync;
  List<String> get duplicateIds => List.unmodifiable(_duplicateIds);
  bool get hasData => _products.isNotEmpty;

  /// Loads the on-disk cache into memory (no network). Returns true
  /// when a cache existed.
  Future<bool> loadFromCache() async {
    final cached = await store.loadCatalogue();
    if (cached == null) return false;
    _replaceAll(
      cached.products,
      customerId: cached.customerId,
      stockAsOf: cached.stockAsOf,
      catalogueVersion: cached.catalogueVersion,
      lastSyncedAt: cached.savedAt,
    );
    return _products.isNotEmpty;
  }

  /// Pull-then-push order (contract §5): the caller pulls
  /// `sync/state` first (see [AppState.syncCatalogueAndShops]) and
  /// this pull runs against fresh stamps.
  ///
  /// Full pull when there is no usable cache for this shop (or
  /// [forceFull] is set); otherwise a delta pull (`since` = the stored
  /// `catalogue_version` max-`updated_at`) that merges changed/added
  /// rows by id. Prices are resolved by the server for [customerId]
  /// (the selected shop); changing shop forces a full re-pull because
  /// the cached prices belong to the previous shop.
  Future<SyncOutcome> sync({
    int? customerId,
    bool forceFull = false,
    void Function(int fetched, int total)? onProgress,
  }) async {
    final useDelta =
        !forceFull && hasData && _customerId == customerId && _catalogueVersion != null;
    if (useDelta) {
      final since = _sinceFromVersion(_catalogueVersion!);
      final result = await api.fetchFullCatalogue(
        customerId: customerId,
        since: since,
        onProgress: onProgress,
      );
      return _mergeDelta(result, customerId: customerId);
    }
    final result = await api.fetchFullCatalogue(
      customerId: customerId,
      onProgress: onProgress,
    );
    _partialSync = !result.complete;
    _duplicateIds = result.duplicateIds;
    _replaceAll(
      result.items,
      customerId: customerId,
      stockAsOf: result.stockAsOf,
      catalogueVersion: result.catalogueVersion,
      lastSyncedAt: DateTime.now(),
    );
    await _persist();
    return SyncOutcome(
      fetched: result.items.length,
      total: result.total,
      partial: _partialSync,
      duplicateIds: result.duplicateIds,
      delta: false,
    );
  }

  Future<SyncOutcome> _mergeDelta(
    FullPullResult result, {
    int? customerId,
  }) async {
    final byId = {for (final p in _products) p.id: p};
    var changed = 0;
    for (final p in result.items) {
      if (!byId.containsKey(p.id)) changed++;
      byId[p.id] = p;
    }
    _partialSync = result.duplicateIds.isNotEmpty;
    _duplicateIds = result.duplicateIds;
    _replaceAll(
      byId.values.toList()..sort((a, b) => (a.serverId ?? 0).compareTo(b.serverId ?? 0)),
      customerId: customerId,
      stockAsOf: result.stockAsOf ?? _stockAsOf,
      catalogueVersion: result.catalogueVersion ?? _catalogueVersion,
      lastSyncedAt: DateTime.now(),
    );
    await _persist();
    return SyncOutcome(
      fetched: changed,
      total: _products.length,
      partial: _partialSync,
      duplicateIds: result.duplicateIds,
      delta: true,
    );
  }

  Future<void> _persist() async {
    await store.saveCatalogue(
      _products,
      customerId: _customerId,
      stockAsOf: _stockAsOf,
      catalogueVersion: _catalogueVersion,
    );
  }

  void _replaceAll(
    List<Product> products, {
    int? customerId,
    String? stockAsOf,
    String? catalogueVersion,
    DateTime? lastSyncedAt,
  }) {
    _products = List.of(products);
    _customerId = customerId;
    _stockAsOf = stockAsOf;
    _catalogueVersion = catalogueVersion;
    _lastSyncedAt = lastSyncedAt;
    _haystacks.clear();
    for (final p in _products) {
      _haystacks[p.id] = [
        p.name,
        p.code,
        p.barcode,
        p.generic,
        p.brand,
        p.category,
      ].join(' ').toLowerCase();
    }
  }

  static String? _sinceFromVersion(String version) {
    final idx = version.indexOf(':');
    if (idx < 0 || idx == version.length - 1) return null;
    final stamp = version.substring(idx + 1);
    return stamp == 'none' ? null : stamp;
  }

  /// Distinct categories present in the synced catalogue, sorted.
  List<({int? id, String name})> get categories {
    final map = <String, ({int? id, String name})>{};
    for (final p in _products) {
      if (p.category.isEmpty) continue;
      map.putIfAbsent(
        p.category,
        () => (id: p.categoryId, name: p.category),
      );
    }
    final list = map.values.toList()
      ..sort((a, b) => a.name.compareTo(b.name));
    return list;
  }

  /// Distinct brands present in the synced catalogue, sorted.
  List<({int? id, String name})> get brands {
    final map = <String, ({int? id, String name})>{};
    for (final p in _products) {
      if (p.brand.isEmpty) continue;
      map.putIfAbsent(p.brand, () => (id: p.brandId, name: p.brand));
    }
    final list = map.values.toList()
      ..sort((a, b) => a.name.compareTo(b.name));
    return list;
  }

  /// Local search + filters + name sort. Never hits the network.
  List<Product> search({
    String query = '',
    String? category,
    String? brand,
    StockFilter stock = StockFilter.all,
    bool sortByName = true,
  }) {
    final q = query.trim().toLowerCase();
    final out = _products.where((p) {
      if (q.isNotEmpty) {
        final hay = _haystacks[p.id] ?? '';
        if (!hay.contains(q)) return false;
      }
      if (category != null && category.isNotEmpty && p.category != category) {
        return false;
      }
      if (brand != null && brand.isNotEmpty && p.brand != brand) return false;
      switch (stock) {
        case StockFilter.all:
          break;
        case StockFilter.inStock:
          if (!p.inStock) return false;
        case StockFilter.lowStock:
          if (p.stockState != StockState.low) return false;
        case StockFilter.outOfStock:
          if (p.stockState != StockState.outOfStock) return false;
      }
      return true;
    }).toList();
    if (sortByName) {
      out.sort((a, b) => a.name.toLowerCase().compareTo(b.name.toLowerCase()));
    }
    return out;
  }

  Product? productById(String id) {
    for (final p in _products) {
      if (p.id == id) return p;
    }
    return null;
  }

  /// Wipes the in-memory catalogue (disconnect / session expiry).
  void clear() {
    _products = [];
    _haystacks.clear();
    _customerId = null;
    _lastSyncedAt = null;
    _stockAsOf = null;
    _catalogueVersion = null;
    _partialSync = false;
    _duplicateIds = [];
  }
}

/// Outcome of one catalogue sync, for the progress / warning UI.
class SyncOutcome {
  SyncOutcome({
    required this.fetched,
    required this.total,
    required this.partial,
    required this.duplicateIds,
    required this.delta,
  });

  /// Full pull: rows fetched. Delta pull: rows changed/added.
  final int fetched;
  final int total;
  final bool partial;
  final List<String> duplicateIds;
  final bool delta;
}
