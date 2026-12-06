import 'api_contract.dart';
import 'booker_http.dart';
import '../models.dart';

/// One page of a paginated `/api/booker/` list (contract §4: the
/// existing paginator shape (Laravel-flat: `total`, `last_page`,
/// `current_page`, `per_page` are TOP-LEVEL fields — corrected
/// 2026-12-05 after live verification proved the server never nests
/// them under `meta`; a `meta` map is still accepted as a fallback).
class BookerPage<T> {
  BookerPage({
    required this.items,
    required this.currentPage,
    required this.lastPage,
    required this.perPage,
    required this.total,
    this.extra = const {},
  });

  final List<T> items;
  final int currentPage;
  final int lastPage;
  final int perPage;
  final int total;

  /// Top-level fields beyond `data`/`meta` (e.g. `stock_as_of`,
  /// `catalogue_version`, `customer_id` on the catalogue).
  final Map<String, dynamic> extra;

  bool get hasNextPage => currentPage < lastPage;
}

/// Result of `POST /api/booker/shops` (contract §4.2).
class CreateShopResult {
  CreateShopResult({
    required this.shop,
    required this.created,
    required this.alreadyExists,
    this.approvalId,
    this.approvalStatus,
  });

  /// The server-saved shop record (pending until the manager approves,
  /// unless it already existed on this booker's route).
  final Shop shop;

  /// True only when the server created a new customer + approval row
  /// (HTTP 201). False when the shop already existed.
  final bool created;

  /// True when the server returned the existing shop (HTTP 200):
  /// already on this booker's route, or already pending for this
  /// booker. Open the existing shop instead of creating a duplicate.
  final bool alreadyExists;
  final int? approvalId;
  final String? approvalStatus;
}

/// Thin typed wrapper over [BookerHttpClient] for the Stage 2 phone
/// endpoints (contract §4.2). The device token is read through the
/// pairing layer's public surface — the caller passes
/// `pairing.deviceToken` — never stored here and never logged.
///
/// Every method throws [BookerHttpFailure]: `session_expired` (401)
/// when the token was revoked (the caller signs out and wipes the
/// cache), `validation_failed` (422, with `errors`), `rate_limited`
/// (429), `server_unreachable` (offline/timeout). No method ever falls
/// back to sample data. The transport underneath is the mailbox
/// ([MailboxTransport], Correction 1) in production; the HTTP client
/// it extends is the test fallback, which can additionally throw
/// `server_address_not_set` when its base URL is empty — that code
/// never fires on the mailbox transport.
class BookerApiClient {
  BookerApiClient({
    required this.http,
    required this.deviceToken,
  });

  final BookerHttpClient http;
  final Future<String?> Function() deviceToken;

  bool get isConfigured => http.isConfigured;
  String get baseUrl => http.baseUrl;

  Future<String> _token() async {
    final token = await deviceToken();
    if (token == null || token.isEmpty) {
      throw BookerHttpFailure(
        BookerErrorCodes.sessionExpired,
        'Your session expired. Sign in again to continue.',
        status: 401,
      );
    }
    return token;
  }

  /// `GET /api/booker/sync/state` — version stamps the phone stores
  /// and sends back on the next sync (contract §4.2/§5). Also the
  /// "Test connection" call: success proves the address + token work
  /// and returns the business/booker identity to show.
  Future<SyncStateStamps> fetchSyncState() async {
    final token = await _token();
    return http.fetchSyncState(deviceToken: token);
  }

  /// One catalogue page (contract §4.2). `perPage` is capped at 100 by
  /// the server. `customerId` resolves shop-specific prices — it must
  /// be a shop on this booker's route or the server answers 422.
  Future<BookerPage<Product>> fetchCataloguePage({
    int page = 1,
    int perPage = 100,
    String? search,
    int? categoryId,
    bool? inStock,
    int? customerId,
    String? since,
  }) async {
    final token = await _token();
    final query = <String, String>{
      'page': '$page',
      'per_page': '$perPage',
    };
    if (search != null && search.isNotEmpty) query['search'] = search;
    if (categoryId != null) query['category_id'] = '$categoryId';
    if (inStock == true) query['in_stock'] = '1';
    if (customerId != null) query['customer_id'] = '$customerId';
    if (since != null && since.isNotEmpty) query['since'] = since;
    final body = await http.getJson(
      BookerApi.catalogue,
      token,
      query: query,
    );
    return _parsePage(body, Product.fromJson);
  }

  /// The full catalogue: pages through until `last_page`, in stable
  /// `id ASC` order. Duplicate ids across pages are dropped (kept
  /// first) and reported in [FullPullResult.duplicateIds] — the server
  /// must never return them, so any entry there is a sync anomaly to
  /// surface, not silently merge. [onProgress] fires after each page
  /// with (fetched, total).
  Future<FullPullResult> fetchFullCatalogue({
    int? customerId,
    String? since,
    void Function(int fetched, int total)? onProgress,
  }) async {
    var page = 1;
    var total = 0;
    final seen = <String>{};
    final items = <Product>[];
    final duplicates = <String>[];
    String? stockAsOf;
    String? catalogueVersion;
    while (true) {
      final result = await fetchCataloguePage(
        page: page,
        perPage: 100,
        customerId: customerId,
        since: since,
      );
      total = result.total;
      stockAsOf = result.extra['stock_as_of']?.toString() ?? stockAsOf;
      catalogueVersion =
          result.extra['catalogue_version']?.toString() ?? catalogueVersion;
      for (final product in result.items) {
        if (!seen.add(product.id)) {
          duplicates.add(product.id);
          continue;
        }
        items.add(product);
      }
      onProgress?.call(items.length, total);
      if (!result.hasNextPage) break;
      page = result.currentPage + 1;
      if (page > result.lastPage) break;
    }
    return FullPullResult(
      items: items,
      total: total,
      duplicateIds: duplicates,
      stockAsOf: stockAsOf,
      catalogueVersion: catalogueVersion,
    );
  }

  /// `GET /api/booker/shops` — exactly the booker's assigned shops
  /// plus their own pending requests. Paginated on the server; all
  /// pages are fetched.
  Future<List<Shop>> fetchAllShops() async {
    final token = await _token();
    var page = 1;
    final shops = <Shop>[];
    while (true) {
      final body = await http.getJson(
        BookerApi.shops,
        token,
        query: {'page': '$page', 'per_page': '100'},
      );
      final result = _parsePage(body, Shop.fromJson);
      shops.addAll(result.items);
      if (!result.hasNextPage) break;
      page = result.currentPage + 1;
      if (page > result.lastPage) break;
    }
    return shops;
  }

  /// `GET /api/booker/order-requests` — the booker's own orders,
  /// newest first, all pages (contract §4.2). `?status=` /
  /// `?customer_id=` filter server-side where given.
  Future<List<ServerOrder>> fetchAllOrders({
    String? status,
    int? customerId,
  }) async {
    final token = await _token();
    var page = 1;
    final orders = <ServerOrder>[];
    while (true) {
      final query = <String, String>{
        'page': '$page',
        'per_page': '100',
      };
      if (status != null && status.isNotEmpty) query['status'] = status;
      if (customerId != null) query['customer_id'] = '$customerId';
      final body = await http.getJson(
        BookerApi.orderRequests,
        token,
        query: query,
      );
      final result = _parsePage(body, ServerOrder.fromJson);
      orders.addAll(result.items);
      if (!result.hasNextPage) break;
      page = result.currentPage + 1;
      if (page > result.lastPage) break;
    }
    return orders;
  }

  /// `GET /api/booker/order-requests/:id` — one order + stage
  /// timeline (server timestamps only). Another booker's order → 404.
  Future<ServerOrder> fetchOrder(int id) async {
    final token = await _token();
    final body = await http.getJson(
      '${BookerApi.orderRequests}/$id',
      token,
    );
    return ServerOrder.fromJson(body);
  }

  /// `POST /api/booker/order-requests` (contract §4.2). The phone
  /// sends the draft's persisted `idempotency_key` (phone UUID),
  /// `customer_id`, lines (pack OR unit quantity + `pack_price`
  /// snapshot) and `delivery_note`. The server re-validates and
  /// re-prices: 201 → new order (`alreadySubmitted: false`); 200 →
  /// the same key was already submitted (the original order,
  /// `alreadySubmitted: true` — never a duplicate); 409 with
  /// `price_conflicts` → [BookerHttpFailure] `price_conflict` (no
  /// order created); 422 → validation (e.g. shop not on the route).
  /// `estimated_total` is never sent — the server computes it.
  /// The phone NEVER creates an invoice or deducts stock here.
  Future<SubmitOrderResult> submitOrder({
    required String idempotencyKey,
    required int customerId,
    required List<CartLine> lines,
    String? deliveryNote,
  }) async {
    final token = await _token();
    final body = <String, dynamic>{
      'idempotency_key': idempotencyKey,
      'customer_id': customerId,
      'lines': lines.map((l) => l.toSubmitJson()).toList(),
    };
    final note = deliveryNote?.trim() ?? '';
    if (note.isNotEmpty) body['delivery_note'] = note;
    final (res, decoded) = await http.postJsonStatus(
      BookerApi.orderRequests,
      token,
      body,
    );
    if (res.statusCode == 201 || res.statusCode == 200) {
      return SubmitOrderResult(
        order: ServerOrder.fromJson(decoded),
        alreadySubmitted: res.statusCode == 200 ||
            decoded['already_submitted'] == true,
      );
    }
    throw http.failureForResponse(res);
  }

  /// `PUT /api/booker/order-requests/:id` — edit lines, only while
  /// `received` / `under_review`. Lines are re-validated and
  /// re-priced exactly like a fresh submit (409 on price conflict,
  /// no change). After the desk accepts: 422 "Contact the order
  /// desk" (surfaced honestly, never hidden).
  Future<ServerOrder> editOrder({
    required int id,
    List<CartLine>? lines,
    String? deliveryNote,
  }) async {
    final token = await _token();
    final body = <String, dynamic>{};
    if (lines != null) {
      body['lines'] = lines.map((l) => l.toSubmitJson()).toList();
    }
    if (deliveryNote != null) body['delivery_note'] = deliveryNote;
    final (res, decoded) = await http.putJsonStatus(
      '${BookerApi.orderRequests}/$id',
      token,
      body,
    );
    if (res.statusCode == 200) return ServerOrder.fromJson(decoded);
    throw http.failureForResponse(res);
  }

  /// `POST /api/booker/order-requests/:id/cancel` — same window as
  /// edit. After accept: 422 "Contact the order desk".
  Future<ServerOrder> cancelOrder(int id) async {
    final token = await _token();
    final (res, decoded) = await http.postJsonStatus(
      '${BookerApi.orderRequests}/$id/cancel',
      token,
      {},
    );
    if (res.statusCode == 200) return ServerOrder.fromJson(decoded);
    throw http.failureForResponse(res);
  }

  /// Finds a submitted order by its idempotency key by scanning the
  /// booker's own order list (there is no GET-by-key endpoint). Used
  /// for the outcome-unknown path: after a network failure the phone
  /// checks here FIRST — if the key is found the order exists and
  /// must never be re-submitted; only when the full list has been
  /// scanned and the key is absent may a retry be offered.
  Future<ServerOrder?> findOrderByIdempotencyKey(String key) async {
    final orders = await fetchAllOrders();
    for (final order in orders) {
      if (order.idempotencyKey == key) return order;
    }
    return null;
  }
  Future<List<Map<String, dynamic>>> fetchSchemes() async {
    final token = await _token();
    final body = await http.getJson(BookerApi.schemes, token);
    final data = body['data'];
    if (data is List) {
      return data.whereType<Map<String, dynamic>>().toList();
    }
    return [];
  }

  /// `POST /api/booker/shops` — new-shop request (contract §4.2).
  /// 201 → created (pending approval); 200 → the shop already exists
  /// (on this booker's route, or already pending for this booker) —
  /// returned as [CreateShopResult.alreadyExists] so the UI opens the
  /// existing shop instead of duplicating it. 422 → validation errors
  /// (per-field, in the failure's `errors` map) or "already on another
  /// booker's route".
  Future<CreateShopResult> createShop({
    required String name,
    String? phone,
    String? address,
    String? email,
    double? latitude,
    double? longitude,
  }) async {
    final token = await _token();
    final body = <String, dynamic>{'name': name.trim()};
    if (phone != null && phone.trim().isNotEmpty) {
      body['phone'] = phone.trim();
    }
    if (address != null && address.trim().isNotEmpty) {
      body['address'] = address.trim();
    }
    if (email != null && email.trim().isNotEmpty) {
      body['email'] = email.trim();
    }
    if (latitude != null) body['latitude'] = latitude;
    if (longitude != null) body['longitude'] = longitude;
    final (res, decoded) = await http.postJsonStatus(
      BookerApi.createShop,
      token,
      body,
    );
    if (res.statusCode != 200 && res.statusCode != 201) {
      throw http.failureForResponse(res);
    }
    final shopJson = decoded['shop'];
    if (shopJson is! Map<String, dynamic>) {
      throw BookerHttpFailure(
        BookerErrorCodes.serverError,
        'The shop computer answered without a shop record.',
        status: res.statusCode,
      );
    }
    final approval = decoded['approval'];
    final approvalMap = approval is Map<String, dynamic> ? approval : null;
    return CreateShopResult(
      shop: Shop.fromJson(shopJson),
      created: res.statusCode == 201,
      alreadyExists: res.statusCode == 200,
      approvalId: approvalMap?['id'] is int ? approvalMap!['id'] as int : null,
      approvalStatus: approvalMap?['status']?.toString(),
    );
  }

  // --- Phase 2: Field Force GPS Tracking & Visits ---

  /// `POST /api/booker/tracking/sessions/start`
  /// Returns `(session, reused)` where 200 means an active session was reused.
  Future<({TrackingSession session, bool reused})> startTrackingSession({
    double? latitude,
    double? longitude,
    String? notes,
  }) async {
    final token = await _token();
    final body = <String, dynamic>{};
    if (latitude != null) body['latitude'] = latitude;
    if (longitude != null) body['longitude'] = longitude;
    if (notes != null && notes.trim().isNotEmpty) {
      body['notes'] = notes.trim();
    }
    final (res, decoded) = await http.postJsonStatus(
      BookerApi.trackingSessionsStart,
      token,
      body,
    );
    if (res.statusCode != 200 && res.statusCode != 201) {
      throw http.failureForResponse(res);
    }
    final data = decoded['data'];
    if (data is! Map<String, dynamic>) {
      throw BookerHttpFailure(
        BookerErrorCodes.serverError,
        'The shop computer answered without a tracking session.',
        status: res.statusCode,
      );
    }
    return (
      session: TrackingSession.fromJson(data),
      reused: res.statusCode == 200,
    );
  }

  /// `POST /api/booker/tracking/sessions/heartbeat`
  Future<void> heartbeatTrackingSession(int sessionId) async {
    final token = await _token();
    final (res, _) = await http.postJsonStatus(
      BookerApi.trackingSessionsHeartbeat,
      token,
      {'session_id': sessionId},
    );
    if (res.statusCode != 200) {
      throw http.failureForResponse(res);
    }
  }

  /// `POST /api/booker/tracking/sessions/stop`
  Future<void> stopTrackingSession({
    required int sessionId,
    double? latitude,
    double? longitude,
  }) async {
    final token = await _token();
    final body = <String, dynamic>{'session_id': sessionId};
    if (latitude != null) body['latitude'] = latitude;
    if (longitude != null) body['longitude'] = longitude;
    final (res, _) = await http.postJsonStatus(
      BookerApi.trackingSessionsStop,
      token,
      body,
    );
    if (res.statusCode != 200) {
      throw http.failureForResponse(res);
    }
  }

  /// `POST /api/booker/tracking/points`
  Future<BatchPointSyncResult> submitTrackingPoint(
    TrackingPoint point,
  ) async {
    final token = await _token();
    final (res, decoded) = await http.postJsonStatus(
      BookerApi.trackingPoints,
      token,
      point.toApiJson(),
    );
    if (res.statusCode != 200 && res.statusCode != 201) {
      throw http.failureForResponse(res);
    }
    return BatchPointSyncResult.fromJson(decoded);
  }

  /// `POST /api/booker/tracking/points/batch` (up to 500 points).
  Future<BatchPointSyncResult> submitTrackingPointsBatch({
    required int sessionId,
    required List<TrackingPoint> points,
  }) async {
    final token = await _token();
    final (res, decoded) = await http.postJsonStatus(
      BookerApi.trackingPointsBatch,
      token,
      {
        'session_id': sessionId,
        'points': points.map((p) => p.toApiJson()).toList(),
      },
    );
    if (res.statusCode != 200 && res.statusCode != 201) {
      throw http.failureForResponse(res);
    }
    return BatchPointSyncResult.fromJson(decoded);
  }

  /// `GET /api/booker/tracking/points`
  Future<BookerPage<TrackingPoint>> fetchTrackingPoints({
    required int sessionId,
    int page = 1,
    int perPage = 200,
  }) async {
    final token = await _token();
    final body = await http.getJson(
      BookerApi.trackingPoints,
      token,
      query: {
        'session_id': '$sessionId',
        'page': '$page',
        'per_page': '$perPage',
      },
    );
    return _parsePage(body, TrackingPoint.fromJson);
  }

  /// `GET /api/booker/tracking/territories`
  Future<List<TrackingTerritory>> fetchTrackingTerritories() async {
    final token = await _token();
    final body = await http.getJson(BookerApi.trackingTerritories, token);
    final data = body['data'];
    final list = <TrackingTerritory>[];
    if (data is List) {
      for (final row in data) {
        if (row is Map<String, dynamic>) {
          list.add(TrackingTerritory.fromJson(row));
        }
      }
    }
    return list;
  }

  /// `POST /api/booker/visits/check-in`
  Future<({ShopVisit visit, bool duplicate})> checkInVisit({
    required int customerId,
    int? sessionId,
    required String clientCheckinEventId,
    double? latitude,
    double? longitude,
    double? accuracy,
    String? arrivedAt,
    String? notes,
  }) async {
    final token = await _token();
    final body = <String, dynamic>{
      'customer_id': customerId,
      'client_checkin_event_id': clientCheckinEventId,
      'session_id': ?sessionId,
      'latitude': ?latitude,
      'longitude': ?longitude,
      'accuracy': ?accuracy,
      'arrived_at': ?arrivedAt,
      if (notes != null && notes.trim().isNotEmpty) 'notes': notes.trim(),
    };
    final (res, decoded) = await http.postJsonStatus(
      BookerApi.visitsCheckIn,
      token,
      body,
    );
    if (res.statusCode != 200 &&
        res.statusCode != 201 &&
        res.statusCode != 409) {
      throw http.failureForResponse(res);
    }
    final data = decoded['data'];
    if (data is! Map<String, dynamic>) {
      if (res.statusCode == 409) {
        throw http.failureForResponse(res);
      }
      throw BookerHttpFailure(
        BookerErrorCodes.serverError,
        'The shop computer answered without a visit record.',
        status: res.statusCode,
      );
    }
    return (
      visit: ShopVisit.fromJson(data),
      duplicate: decoded['duplicate'] == true || res.statusCode == 409,
    );
  }

  /// `POST /api/booker/visits/check-out`
  Future<ShopVisit> checkOutVisit({
    int? visitId,
    int? customerId,
    int? orderRequestId,
    double? latitude,
    double? longitude,
    String? departedAt,
    String? notes,
    String? clientCheckoutEventId,
  }) async {
    final token = await _token();
    final body = <String, dynamic>{
      'visit_id': ?visitId,
      'customer_id': ?customerId,
      'order_request_id': ?orderRequestId,
      'latitude': ?latitude,
      'longitude': ?longitude,
      'departed_at': ?departedAt,
      if (notes != null && notes.trim().isNotEmpty) 'notes': notes.trim(),
      'client_checkout_event_id': ?clientCheckoutEventId,
    };
    final (res, decoded) = await http.postJsonStatus(
      BookerApi.visitsCheckOut,
      token,
      body,
    );
    if (res.statusCode != 200 && res.statusCode != 201) {
      throw http.failureForResponse(res);
    }
    final data = decoded['data'];
    if (data is! Map<String, dynamic>) {
      throw BookerHttpFailure(
        BookerErrorCodes.serverError,
        'The shop computer answered without a visit record.',
        status: res.statusCode,
      );
    }
    return ShopVisit.fromJson(data);
  }

  /// `GET /api/booker/visits`
  Future<BookerPage<ShopVisit>> fetchVisits({
    int page = 1,
    int perPage = 25,
  }) async {
    final token = await _token();
    final body = await http.getJson(
      BookerApi.visits,
      token,
      query: {'page': '$page', 'per_page': '$perPage'},
    );
    return _parsePage(body, ShopVisit.fromJson);
  }

  BookerPage<T> _parsePage<T>(
    Map<String, dynamic> body,
    T Function(Map<String, dynamic>) fromJson,
  ) {
    final data = body['data'];
    final items = <T>[];
    if (data is List) {
      for (final row in data) {
        if (row is Map<String, dynamic>) items.add(fromJson(row));
      }
    }
    final meta = body['meta'];
    final metaMap = meta is Map<String, dynamic> ? meta : const {};
    int asInt(dynamic v, int fallback) {
      if (v is int) return v;
      if (v is num) return v.toInt();
      return int.tryParse(v?.toString() ?? '') ?? fallback;
    }
    // Pagination fields are top-level in the server's Laravel paginator;
    // a `meta` map (if present) is only a fallback.
    int pageInt(String key, int fallback) {
      final top = asInt(body[key], -1);
      if (top != -1) return top;
      return asInt(metaMap[key], fallback);
    }

    final extra = Map<String, dynamic>.of(body)..remove('data');
    extra.remove('links');
    extra.remove('meta');
    return BookerPage<T>(
      items: items,
      currentPage: pageInt('current_page', 1),
      lastPage: pageInt('last_page', 1),
      perPage: pageInt('per_page', items.length),
      total: pageInt('total', items.length),
      extra: extra,
    );
  }
}

/// Result of `POST /api/booker/order-requests`.
class SubmitOrderResult {
  SubmitOrderResult({required this.order, required this.alreadySubmitted});

  /// The server order (server reference, status `received`, server
  /// timestamps, server-computed `estimated_total`).
  final ServerOrder order;

  /// True when the same idempotency key was already submitted: the
  /// server returned the ORIGINAL order (HTTP 200) instead of
  /// creating a duplicate.
  final bool alreadySubmitted;
}

/// Result of a full catalogue pull (all pages).
class FullPullResult {
  FullPullResult({
    required this.items,
    required this.total,
    required this.duplicateIds,
    this.stockAsOf,
    this.catalogueVersion,
  });

  final List<Product> items;

  /// Server-reported total (`total` on the last page fetched).
  final int total;

  /// Ids seen on more than one page (must be empty; any entry is a
  /// server anomaly, surfaced by the caller as a partial-sync warning).
  final List<String> duplicateIds;
  final String? stockAsOf;
  final String? catalogueVersion;

  bool get complete => items.length == total && duplicateIds.isEmpty;
}
