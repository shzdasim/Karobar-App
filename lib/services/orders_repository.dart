import '../models.dart';
import 'booker_api_client.dart';
import 'sync_store.dart';

/// Live orders repository (P4): the booker's own order requests from
/// `GET /api/booker/order-requests` (contract §4.2), cached on disk
/// ([SyncStore] `orders_cache.json`) so the list/detail screens work
/// offline with the last-synced snapshot, labelled as such. No sample
/// orders anywhere — an empty list is an honest empty state.
class OrdersRepository {
  OrdersRepository({required this.api, required this.store});

  final BookerApiClient api;
  final SyncStore store;

  List<ServerOrder> _orders = [];
  DateTime? _lastSyncedAt;

  List<ServerOrder> get orders => List.unmodifiable(_orders);
  DateTime? get lastSyncedAt => _lastSyncedAt;
  bool get hasData => _orders.isNotEmpty;

  ServerOrder? orderByRef(String ref) {
    for (final o in _orders) {
      if (o.reference == ref) return o;
    }
    return null;
  }

  ServerOrder? orderById(int id) {
    for (final o in _orders) {
      if (o.id == id) return o;
    }
    return null;
  }

  Future<bool> loadFromCache() async {
    _orders = await store.loadOrders();
    return _orders.isNotEmpty;
  }

  /// Pulls the booker's own orders (all pages, newest first) and
  /// persists them. Throws [BookerHttpFailure] on failure; the
  /// cached list is left untouched so the UI can still show it.
  Future<List<ServerOrder>> sync({String? status, int? customerId}) async {
    _orders = await api.fetchAllOrders(status: status, customerId: customerId);
    _lastSyncedAt = DateTime.now();
    await store.saveOrders(_orders);
    return orders;
  }

  /// One order from the server; replaces the cached copy (if any).
  Future<ServerOrder> fetchOne(int id) async {
    final order = await api.fetchOrder(id);
    final i = _orders.indexWhere((o) => o.id == id);
    if (i >= 0) {
      _orders[i] = order;
    } else {
      _orders.insert(0, order);
    }
    await store.saveOrders(_orders);
    return order;
  }

  void upsert(ServerOrder order) {
    final i = _orders.indexWhere((o) => o.id == order.id);
    if (i >= 0) {
      _orders[i] = order;
    } else {
      _orders.insert(0, order);
    }
  }

  Future<void> persist() async => store.saveOrders(_orders);

  void clear() {
    _orders = [];
    _lastSyncedAt = null;
  }
}
