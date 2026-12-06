import 'dart:async';

import 'package:geolocator/geolocator.dart';
import 'package:material_ui/material_ui.dart';
import 'package:uuid/uuid.dart';
import '../config/map_config.dart';
import '../models.dart';
import '../services/api_contract.dart';
import '../services/booker_api_client.dart';
import '../services/booker_http.dart';
import '../services/catalogue_repository.dart';
import '../services/mailbox_service.dart';
import '../services/mailbox_transport.dart';
import '../services/orders_repository.dart';
import '../services/pairing_service.dart';
import '../services/shops_repository.dart';
import '../services/sync_service.dart';
import '../services/sync_store.dart';
import '../services/tracking_service.dart';

/// App-wide mutable state.
///
/// Live data (P1+P2): catalogue + shops come from the server through
/// [BookerApiClient] / [CatalogueRepository] / [ShopsRepository] with a
/// file cache ([SyncStore]). They start EMPTY — no sample shops or
/// products are ever seeded. Orders (P3+P4) are the same: drafts are
/// local [OrderDraft]s persisted in `drafts.json`; submitted orders
/// are [ServerOrder]s from `GET /api/booker/order-requests` cached in
/// `orders_cache.json`. Nothing in this file fabricates an order
/// reference, a status, or a price — the server is the only source.
///
/// Provided at the root via [AppStateScope].
class AppState extends ChangeNotifier {
  /// Builds the state with one shared [MailboxService]; callers that pass
  /// their own services (main, tests) keep a single mailbox instance.
  /// The default transport is the mailbox ([MailboxTransport],
  /// Correction 1) — no server address anywhere. Callers that pass
  /// their own [bookerHttp] (tests driving the HTTP fallback) keep
  /// exactly that client; the pairing service then holds it too.
  factory AppState({
    MailboxService? mailbox,
    PairingService? pairing,
    SyncService? sync,
    BookerHttpClient? bookerHttp,
    SyncStore? syncStore,
    bool initiallyPaired = false,
  }) {
    final m = mailbox ?? MailboxService();
    // The transport and the pairing service reference each other: the
    // transport reads the token/device id through the pairing layer,
    // and pairing holds the transport for PIN/disconnect. The late
    // variable is how they are wired without changing the locked
    // pairing files (the callbacks only run after construction).
    late final PairingService p;
    final http = bookerHttp ??
        MailboxTransport(
          mailbox: m,
          deviceToken: () => p.deviceToken(),
          deviceId: () => p.deviceId(),
        );
    p = pairing ?? PairingService(mailbox: m, bookerHttp: http);
    final s = sync ??
        SyncService(mailbox: m, pairing: p, bookerHttp: http);
    final store = syncStore ?? SyncStore();
    final api = BookerApiClient(
      http: http,
      deviceToken: () => p.deviceToken(),
    );
    return AppState._(
      mailbox: m,
      pairing: p,
      sync: s,
      bookerHttp: http,
      apiClient: api,
      catalogueRepo: CatalogueRepository(api: api, store: store),
      shopsRepo: ShopsRepository(api: api, store: store),
      ordersRepo: OrdersRepository(api: api, store: store),
      syncStore: store,
      initiallyPaired: initiallyPaired,
    );
  }

  AppState._({
    required this.mailbox,
    required this.pairing,
    required this.sync,
    required this.bookerHttp,
    required this.apiClient,
    required this.catalogueRepo,
    required this.shopsRepo,
    required this.ordersRepo,
    required this.syncStore,
    bool initiallyPaired = false,
  }) : paired = initiallyPaired {
    tracking = TrackingService(
      api: apiClient,
      store: syncStore,
      onStateChanged: notifyListeners,
      onSessionRevoked: handleSessionExpired,
    );
  }

  late final TrackingService tracking;
  final MailboxService mailbox;
  final PairingService pairing;
  final SyncService sync;

  /// The shared transport client (one instance: the locked pairing
  /// service holds the same reference, so PIN/sync/disconnect all go
  /// through the mailbox). Correction 1: this is a
  /// [MailboxTransport] in production — no server address anywhere.
  final BookerHttpClient bookerHttp;

  /// Typed client for the Stage 2 phone endpoints.
  final BookerApiClient apiClient;
  final CatalogueRepository catalogueRepo;
  final ShopsRepository shopsRepo;
  final OrdersRepository ordersRepo;
  final SyncStore syncStore;

  /// Last `sync/state` stamps (contract §4.2), stored after every
  /// successful sync and sent back on the next one.
  SyncMeta? syncMeta;

  bool paired;
  String? pin;
  ThemeMode themeMode = ThemeMode.system;

  Shop? currentShop;
  final List<CartLine> cartLines = [];
  String orderNote = '';

  /// Live assigned shops only — starts empty, filled by [syncShops]
  /// or [loadCachedData]. Never seeded with samples.
  final List<Shop> shops = [];

  // --- Phase 2: Field Force Territories & Visits ---
  final List<TrackingTerritory> _territories = [];
  List<TrackingTerritory> get territories => List.unmodifiable(_territories);
  DateTime? territoriesSyncedAt;

  final List<ShopVisit> _visits = [];
  List<ShopVisit> get visits => List.unmodifiable(_visits);

  static bool _isSameUtcOrLocalDay(String isoOrSql) {
    final normalized = isoOrSql.contains('T')
        ? isoOrSql
        : isoOrSql.replaceFirst(' ', 'T');
    final parsed = DateTime.tryParse(normalized);
    if (parsed == null) return false;
    final local = parsed.toLocal();
    final now = DateTime.now();
    return local.year == now.year &&
        local.month == now.month &&
        local.day == now.day;
  }

  Set<String> get todayVisitedShopIds => _visits
      .where((v) => _isSameUtcOrLocalDay(v.arrivedAt))
      .map((v) => v.customerId.toString())
      .toSet();

  int get todayVisitedCount => todayVisitedShopIds.length;

  int get todayOrdersCount => orders
      .where((o) =>
          o.createdAt != null && _isSameUtcOrLocalDay(o.createdAt!))
      .length;

  ShopVisit? activeVisitForShop(int customerId) {
    for (final v in _visits) {
      if (v.customerId == customerId && v.isCheckedIn) return v;
    }
    return null;
  }

  ShopVisit? latestVisitForShop(int customerId) {
    for (final v in _visits) {
      if (v.customerId == customerId) return v;
    }
    return null;
  }

  double? distanceToShopMeters(Shop shop) {
    final pos = tracking.lastPosition;
    if (pos == null || !shop.hasLocation) return null;
    return Geolocator.distanceBetween(
      pos.latitude,
      pos.longitude,
      shop.latitude!,
      shop.longitude!,
    );
  }

  bool isNearShop(Shop shop) {
    final d = distanceToShopMeters(shop);
    return d != null && d <= MapConfig.defaultGeofenceMeters;
  }

  /// Submitted orders — the server's own orders only
  /// (`GET /api/booker/order-requests`), cached on disk. Starts
  /// empty; an empty list is an honest empty state, never sample
  /// history.
  List<ServerOrder> get orders => ordersRepo.orders;

  /// Local drafts ([OrderDraft]), persisted in `drafts.json`.
  /// The cart IS the working draft: every cart mutation upserts the
  /// draft for [currentShop] (see [_saveCurrentDraft]).
  final List<OrderDraft> _drafts = [];
  List<OrderDraft> get drafts => List.unmodifiable(_drafts);

  /// The working draft's stable local id + idempotency key. The key
  /// is generated when the draft is created and persisted BEFORE
  /// sending — a retry reuses it, so the server can never create a
  /// duplicate order from it.
  String? _currentDraftId;
  String _currentIdempotencyKey = '';

  /// --- P5 offline / queue state ---
  ///
  /// `isOffline` is derived from real HTTP outcomes only — it is set
  /// when a sync/submit fails with `server_unreachable` (offline or
  /// timeout) and cleared by any successful server call. There is no
  /// separate connectivity watcher (no `connectivity_plus`): the
  /// banner and the Sync Center read this flag, so "offline" is never
  /// claimed without a failed call behind it, and never claimed while
  /// calls succeed. It is NOT persisted — on a cold start the app
  /// assumes nothing until the first call succeeds or fails.
  bool _offline = false;
  bool get isOffline => _offline;

  /// Last failed sync/submit (plain-language message + time), for the
  /// Sync Center's "Failed syncs" row. Cleared on the next success.
  String? lastSyncError;
  DateTime? lastSyncErrorAt;

  /// Price conflicts recorded by a queued push (409): the draft is
  /// kept with its old snapshots and the conflict is shown in the
  /// Sync Center for the booker to review — never silently rewritten.
  List<PriceConflict> lastPriceConflicts = [];

  /// Orders the desk rejected, for the Sync Center's conflict view.
  List<ServerOrder> get rejectedOrders =>
      orders.where((o) => o.isRejected).toList();

  bool get hasFailedSync => lastSyncError != null;

  void _markOnline() {
    _offline = false;
    lastSyncError = null;
    lastSyncErrorAt = null;
  }

  void _markOffline(BookerHttpFailure e) {
    if (e.code == BookerErrorCodes.serverUnreachable) {
      _offline = true;
      lastSyncError = e.message;
      lastSyncErrorAt = DateTime.now();
    }
  }

  /// A failed sync/submit that was NOT a reachability failure still
  /// records the error for the Sync Center (without claiming offline).
  void _recordSyncFailure(BookerHttpFailure e) {
    lastSyncError = e.message;
    lastSyncErrorAt = DateTime.now();
  }

  String get currentIdempotencyKey => _currentIdempotencyKey;

  int get draftCount => _drafts.length;
  int get submittedCount => orders.length;
  int get waitingToSyncCount =>
      _drafts.where((d) => d.waitingToSync).length;

  // --- Cart ---

  double get cartTotal => cartLines.fold(0.0, (s, l) => s + l.lineTotal);
  int get cartLineCount => cartLines.length;
  int get cartPackCount => cartLines.fold(
      0, (s, l) => s + (l.unit == UnitKind.pack ? l.qty : 0));
  int get cartUnitCount => cartLines.fold(
      0, (s, l) => s + (l.unit == UnitKind.unit ? l.qty : 0));
  bool get cartHasOverStockWarning =>
      cartLines.any((l) => l.needsStockConfirmation);

  /// True when switching to [shop] would move a non-empty cart to a
  /// different shop: the caller must ask save-as-draft / discard /
  /// cancel first — never silently transfer the cart.
  bool shopSwitchNeedsGuard(Shop shop) =>
      currentShop != null &&
      currentShop!.id != shop.id &&
      cartLines.isNotEmpty;

  /// Confirmed shop switch (the guard dialog already ran):
  /// the old cart is gone (saved as a draft or discarded by the
  /// caller), so this only sets the new shop and resets the working
  /// draft identity.
  void startOrderFor(Shop shop) {
    if (currentShop?.id != shop.id) {
      cartLines.clear();
      orderNote = '';
      _currentDraftId = null;
      _currentIdempotencyKey = '';
    }
    currentShop = shop;
    notifyListeners();
  }

  /// Save the current cart as a draft, then switch to [shop].
  Future<void> saveDraftAndSwitch(Shop shop) async {
    await _persistCurrentDraft();
    cartLines.clear();
    orderNote = '';
    _currentDraftId = null;
    _currentIdempotencyKey = '';
    currentShop = shop;
    notifyListeners();
  }

  /// Draft persistence must never break ordering (and in plain
  /// unit tests the default [SyncStore] has no platform binding):
  /// failures are swallowed — the in-memory cart/drafts are still
  /// the working state for this session.
  Future<void> _saveDraftsQuietly() async {
    try {
      await syncStore.saveDrafts(_drafts);
    } catch (_) {
      // See above.
    }
  }

  /// Discard the current cart (no draft saved), then switch to [shop].
  /// The working draft is removed from the saved drafts too.
  void discardAndSwitch(Shop shop) {
    if (_currentDraftId != null) {
      _drafts.removeWhere((d) => d.id == _currentDraftId);
      unawaited(_saveDraftsQuietly());
    }
    cartLines.clear();
    orderNote = '';
    _currentDraftId = null;
    _currentIdempotencyKey = '';
    currentShop = shop;
    notifyListeners();
  }

  /// Adds qty of [product] in [unit]; merges with an existing line of the
  /// same product + unit. Over-stock is kept as requested (Q4).
  /// The caller must have run the shop-switch guard: [product] belongs
  /// to the catalogue of [currentShop] (or the cart is empty / same
  /// shop). The draft is persisted after every mutation.
  void addToCart(Product product, UnitKind unit, int qty) {
    if (qty <= 0) return;
    _ensureDraftIdentity();
    for (final line in cartLines) {
      if (line.product.id == product.id && line.unit == unit) {
        line.qty += qty;
        _saveCurrentDraft();
        notifyListeners();
        return;
      }
    }
    cartLines.add(CartLine(product: product, unit: unit, qty: qty));
    _saveCurrentDraft();
    notifyListeners();
  }

  void setLineQty(CartLine line, int qty) {
    if (qty <= 0) {
      cartLines.remove(line);
    } else {
      line.qty = qty;
    }
    _saveCurrentDraft();
    notifyListeners();
  }

  void removeLine(CartLine line) {
    cartLines.remove(line);
    _saveCurrentDraft();
    notifyListeners();
  }

  void clearCart() {
    cartLines.clear();
    orderNote = '';
    _saveCurrentDraft();
    notifyListeners();
  }

  void setOrderNote(String value) {
    orderNote = value;
    _saveCurrentDraft();
  }

  void _ensureDraftIdentity() {
    _currentDraftId ??= const Uuid().v4();
    if (_currentIdempotencyKey.isEmpty) {
      _currentIdempotencyKey = const Uuid().v4();
    }
  }

  void _saveCurrentDraft() {
    unawaited(_persistCurrentDraft());
  }

  /// Persists the working draft (or deletes it when the cart is
  /// empty / has no shop). Fire-and-forget from sync cart methods;
  /// awaited by [saveDraftAndSwitch] and the submit flow.
  Future<void> _persistCurrentDraft() async {
    try {
      final shop = currentShop;
      if (shop == null || cartLines.isEmpty) {
        if (_currentDraftId != null) {
          _drafts.removeWhere((d) => d.id == _currentDraftId);
          _currentDraftId = null;
          _currentIdempotencyKey = '';
          await _saveDraftsQuietly();
        }
        return;
      }
      _ensureDraftIdentity();
      final now = DateTime.now();
      final existing = _drafts.indexWhere((d) => d.id == _currentDraftId);
      final draft = OrderDraft(
        id: _currentDraftId!,
        shopId: shop.serverId ?? int.tryParse(shop.id) ?? 0,
        shopName: shop.name,
        lines: cartLines.map((l) => l.copy()).toList(),
        idempotencyKey: _currentIdempotencyKey,
        createdAt: existing >= 0
            ? _drafts[existing].createdAt
            : now,
        updatedAt: now,
        deliveryNote: orderNote,
        waitingToSync:
            existing >= 0 ? _drafts[existing].waitingToSync : false,
        lastError: existing >= 0 ? _drafts[existing].lastError : null,
      );
      if (existing >= 0) {
        _drafts[existing] = draft;
      } else {
        _drafts.insert(0, draft);
      }
      await _saveDraftsQuietly();
    } catch (_) {
      // Draft persistence must never break ordering; the in-memory
      // cart is still the working draft for this session.
    }
  }

  /// Loads a saved draft into the cart. Live catalogue products win
  /// where they exist (fresh price/stock); otherwise the draft's
  /// snapshot product is kept (stock unknown — never invented).
  void loadDraft(OrderDraft draft) {
    Shop? shop = shopsRepo.shopById('${draft.shopId}');
    if (shop == null) {
      for (final s in shops) {
        if (s.name == draft.shopName) {
          shop = s;
          break;
        }
      }
    }
    // Offline fallback: the shop is not synced on this phone, but
    // the draft still names it — build the minimal shop record from
    // the draft so the cart has a shop context. The next sync
    // replaces it with the server record.
    shop ??= Shop(
      id: '${draft.shopId}',
      serverId: draft.shopId,
      name: draft.shopName,
      owner: '',
      phone: '',
      area: '',
      distanceKm: 0,
      lastOrder: null,
      approved: true,
      status: 'active',
    );
    currentShop = shop;
    cartLines
      ..clear()
      ..addAll(draft.lines.map((l) {
        final live = catalogueRepo.productById(l.product.id);
        return live == null ? l.copy() : CartLine(product: live, unit: l.unit, qty: l.qty);
      }));
    orderNote = draft.deliveryNote;
    _currentDraftId = draft.id;
    _currentIdempotencyKey = draft.idempotencyKey;
    notifyListeners();
  }

  /// Deletes a saved draft (does not touch the working cart unless
  /// it IS the working draft).
  Future<void> deleteDraft(String draftId) async {
    _drafts.removeWhere((d) => d.id == draftId);
    if (_currentDraftId == draftId) {
      _currentDraftId = null;
      _currentIdempotencyKey = '';
    }
    await _saveDraftsQuietly();
    notifyListeners();
  }

  /// Marks the working draft "Saved on this phone — waiting to sync"
  /// (only when the server was never reached — never a success
  /// checkmark). Used when the booker explicitly queues an order
  /// while offline instead of submitting it.
  Future<void> queueCurrentDraft() async {
    if (currentShop == null || cartLines.isEmpty) return;
    await _persistCurrentDraft();
    final i = _drafts.indexWhere((d) => d.id == _currentDraftId);
    if (i >= 0) {
      _drafts[i] = _drafts[i].copyWith(
        waitingToSync: true,
        clearLastError: true,
      );
      await _saveDraftsQuietly();
    }
    notifyListeners();
  }

  /// Submits ONE queued draft with its own persisted idempotency key
  /// (never a fresh key — a retry reuses the key, so the server can
  /// never create a duplicate from it). Returns the server order on
  /// success (the draft is removed and the order cached); on failure
  /// the draft STAYS queued with its error recorded on the draft
  /// (`lastError`, persisted in `drafts.json`) — nothing is silently
  /// dropped. A reachability failure stops the queue (later drafts
  /// are not attempted until the connection is back).
  Future<ServerOrder?> pushQueuedDraft(OrderDraft draft) async {
    try {
      final result = await apiClient.submitOrder(
        idempotencyKey: draft.idempotencyKey,
        customerId: draft.shopId,
        lines: List.of(draft.lines),
        deliveryNote: draft.deliveryNote,
      );
      ordersRepo.upsert(result.order);
      await ordersRepo.persist();
      _drafts.removeWhere((d) => d.id == draft.id);
      if (_currentDraftId == draft.id) {
        _currentDraftId = null;
        _currentIdempotencyKey = '';
      }
      await _saveDraftsQuietly();
      _markOnline();
      notifyListeners();
      return result.order;
    } on BookerHttpFailure catch (e) {
      if (e.code == BookerErrorCodes.priceConflict) {
        lastPriceConflicts = e.priceConflicts ?? const [];
        _setDraftError(
          draft.id,
          'Prices changed since you synced — review the new prices '
          'before sending. No order was created.',
        );
      } else if (e.code == BookerErrorCodes.serverUnreachable) {
        _markOffline(e);
        _setDraftError(draft.id, e.message);
      } else {
        _recordSyncFailure(e);
        _setDraftError(draft.id, e.message);
      }
      await _saveDraftsQuietly();
      notifyListeners();
      return null;
    }
  }

  void _setDraftError(String draftId, String message) {
    final i = _drafts.indexWhere((d) => d.id == draftId);
    if (i >= 0) _drafts[i] = _drafts[i].copyWith(lastError: message);
  }

  /// Pushes every queued draft (oldest first), in pull-then-push
  /// order — the caller pulls `sync/state` first (see [syncAll]).
  /// Returns (pushed, stillQueued). Stops at the first reachability
  /// failure so a dead connection is not hammered.
  Future<({int pushed, int stillQueued})> pushQueuedOrders() async {
    var pushed = 0;
    final queued = _drafts.where((d) => d.waitingToSync).toList();
    for (final draft in queued) {
      final order = await pushQueuedDraft(draft);
      if (order == null) {
        if (_offline) break;
        continue;
      }
      pushed++;
    }
    return (
      pushed: pushed,
      stillQueued: _drafts.where((d) => d.waitingToSync).length,
    );
  }

  /// Full sync in the contract §5 pull-then-push order:
  /// 1. pull `sync/state` (fresh stamps, proves the connection);
  /// 2. push queued orders (each with its persisted key);
  /// 3. pull shops + catalogue (delta when possible) and orders.
  /// Throws [BookerHttpFailure] when step 1 fails — the queue is
  /// untouched in that case (nothing is pushed against stale stamps).
  Future<SyncAllResult> syncAll() async {
    SyncStateStamps stamps;
    try {
      stamps = await apiClient.fetchSyncState();
    } on BookerHttpFailure catch (e) {
      _markOffline(e);
      _recordSyncFailure(e);
      rethrow;
    }
    _markOnline();
    syncMeta = SyncMeta(
      businessName: stamps.businessName,
      bookerId: stamps.bookerId,
      bookerName: stamps.bookerName,
      catalogueVersion: stamps.catalogueVersion,
      shopsVersion: stamps.shopsVersion,
      schemesVersion: stamps.schemesVersion,
      stockAsOf: stamps.stockAsOf,
      lastSyncedAt: DateTime.now(),
    );
    await syncStore.saveMeta(syncMeta!);
    final pushed = await pushQueuedOrders();
    final catalogue =
        await syncCatalogueAndShops(preFetchedStamps: stamps);
    List<ServerOrder> pulledOrders = const [];
    try {
      pulledOrders = await refreshOrders();
    } on BookerHttpFailure catch (e) {
      _markOffline(e);
      _recordSyncFailure(e);
    }
    return SyncAllResult(
      pushed: pushed.pushed,
      stillQueued: pushed.stillQueued,
      catalogueFetched: catalogue.fetched,
      catalogueTotal: catalogue.total,
      cataloguePartial: catalogue.partial,
      ordersPulled: pulledOrders.length,
    );
  }

  /// After a catalogue/shops pull, checks every saved draft against
  /// the fresh data (contract §8.4 — never silently change requested
  /// quantities): a line whose product is no longer in the catalogue
  /// (disabled/deleted on the server — the API reports no deletions,
  /// so absence from the pull is the signal), a shop that left the
  /// booker's route, or a shop now pending approval gets a
  /// `lastError` on the draft asking for review. Quantities are
  /// never altered. Returns the drafts that gained a warning.
  Future<List<OrderDraft>> validateDraftsAgainstCatalogue() async {
    final warned = <OrderDraft>[];
    for (var i = 0; i < _drafts.length; i++) {
      final draft = _drafts[i];
      String? warning;
      final shop = shopsRepo.shopById('${draft.shopId}');
      if (shop == null) {
        warning =
            'Shop "${draft.shopName}" is no longer on your route — '
            'review this draft before sending.';
      } else if (!shop.approved) {
        warning =
            'Shop "${draft.shopName}" is still waiting for manager '
            'approval — this order cannot be sent yet.';
      }
      warning ??= () {
        for (final line in draft.lines) {
          if (catalogueRepo.productById(line.product.id) == null) {
            return 'Product "${line.product.name}" is no longer '
                'available from the shop — review this draft before '
                'sending. The requested quantity was not changed.';
          }
        }
        return null;
      }();
      if (warning != null && draft.lastError != warning) {
        _drafts[i] = draft.copyWith(lastError: warning);
        warned.add(_drafts[i]);
      } else if (warning == null &&
          draft.lastError != null &&
          (draft.lastError!.startsWith('Product "') ||
              draft.lastError!.startsWith('Shop "'))) {
        // The earlier warning no longer applies — clear it.
        _drafts[i] = draft.copyWith(clearLastError: true);
      }
    }
    if (warned.isNotEmpty) await _saveDraftsQuietly();
    return warned;
  }

  /// One-tap reorder: copies a submitted order's lines into a new
  /// draft cart for that order's shop. Live catalogue products win
  /// where they exist (fresh price/stock).
  void reorder(ServerOrder order) {
    final shop = shopsRepo.shopById('${order.customerId}');
    if (shop != null) currentShop = shop;
    cartLines
      ..clear()
      ..addAll(order.lines.map((l) {
        final live = catalogueRepo.productById('${l.productId}');
        return live == null ? l.toCartLine() : CartLine(product: live, unit: l.unit, qty: l.qty);
      }));
    orderNote = order.deliveryNote ?? '';
    _currentDraftId = null;
    _currentIdempotencyKey = '';
    _ensureDraftIdentity();
    _saveCurrentDraft();
    notifyListeners();
  }

  // --- Submit / edit / cancel / tracking (P3+P4) ---

  /// Submits the working cart as an order request (contract §4.2
  /// `POST /api/booker/order-requests`). The draft's idempotency key
  /// is persisted BEFORE sending; submit is disabled while in
  /// progress (the UI guards that — see [SubmitOutcomeKind]).
  ///
  /// Outcomes (prompt §6.11), exactly:
  /// - `submitted` — server acknowledged (reference + status +
  ///   timestamp); the draft is removed and the cart cleared.
  /// - `alreadySubmitted` — the same key was already submitted; the
  ///   server returned the original order (no duplicate).
  /// - `priceConflict` — the server's price moved; NO order was
  ///   created. The draft is preserved with its old snapshots; the
  ///   booker decides via [confirmPricesAndResubmit].
  /// - `failed` — the server rejected it (422 etc.) or the transport
  ///   was never configured; the draft is preserved.
  /// - `unknown` — the network failed after the server may have
  ///   received it. The draft is preserved and NO second submit is
  ///   offered until [checkSubmissionStatus] confirms the original
  ///   does not exist.
  Future<SubmitOutcome> submitCurrentOrder() async {
    final shop = currentShop;
    final shopId = shop?.serverId ?? int.tryParse(shop?.id ?? '');
    if (shop == null || shopId == null || cartLines.isEmpty) {
      return SubmitOutcome.failed(
        'Choose a shop and add at least one product before submitting.',
      );
    }
    if (!shop.approved) {
      return SubmitOutcome.failed(
        'This shop is still waiting for manager approval — you cannot '
        'order from it yet.',
      );
    }
    await _persistCurrentDraft();
    _ensureDraftIdentity();
    try {
      final result = await apiClient.submitOrder(
        idempotencyKey: _currentIdempotencyKey,
        customerId: shopId,
        lines: List.of(cartLines),
        deliveryNote: orderNote,
      );
      _markOnline();
      ordersRepo.upsert(result.order);
      await ordersRepo.persist();
      final activeVisit = activeVisitForShop(shopId);
      if (activeVisit != null) {
        final idx = _visits.indexWhere((v) => v.id == activeVisit.id);
        if (idx >= 0) {
          _visits[idx] = _visits[idx].copyWith(
            orderRequestId: result.order.id,
          );
          await syncStore.saveVisits(_visits);
        }
      }
      await _removeCurrentDraft();
      cartLines.clear();
      orderNote = '';
      notifyListeners();
      return result.alreadySubmitted
          ? SubmitOutcome.alreadySubmitted(result.order)
          : SubmitOutcome.submitted(result.order);
    } on BookerHttpFailure catch (e) {
      if (e.code == BookerErrorCodes.priceConflict) {
        lastPriceConflicts = e.priceConflicts ?? const [];
        return SubmitOutcome.priceConflict(e.priceConflicts ?? const []);
      }
      if (e.code == BookerErrorCodes.serverUnreachable) {
        _markOffline(e);
        return SubmitOutcome.unknown(
          'We couldn\'t confirm whether Karobar-App received this '
          'order. Check order status before submitting again.',
        );
      }
      if (e.code == BookerErrorCodes.sessionExpired) rethrow;
      _recordSyncFailure(e);
      return SubmitOutcome.failed(e.message);
    }
  }

  /// After a price conflict, the booker confirms the server's new
  /// prices: the cart snapshots are updated to the current prices,
  /// a NEW idempotency key is issued (the payload changed, so the
  /// old key would 409 `payload_mismatch`), and the order is
  /// submitted again.
  Future<SubmitOutcome> confirmPricesAndResubmit(
    List<PriceConflict> conflicts,
  ) async {
    for (final conflict in conflicts) {
      for (var i = 0; i < cartLines.length; i++) {
        final line = cartLines[i];
        final lineId = line.product.serverId ??
            int.tryParse(line.product.id);
        if (lineId != conflict.productId) continue;
        final p = line.product;
        final newPackPrice = conflict.packPriceCurrent;
        cartLines[i] = CartLine(
          product: Product(
            id: p.id,
            serverId: p.serverId,
            name: p.name,
            generic: p.generic,
            code: p.code,
            category: p.category,
            unitsPerPack: p.unitsPerPack,
            packPrice: newPackPrice,
            unitPrice: p.unitsPerPack > 0
                ? newPackPrice / p.unitsPerPack
                : 0,
            packsAvailable: p.packsAvailable,
            unitsAvailable: p.unitsAvailable,
            scheme: p.scheme,
            hasPhoto: p.hasPhoto,
            favourite: p.favourite,
            recent: p.recent,
            barcode: p.barcode,
            brand: p.brand,
            categoryId: p.categoryId,
            brandId: p.brandId,
            priceSource: conflict.priceSource,
            stockAsOf: p.stockAsOf,
            stockKnown: p.stockKnown,
            priceKnown: true,
            updatedAt: p.updatedAt,
          ),
          unit: line.unit,
          qty: line.qty,
        );
      }
    }
    // New payload → new key; the old key stays bound to the old
    // (never-created) payload.
    _currentIdempotencyKey = const Uuid().v4();
    await _persistCurrentDraft();
    notifyListeners();
    return submitCurrentOrder();
  }

  /// Outcome-unknown recovery: scans the booker's own orders for
  /// the draft's idempotency key. Returns the order when the server
  /// DID receive it (the draft is then removed — it is no longer a
  /// draft); returns null only after the full list was scanned and
  /// the key is absent, which is when a safe retry may be offered.
  Future<ServerOrder?> checkSubmissionStatus() async {
    if (_currentIdempotencyKey.isEmpty) return null;
    ServerOrder? found;
    try {
      found = await apiClient.findOrderByIdempotencyKey(
        _currentIdempotencyKey,
      );
      _markOnline();
    } on BookerHttpFailure catch (e) {
      _markOffline(e);
      rethrow;
    }
    if (found != null) {
      ordersRepo.upsert(found);
      await ordersRepo.persist();
      await _removeCurrentDraft();
      cartLines.clear();
      orderNote = '';
      notifyListeners();
    }
    return found;
  }

  Future<void> _removeCurrentDraft() async {
    if (_currentDraftId != null) {
      _drafts.removeWhere((d) => d.id == _currentDraftId);
      _currentDraftId = null;
      _currentIdempotencyKey = '';
      await _saveDraftsQuietly();
    }
  }

  /// Pulls the booker's own orders from the server (all pages,
  /// newest first) and caches them. Throws [BookerHttpFailure].
  Future<List<ServerOrder>> refreshOrders() async {
    try {
      final result = await ordersRepo.sync();
      _markOnline();
      notifyListeners();
      return result;
    } on BookerHttpFailure catch (e) {
      _markOffline(e);
      rethrow;
    }
  }

  /// One order from the server (detail + timeline). Throws
  /// [BookerHttpFailure] (404 when it is not this booker's order).
  Future<ServerOrder> refreshOrder(int id) async {
    final order = await ordersRepo.fetchOne(id);
    notifyListeners();
    return order;
  }

  /// Edits a submitted order's lines (only while received /
  /// under_review). Returns the updated server order. A 422 after
  /// the desk accepts is surfaced as a [BookerHttpFailure] with the
  /// server's "Contact the order desk" message — the UI shows it
  /// honestly. A 409 price conflict is a [BookerHttpFailure]
  /// `price_conflict` (no change was made).
  Future<ServerOrder> editOrder(
    ServerOrder order, {
    List<CartLine>? lines,
    String? deliveryNote,
  }) async {
    final updated = await apiClient.editOrder(
      id: order.id,
      lines: lines,
      deliveryNote: deliveryNote,
    );
    ordersRepo.upsert(updated);
    await ordersRepo.persist();
    notifyListeners();
    return updated;
  }

  /// Cancels a submitted order (only while received /
  /// under_review). Returns the updated server order (status
  /// `cancelled`). After accept: 422 "Contact the order desk".
  Future<ServerOrder> cancelOrder(ServerOrder order) async {
    final updated = await apiClient.cancelOrder(order.id);
    ordersRepo.upsert(updated);
    await ordersRepo.persist();
    notifyListeners();
    return updated;
  }

  /// Shop name for an order (from the synced shops list; falls back
  /// to the customer id when the shop is not on this phone).
  String shopNameFor(ServerOrder order) {
    for (final s in shops) {
      if ((s.serverId ?? int.tryParse(s.id)) == order.customerId) {
        return s.name;
      }
    }
    return 'Shop #${order.customerId}';
  }

  void addShop(Shop shop) {
    shops.add(shop);
    notifyListeners();
  }

  void setThemeMode(ThemeMode mode) {
    themeMode = mode;
    notifyListeners();
  }

  void setPaired(bool value) {
    paired = value;
    notifyListeners();
  }

  void setPin(String value) {
    pin = value;
    notifyListeners();
  }

  /// Not paired yet: the mailbox backend is unreachable, so pairing/sync
  /// run against local sample data. The UI says so honestly.
  bool get demoMode => pairing.demoMode;

  /// Business the phone is paired to (null when not paired).
  BusinessIdentity? get business => pairing.business;

  /// Verifies the desk-issued PIN (A5 "Enter your PIN"). The PIN is
  /// set by the desk (api-contract.md §4.1) — the phone never creates
  /// one. On success the app is paired. Returns false for a wrong PIN;
  /// throws [PairingFailure] on lockout or an expired session.
  Future<bool> verifyPin(String value) async {
    try {
      final ok = await pairing.verifyPin(value);
      if (ok) {
        pin = value;
        paired = true;
        notifyListeners();
      }
      return ok;
    } on PairingFailure catch (e) {
      if (e.code == BookerErrorCodes.sessionExpired) {
        // The token was revoked: the pairing is wiped (contract §4).
        paired = false;
        pin = null;
        notifyListeners();
      }
      rethrow;
    }
  }

  /// Disconnect / re-pair (G3). Wipes the pairing on the phone and the
  /// local cached data, then returns to Welcome. Shops/catalogue/
  /// drafts/orders wipe to EMPTY — sample data is never restored.
  Future<void> disconnectBusiness() async {
    await pairing.disconnect();
    paired = false;
    pin = null;
    cartLines.clear();
    orderNote = '';
    _currentDraftId = null;
    _currentIdempotencyKey = '';
    _drafts.clear();
    shops.clear();
    catalogueRepo.clear();
    shopsRepo.clear();
    ordersRepo.clear();
    syncMeta = null;
    _offline = false;
    lastSyncError = null;
    lastSyncErrorAt = null;
    lastPriceConflicts = [];
    _territories.clear();
    territoriesSyncedAt = null;
    _visits.clear();
    await tracking.dispose();
    await syncStore.clearAll();
    notifyListeners();
  }

  /// Session expired (HTTP 401 — contract §4): the token was revoked.
  /// Signs the booker out and wipes the cached live data, exactly as
  /// the contract requires. The caller routes to the PIN screen.
  Future<void> handleSessionExpired() async {
    paired = false;
    pin = null;
    shops.clear();
    catalogueRepo.clear();
    shopsRepo.clear();
    ordersRepo.clear();
    _drafts.clear();
    _currentDraftId = null;
    _currentIdempotencyKey = '';
    syncMeta = null;
    _offline = false;
    lastSyncError = null;
    lastSyncErrorAt = null;
    lastPriceConflicts = [];
    _territories.clear();
    territoriesSyncedAt = null;
    _visits.clear();
    await tracking.dispose();
    await syncStore.clearAll();
    notifyListeners();
  }

  /// True when a transport is available. Correction 1: the transport
  /// is the Firebase mailbox, which needs no server address — this is
  /// true whenever the mailbox transport is in use. It is false only
  /// for the HTTP fallback client with no address configured (tests).
  /// A missing device token still fails visibly (`session_expired`),
  /// never silently.
  bool get transportConfigured => bookerHttp.isConfigured;

  /// Loads the on-disk catalogue + shops + drafts + orders cache
  /// into memory (no network). Call once at startup so the app can
  /// browse offline and resume drafts.
  Future<void> loadCachedData() async {
    await catalogueRepo.loadFromCache();
    await shopsRepo.loadFromCache();
    await ordersRepo.loadFromCache();
    _drafts
      ..clear()
      ..addAll(await syncStore.loadDrafts());
    _mirrorShops();
    final meta = await syncStore.loadMeta();
    if (meta != null) syncMeta = meta;
    final cachedTerritories = await syncStore.loadTerritories();
    if (cachedTerritories != null) {
      _territories
        ..clear()
        ..addAll(cachedTerritories.territories);
      territoriesSyncedAt = cachedTerritories.savedAt;
    }
    final cachedVisits = await syncStore.loadVisits();
    _visits
      ..clear()
      ..addAll(cachedVisits);
    await tracking.restore();
    notifyListeners();
  }

  /// "Last synced …" from the stored stamps, or 'Never synced'.
  String get lastSyncLabel =>
      lastSyncedLabel(syncMeta?.lastSyncedAt ?? catalogueRepo.lastSyncedAt);

  void _mirrorShops() {
    shops
      ..clear()
      ..addAll(shopsRepo.shops);
  }

  /// "Test connection" (Settings): `GET /api/booker/sync/state` over
  /// the mailbox. Success proves the mailbox + device token work and
  /// returns the stamps (business/booker shown to the user). Throws
  /// [BookerHttpFailure] on failure.
  Future<SyncStateStamps> testServerConnection() =>
      apiClient.fetchSyncState();

  /// Pull-then-push order (contract §5): pulls `sync/state` first so
  /// the catalogue/shops pull runs against fresh stamps, then pulls
  /// shops + catalogue (delta when a cache for this shop exists, full
  /// pull otherwise). Stores the stamps. Throws [BookerHttpFailure];
  /// on `session_expired` the caller must call
  /// [handleSessionExpired] (screens do this).
  Future<SyncOutcome> syncCatalogueAndShops({
    int? customerId,
    bool forceFullCatalogue = false,
    void Function(int fetched, int total)? onCatalogueProgress,
    SyncStateStamps? preFetchedStamps,
  }) async {
    try {
      final stamps =
          preFetchedStamps ?? await apiClient.fetchSyncState();
      _markOnline();
      syncMeta = SyncMeta(
        businessName: stamps.businessName,
        bookerId: stamps.bookerId,
        bookerName: stamps.bookerName,
        catalogueVersion: stamps.catalogueVersion,
        shopsVersion: stamps.shopsVersion,
        schemesVersion: stamps.schemesVersion,
        stockAsOf: stamps.stockAsOf,
        lastSyncedAt: DateTime.now(),
      );
      await syncStore.saveMeta(syncMeta!);
      await shopsRepo.sync();
      _mirrorShops();
      notifyListeners();
      final outcome = await catalogueRepo.sync(
        customerId: customerId,
        forceFull: forceFullCatalogue,
        onProgress: onCatalogueProgress,
      );
      syncMeta = syncMeta!.copyWith(
        catalogueVersion:
            catalogueRepo.catalogueVersion ?? syncMeta!.catalogueVersion,
        stockAsOf: catalogueRepo.stockAsOf ?? syncMeta!.stockAsOf,
        lastSyncedAt: DateTime.now(),
      );
      await syncStore.saveMeta(syncMeta!);
      await validateDraftsAgainstCatalogue();
      notifyListeners();
      return outcome;
    } on BookerHttpFailure catch (e) {
      _markOffline(e);
      _recordSyncFailure(e);
      rethrow;
    }
  }

  /// Pulls shops only (shops list pull-to-refresh / after add-shop).
  Future<List<Shop>> syncShops() async {
    final stamps = await apiClient.fetchSyncState();
    syncMeta = (syncMeta ?? SyncMeta()).copyWith(
      businessName: stamps.businessName,
      bookerId: stamps.bookerId,
      bookerName: stamps.bookerName,
      shopsVersion: stamps.shopsVersion,
      lastSyncedAt: DateTime.now(),
    );
    await syncStore.saveMeta(syncMeta!);
    await shopsRepo.sync();
    _mirrorShops();
    notifyListeners();
    return shops;
  }

  /// Creates a new shop on the server (pending approval) and refreshes
  /// the mirrored list. See [ShopsRepository.createShop] — nothing is
  /// reported as added until the server confirms it.
  Future<CreateShopResult> createShop({
    required String name,
    String? phone,
    String? address,
    String? email,
    double? latitude,
    double? longitude,
  }) async {
    final result = await shopsRepo.createShop(
      name: name,
      phone: phone,
      address: address,
      email: email,
      latitude: latitude,
      longitude: longitude,
    );
    _mirrorShops();
    notifyListeners();
    return result;
  }

  /// Refreshes assigned territories from `GET /api/booker/tracking/territories`.
  Future<List<TrackingTerritory>> syncTerritories() async {
    final list = await apiClient.fetchTrackingTerritories();
    _territories
      ..clear()
      ..addAll(list);
    territoriesSyncedAt = DateTime.now();
    await syncStore.saveTerritories(_territories);
    notifyListeners();
    return territories;
  }

  /// Refreshes visit history from `GET /api/booker/visits`.
  Future<List<ShopVisit>> syncVisits() async {
    final page = await apiClient.fetchVisits(page: 1, perPage: 50);
    _visits
      ..clear()
      ..addAll(page.items);
    await syncStore.saveVisits(_visits);
    notifyListeners();
    return visits;
  }

  /// Checks in at [shop] via `POST /api/booker/visits/check-in`.
  Future<ShopVisit> checkInToShop(Shop shop, {String? notes}) async {
    final customerId = shop.serverId ?? int.tryParse(shop.id);
    if (customerId == null) {
      throw BookerHttpFailure(
        BookerErrorCodes.validationFailed,
        'Shop id is missing.',
      );
    }
    final pos = tracking.lastPosition;
    final result = await apiClient.checkInVisit(
      customerId: customerId,
      sessionId: tracking.session?.id,
      clientCheckinEventId: const Uuid().v4(),
      latitude: pos?.latitude,
      longitude: pos?.longitude,
      accuracy: pos?.accuracy,
      arrivedAt: DateTime.now().toUtc().toIso8601String(),
      notes: notes,
    );
    _visits.removeWhere((v) => v.id == result.visit.id);
    _visits.insert(0, result.visit);
    await syncStore.saveVisits(_visits);
    notifyListeners();
    return result.visit;
  }

  /// Checks out from [shop] via `POST /api/booker/visits/check-out`.
  Future<ShopVisit> checkOutFromShop(
    Shop shop, {
    int? orderRequestId,
    String? notes,
  }) async {
    final customerId = shop.serverId ?? int.tryParse(shop.id);
    if (customerId == null) {
      throw BookerHttpFailure(
        BookerErrorCodes.validationFailed,
        'Shop id is missing.',
      );
    }
    final open = activeVisitForShop(customerId);
    final pos = tracking.lastPosition;
    final updated = await apiClient.checkOutVisit(
      visitId: open?.id,
      customerId: customerId,
      orderRequestId: orderRequestId ?? open?.orderRequestId,
      latitude: pos?.latitude,
      longitude: pos?.longitude,
      departedAt: DateTime.now().toUtc().toIso8601String(),
      notes: notes,
      clientCheckoutEventId: const Uuid().v4(),
    );
    _visits.removeWhere((v) => v.id == updated.id);
    _visits.insert(0, updated);
    await syncStore.saveVisits(_visits);
    notifyListeners();
    return updated;
  }
}

/// Outcome of [AppState.syncAll] (P5 pull-then-push, contract §5).
class SyncAllResult {
  SyncAllResult({
    required this.pushed,
    required this.stillQueued,
    required this.catalogueFetched,
    required this.catalogueTotal,
    required this.cataloguePartial,
    required this.ordersPulled,
  });

  /// Queued drafts successfully pushed in this run.
  final int pushed;

  /// Queued drafts still waiting after this run (failed push, kept
  /// with their error — never dropped).
  final int stillQueued;
  final int catalogueFetched;
  final int catalogueTotal;
  final bool cataloguePartial;
  final int ordersPulled;
}

/// Outcome of [AppState.submitCurrentOrder] (prompt §6.11).
enum SubmitOutcomeKind {
  submitted,
  alreadySubmitted,
  priceConflict,
  failed,
  unknown,
}

class SubmitOutcome {
  SubmitOutcome._(this.kind, {this.order, this.conflicts, this.message});

  factory SubmitOutcome.submitted(ServerOrder order) =>
      SubmitOutcome._(SubmitOutcomeKind.submitted, order: order);
  factory SubmitOutcome.alreadySubmitted(ServerOrder order) =>
      SubmitOutcome._(SubmitOutcomeKind.alreadySubmitted, order: order);
  factory SubmitOutcome.priceConflict(List<PriceConflict> conflicts) =>
      SubmitOutcome._(SubmitOutcomeKind.priceConflict, conflicts: conflicts);
  factory SubmitOutcome.failed(String message) =>
      SubmitOutcome._(SubmitOutcomeKind.failed, message: message);
  factory SubmitOutcome.unknown(String message) =>
      SubmitOutcome._(SubmitOutcomeKind.unknown, message: message);

  final SubmitOutcomeKind kind;
  final ServerOrder? order;
  final List<PriceConflict>? conflicts;
  final String? message;

  bool get isSubmitted =>
      kind == SubmitOutcomeKind.submitted ||
      kind == SubmitOutcomeKind.alreadySubmitted;
}

class AppStateScope extends InheritedNotifier<AppState> {
  const AppStateScope({
    super.key,
    required AppState state,
    required super.child,
  }) : super(notifier: state);

  static AppState of(BuildContext context) {
    final scope =
        context.dependOnInheritedWidgetOfExactType<AppStateScope>();
    assert(scope != null, 'AppStateScope not found');
    return scope!.notifier!;
  }
}
