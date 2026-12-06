import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:path_provider/path_provider.dart';

import '../models.dart';

/// Local cache for the synced live data (contract §5: the cache is a
/// snapshot, never a second source of truth).
///
/// Choice of store (justified): the app's existing persistence is
/// SharedPreferences (small pairing record) + secure storage (token).
/// No structured cache existed. A 14,203-product catalogue is ~4–5 MB
/// of JSON — far too large for a single SharedPreferences value, and
/// adding sqflite/drift/hive would bring a native database + migrations
/// for what is only ever a whole-file snapshot (full pull, then delta
/// merge, then whole-file rewrite). So the cache is plain JSON files in
/// the app documents directory ([path_provider], already a transitive
/// dependency, now direct). No new database, no migrations, and the
/// files are trivially inspectable/wipable. If a later stage needs
/// per-row queries, this is the seam to replace — the repositories
/// only ever talk to this class.
///
/// Files: `catalogue_cache.json` (one JSON object: meta + products),
/// `shops_cache.json`, `sync_meta.json` (version stamps + last sync).
/// Wiped on disconnect / session expiry (contract §4: after a 401 the
/// app signs out and wipes its cached data).
class SyncStore {
  SyncStore({this.directory, this.directoryProvider});

  final Directory? directory;
  final Future<Directory> Function()? directoryProvider;

  // On Web, dart:io File/Directory and path_provider are unavailable.
  // Keep an in-memory snapshot per store instance so caching never throws
  // MissingPluginException or UnsupportedError in Chrome.
  final Map<String, String> _webCache = {};

  Future<Directory> _dir() async {
    final dir = directory;
    if (dir != null) return dir;
    final provider = directoryProvider;
    if (provider != null) return provider();
    return getApplicationDocumentsDirectory();
  }

  Future<File> _file(String name) async {
    final dir = await _dir();
    return File('${dir.path}/$name');
  }

  Future<void> _writeJson(String name, String content) async {
    if (kIsWeb) {
      _webCache[name] = content;
      return;
    }
    final file = await _file(name);
    await file.writeAsString(content);
  }

  Future<String?> _readJson(String name) async {
    if (kIsWeb) return _webCache[name];
    final file = await _file(name);
    if (!await file.exists()) return null;
    return file.readAsString();
  }

  // --- catalogue ---

  Future<void> saveCatalogue(
    List<Product> products, {
    int? customerId,
    String? stockAsOf,
    String? catalogueVersion,
  }) async {
    await _writeJson(
      'catalogue_cache.json',
      jsonEncode({
        'customer_id': customerId,
        'stock_as_of': stockAsOf,
        'catalogue_version': catalogueVersion,
        'saved_at': DateTime.now().toIso8601String(),
        'products': products.map((p) => p.toJson()).toList(),
      }),
    );
  }

  Future<CachedCatalogue?> loadCatalogue() async {
    try {
      final rawJson = await _readJson('catalogue_cache.json');
      if (rawJson == null) return null;
      final decoded = jsonDecode(rawJson);
      if (decoded is! Map<String, dynamic>) return null;
      final raw = decoded['products'];
      if (raw is! List) return null;
      final products = <Product>[];
      for (final row in raw) {
        if (row is Map<String, dynamic>) products.add(Product.fromJson(row));
      }
      return CachedCatalogue(
        products: products,
        customerId: decoded['customer_id'] is int
            ? decoded['customer_id'] as int
            : null,
        stockAsOf: decoded['stock_as_of']?.toString(),
        catalogueVersion: decoded['catalogue_version']?.toString(),
        savedAt: DateTime.tryParse(decoded['saved_at']?.toString() ?? ''),
      );
    } catch (_) {
      return null;
    }
  }

  // --- shops ---

  Future<void> saveShops(List<Shop> shops) async {
    await _writeJson(
      'shops_cache.json',
      jsonEncode({
        'saved_at': DateTime.now().toIso8601String(),
        'shops': shops.map((s) => s.toJson()).toList(),
      }),
    );
  }

  Future<CachedShops?> loadShops() async {
    try {
      final rawJson = await _readJson('shops_cache.json');
      if (rawJson == null) return null;
      final decoded = jsonDecode(rawJson);
      if (decoded is! Map<String, dynamic>) return null;
      final raw = decoded['shops'];
      if (raw is! List) return null;
      final shops = <Shop>[];
      for (final row in raw) {
        if (row is Map<String, dynamic>) shops.add(Shop.fromJson(row));
      }
      return CachedShops(
        shops: shops,
        savedAt: DateTime.tryParse(decoded['saved_at']?.toString() ?? ''),
      );
    } catch (_) {
      return null;
    }
  }

  // --- drafts (P3) ---

  Future<void> saveDrafts(List<OrderDraft> drafts) async {
    await _writeJson(
      'drafts.json',
      jsonEncode({
        'saved_at': DateTime.now().toIso8601String(),
        'drafts': drafts.map((d) => d.toJson()).toList(),
      }),
    );
  }

  Future<List<OrderDraft>> loadDrafts() async {
    try {
      final rawJson = await _readJson('drafts.json');
      if (rawJson == null) return [];
      final decoded = jsonDecode(rawJson);
      if (decoded is! Map<String, dynamic>) return [];
      final raw = decoded['drafts'];
      if (raw is! List) return [];
      return raw
          .whereType<Map<String, dynamic>>()
          .map(OrderDraft.fromJson)
          .toList();
    } catch (_) {
      return [];
    }
  }

  // --- submitted orders cache (P4) ---

  Future<void> saveOrders(List<ServerOrder> orders) async {
    await _writeJson(
      'orders_cache.json',
      jsonEncode({
        'saved_at': DateTime.now().toIso8601String(),
        'orders': orders.map((o) => o.toJson()).toList(),
      }),
    );
  }

  Future<List<ServerOrder>> loadOrders() async {
    try {
      final rawJson = await _readJson('orders_cache.json');
      if (rawJson == null) return [];
      final decoded = jsonDecode(rawJson);
      if (decoded is! Map<String, dynamic>) return [];
      final raw = decoded['orders'];
      if (raw is! List) return [];
      return raw
          .whereType<Map<String, dynamic>>()
          .map(ServerOrder.fromJson)
          .toList();
    } catch (_) {
      return [];
    }
  }

  // --- sync meta (version stamps) ---

  Future<void> saveMeta(SyncMeta meta) async {
    await _writeJson('sync_meta.json', jsonEncode(meta.toJson()));
  }

  Future<SyncMeta?> loadMeta() async {
    try {
      final rawJson = await _readJson('sync_meta.json');
      if (rawJson == null) return null;
      final decoded = jsonDecode(rawJson);
      if (decoded is! Map<String, dynamic>) return null;
      return SyncMeta.fromJson(decoded);
    } catch (_) {
      return null;
    }
  }

  // --- Phase 2: tracking session, offline GPS queue, territories, visits ---

  Future<void> saveTrackingSession(TrackingSession? session) async {
    if (session == null) {
      if (kIsWeb) {
        _webCache.remove('tracking_session.json');
        return;
      }
      try {
        final file = await _file('tracking_session.json');
        if (await file.exists()) await file.delete();
      } catch (_) {}
      return;
    }
    await _writeJson('tracking_session.json', jsonEncode(session.toJson()));
  }

  Future<TrackingSession?> loadTrackingSession() async {
    try {
      final rawJson = await _readJson('tracking_session.json');
      if (rawJson == null) return null;
      final decoded = jsonDecode(rawJson);
      if (decoded is! Map<String, dynamic>) return null;
      return TrackingSession.fromJson(decoded);
    } catch (_) {
      return null;
    }
  }

  Future<void> saveTrackingQueue(List<TrackingPoint> points) async {
    await _writeJson(
      'tracking_queue.json',
      jsonEncode({
        'saved_at': DateTime.now().toIso8601String(),
        'points': points.map((p) => p.toStorageJson()).toList(),
      }),
    );
  }

  Future<List<TrackingPoint>> loadTrackingQueue() async {
    try {
      final rawJson = await _readJson('tracking_queue.json');
      if (rawJson == null) return [];
      final decoded = jsonDecode(rawJson);
      if (decoded is! Map<String, dynamic>) return [];
      final raw = decoded['points'];
      if (raw is! List) return [];
      return raw
          .whereType<Map<String, dynamic>>()
          .map(TrackingPoint.fromJson)
          .toList();
    } catch (_) {
      return [];
    }
  }

  Future<void> saveTerritories(List<TrackingTerritory> territories) async {
    await _writeJson(
      'territories_cache.json',
      jsonEncode({
        'saved_at': DateTime.now().toIso8601String(),
        'territories': territories.map((t) => t.toJson()).toList(),
      }),
    );
  }

  Future<({List<TrackingTerritory> territories, DateTime? savedAt})?>
      loadTerritories() async {
    try {
      final rawJson = await _readJson('territories_cache.json');
      if (rawJson == null) return null;
      final decoded = jsonDecode(rawJson);
      if (decoded is! Map<String, dynamic>) return null;
      final raw = decoded['territories'];
      if (raw is! List) return null;
      return (
        territories: raw
            .whereType<Map<String, dynamic>>()
            .map(TrackingTerritory.fromJson)
            .toList(),
        savedAt: DateTime.tryParse(decoded['saved_at']?.toString() ?? ''),
      );
    } catch (_) {
      return null;
    }
  }

  Future<void> saveVisits(List<ShopVisit> visits) async {
    await _writeJson(
      'visits_cache.json',
      jsonEncode({
        'saved_at': DateTime.now().toIso8601String(),
        'visits': visits.map((v) => v.toJson()).toList(),
      }),
    );
  }

  Future<List<ShopVisit>> loadVisits() async {
    try {
      final rawJson = await _readJson('visits_cache.json');
      if (rawJson == null) return [];
      final decoded = jsonDecode(rawJson);
      if (decoded is! Map<String, dynamic>) return [];
      final raw = decoded['visits'];
      if (raw is! List) return [];
      return raw
          .whereType<Map<String, dynamic>>()
          .map(ShopVisit.fromJson)
          .toList();
    } catch (_) {
      return [];
    }
  }

  /// Wipes every cached file (disconnect / session expiry).
  Future<void> clearAll() async {
    if (kIsWeb) {
      _webCache.clear();
      return;
    }
    for (final name in [
      'catalogue_cache.json',
      'shops_cache.json',
      'sync_meta.json',
      'drafts.json',
      'orders_cache.json',
      'tracking_session.json',
      'tracking_queue.json',
      'territories_cache.json',
      'visits_cache.json',
    ]) {
      try {
        final file = await _file(name);
        if (await file.exists()) await file.delete();
      } catch (_) {
        // Best-effort wipe; a stale file is re-synced, never trusted.
      }
    }
  }
}

class CachedCatalogue {
  CachedCatalogue({
    required this.products,
    this.customerId,
    this.stockAsOf,
    this.catalogueVersion,
    this.savedAt,
  });

  final List<Product> products;
  final int? customerId;
  final String? stockAsOf;
  final String? catalogueVersion;
  final DateTime? savedAt;
}

class CachedShops {
  CachedShops({required this.shops, this.savedAt});

  final List<Shop> shops;
  final DateTime? savedAt;
}

/// Version stamps from `GET /api/booker/sync/state` (contract §4.2),
/// stored after every successful sync and sent back on the next one
/// (delta `since` comes from the `catalogue_version` max-`updated_at`
/// part, after the `:`).
class SyncMeta {
  SyncMeta({
    this.businessName,
    this.bookerId,
    this.bookerName,
    this.catalogueVersion,
    this.shopsVersion,
    this.schemesVersion,
    this.ordersVersion,
    this.pendingShopsVersion,
    this.stockAsOf,
    this.lastSyncedAt,
  });

  factory SyncMeta.fromJson(Map<String, dynamic> json) => SyncMeta(
        businessName: json['business_name']?.toString(),
        bookerId: json['booker_id'] is int ? json['booker_id'] as int : null,
        bookerName: json['booker_name']?.toString(),
        catalogueVersion: json['catalogue_version']?.toString(),
        shopsVersion: json['shops_version']?.toString(),
        schemesVersion: json['schemes_version']?.toString(),
        ordersVersion: json['orders_version']?.toString(),
        pendingShopsVersion: json['pending_shops_version']?.toString(),
        stockAsOf: json['stock_as_of']?.toString(),
        lastSyncedAt:
            DateTime.tryParse(json['last_synced_at']?.toString() ?? ''),
      );

  final String? businessName;
  final int? bookerId;
  final String? bookerName;
  final String? catalogueVersion;
  final String? shopsVersion;
  final String? schemesVersion;
  final String? ordersVersion;
  final String? pendingShopsVersion;
  final String? stockAsOf;
  final DateTime? lastSyncedAt;

  Map<String, dynamic> toJson() => {
        'business_name': businessName,
        'booker_id': bookerId,
        'booker_name': bookerName,
        'catalogue_version': catalogueVersion,
        'shops_version': shopsVersion,
        'schemes_version': schemesVersion,
        'orders_version': ordersVersion,
        'pending_shops_version': pendingShopsVersion,
        'stock_as_of': stockAsOf,
        'last_synced_at': lastSyncedAt?.toIso8601String(),
      };

  /// The `max updated_at` half of `catalogue_version`
  /// (`"<count>:<max updated_at>"`) — the delta `since` stamp.
  String? get catalogueUpdatedSince {
    final v = catalogueVersion;
    if (v == null) return null;
    final idx = v.indexOf(':');
    if (idx < 0 || idx == v.length - 1) return null;
    final stamp = v.substring(idx + 1);
    return stamp == 'none' ? null : stamp;
  }

  SyncMeta copyWith({
    String? businessName,
    int? bookerId,
    String? bookerName,
    String? catalogueVersion,
    String? shopsVersion,
    String? schemesVersion,
    String? ordersVersion,
    String? pendingShopsVersion,
    String? stockAsOf,
    DateTime? lastSyncedAt,
  }) =>
      SyncMeta(
        businessName: businessName ?? this.businessName,
        bookerId: bookerId ?? this.bookerId,
        bookerName: bookerName ?? this.bookerName,
        catalogueVersion: catalogueVersion ?? this.catalogueVersion,
        shopsVersion: shopsVersion ?? this.shopsVersion,
        schemesVersion: schemesVersion ?? this.schemesVersion,
        ordersVersion: ordersVersion ?? this.ordersVersion,
        pendingShopsVersion:
            pendingShopsVersion ?? this.pendingShopsVersion,
        stockAsOf: stockAsOf ?? this.stockAsOf,
        lastSyncedAt: lastSyncedAt ?? this.lastSyncedAt,
      );
}
