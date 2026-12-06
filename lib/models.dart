// Data models for the Karobar-App Order Booker.
//
// Product / Shop are server-shaped (api-contract.md §4.2): integer server
// ids, pack_size, server-resolved pack_price + price_source, available
// packs/units with stock_as_of, lat/lng on shops. The legacy String `id`
// is kept (the server id as a string) so routes (`/product/:id`,
// `/catalogue/:shopId`, `/shops/:id`) and the cart/review/order screens
// keep working unchanged. Orders are server-shaped too
// ([ServerOrder], contract §4.2 `GET /api/booker/order-requests`);
// drafts ([OrderDraft]) are local-only and persisted via [SyncStore].
// No sample data lives anywhere in lib/ — test fixtures live only
// under test/.

enum UnitKind { pack, unit }

extension UnitKindLabel on UnitKind {
  String get label => this == UnitKind.pack ? 'packs' : 'units';
  String get singular => this == UnitKind.pack ? 'pack' : 'unit';
}

/// Display stock state for a product row/detail. "Low stock" is a
/// display-only threshold (1–5 packs); the server only reports the
/// available-packs figure, never a low-stock flag.
enum StockState { available, low, outOfStock, unavailable, packInvalid }

String stockStateLabel(StockState state, int packsAvailable) {
  switch (state) {
    case StockState.available:
      return 'Available: $packsAvailable packs';
    case StockState.low:
      return 'Low stock: $packsAvailable packs';
    case StockState.outOfStock:
      return 'Out of stock';
    case StockState.unavailable:
      return 'Stock unavailable — sync required';
    case StockState.packInvalid:
      return 'Pack information unavailable';
  }
}

double? _asDouble(dynamic v) {
  if (v == null) return null;
  if (v is num) return v.toDouble();
  return double.tryParse(v.toString());
}

int? _asInt(dynamic v) {
  if (v == null) return null;
  if (v is int) return v;
  if (v is num) return v.toInt();
  return int.tryParse(v.toString());
}

class Product {
  const Product({
    required this.id,
    required this.name,
    required this.generic,
    required this.code,
    required this.category,
    required this.unitsPerPack,
    required this.packPrice,
    required this.unitPrice,
    required this.packsAvailable,
    required this.unitsAvailable,
    this.scheme,
    required this.hasPhoto,
    this.favourite = false,
    this.recent = false,
    this.serverId,
    this.barcode = '',
    this.brand = '',
    this.categoryId,
    this.brandId,
    this.priceSource = '',
    this.stockAsOf,
    this.stockKnown = true,
    this.priceKnown = true,
    this.updatedAt,
  });

  final String id;
  final String name;

  /// Generic / formula name (`formulation` on the server).
  final String generic;
  final String code;
  final String category;
  final int unitsPerPack;
  final double packPrice;
  final double unitPrice;
  final int packsAvailable;
  final int unitsAvailable;
  final String? scheme;
  final bool hasPhoto;
  final bool favourite;
  final bool recent;

  /// Server integer id (`id` on the wire). [id] is the same value as a
  /// string, for routes and cart lines.
  final int? serverId;
  final String barcode;
  final String brand;
  final int? categoryId;
  final int? brandId;

  /// `"customer" | "wholesale" | "retail"` — how the server resolved
  /// [packPrice] (contract §4.2/§4.3).
  final String priceSource;

  /// When the server computed the stock figure (`stock_as_of`).
  final String? stockAsOf;

  /// False when the product arrived without a stock figure (never
  /// shown as 0 — shown as "Stock unavailable — sync required").
  final bool stockKnown;

  /// False when the server returned no pack price for this product.
  final bool priceKnown;
  final String? updatedAt;

  /// One catalogue row (contract §4.2 `GET /api/booker/catalogue`).
  /// `pack_price` is the booker price the server resolved for the
  /// shop in `?customer_id=` (or the wholesale/retail fallback);
  /// the app never computes its own price. `image` is always null
  /// (no photo serving yet) so [hasPhoto] is always false.
  factory Product.fromJson(Map<String, dynamic> json) {
    final packSize = _asInt(json['pack_size']) ?? 0;
    final packPrice = _asDouble(json['pack_price']);
    final availablePacks = _asInt(json['available_packs']);
    final availableUnits = _asInt(json['available_units']);
    final category = json['category'];
    final categoryMap = category is Map<String, dynamic> ? category : null;
    final brand = json['brand'];
    final brandMap = brand is Map<String, dynamic> ? brand : null;
    final id = _asInt(json['id']);
    return Product(
      id: (id ?? json['id'])?.toString() ?? '',
      serverId: id,
      name: json['name']?.toString() ?? '',
      generic: json['formulation']?.toString() ?? '',
      code: json['product_code']?.toString() ?? '',
      barcode: json['barcode']?.toString() ?? '',
      category: categoryMap?['name']?.toString() ?? '',
      categoryId: _asInt(categoryMap?['id']),
      brand: brandMap?['name']?.toString() ?? '',
      brandId: _asInt(brandMap?['id']),
      unitsPerPack: packSize,
      packPrice: packPrice ?? 0,
      priceKnown: packPrice != null,
      priceSource: json['price_source']?.toString() ?? '',
      unitPrice:
          packSize > 0 && packPrice != null ? packPrice / packSize : 0,
      packsAvailable: availablePacks ?? 0,
      unitsAvailable: availableUnits ?? 0,
      stockKnown: availablePacks != null && availableUnits != null,
      stockAsOf: json['stock_as_of']?.toString(),
      hasPhoto: false,
      updatedAt: json['updated_at']?.toString(),
    );
  }

  Map<String, dynamic> toJson() => {
        'id': serverId ?? int.tryParse(id),
        'name': name,
        'formulation': generic,
        'product_code': code,
        'barcode': barcode,
        'category': categoryId == null && category.isEmpty
            ? null
            : {'id': categoryId, 'name': category},
        'brand': brandId == null && brand.isEmpty
            ? null
            : {'id': brandId, 'name': brand},
        'pack_size': unitsPerPack,
        'pack_price': priceKnown ? packPrice : null,
        'price_source': priceSource,
        'available_packs': packsAvailable,
        'available_units': unitsAvailable,
        'stock_as_of': stockAsOf,
        'image': null,
        'updated_at': updatedAt,
      };

  /// False when `pack_size` is missing or <= 0: the product cannot be
  /// ordered (UI shows "Pack information unavailable" and blocks the
  /// quantity sheet) and the missing pack is never invented.
  bool get hasValidPack => unitsPerPack > 0;

  String get packDefinition => hasValidPack
      ? '1 pack = $unitsPerPack units'
      : 'Pack information unavailable';

  StockState get stockState {
    if (!hasValidPack) return StockState.packInvalid;
    if (!stockKnown) return StockState.unavailable;
    if (packsAvailable <= 0) return StockState.outOfStock;
    if (packsAvailable <= 5) return StockState.low;
    return StockState.available;
  }

  String get stockLabel => stockStateLabel(stockState, packsAvailable);

  bool get inStock => hasValidPack && stockKnown && packsAvailable > 0;
  double priceFor(UnitKind unit) =>
      unit == UnitKind.pack ? packPrice : unitPrice;
  int availableFor(UnitKind unit) =>
      unit == UnitKind.pack ? packsAvailable : unitsAvailable;
}

class Shop {
  const Shop({
    required this.id,
    required this.name,
    required this.owner,
    required this.phone,
    required this.area,
    required this.distanceKm,
    this.lastOrder,
    required this.approved,
    this.notes,
    this.locationStatus = 'Saved · accurate',
    this.serverId,
    this.latitude,
    this.longitude,
    this.status = 'active',
    this.lastOrderRef,
    this.lastOrderStatus,
    this.lastOrderAt,
    this.assignedAt,
    this.code,
    this.areaId,
    this.areaName,
  });

  final String id;
  final String name;

  /// No owner/contact-person column exists on `customers` — always ''.
  final String owner;
  final String phone;

  /// Free-text `address` on the server (no separate area/city column).
  final String area;

  /// No server distance exists; kept 0 for the legacy label and never
  /// displayed as a real distance.
  final double distanceKm;

  /// Last order date as returned (`last_order.created_at`), if any.
  final String? lastOrder;
  final bool approved;
  final String? notes;
  final String locationStatus;

  /// Server integer id (`id` on the wire).
  final int? serverId;
  final double? latitude;
  final double? longitude;

  /// `"active" | "pending_approval"` (contract §4.2).
  final String status;
  final String? lastOrderRef;
  final String? lastOrderStatus;
  final String? lastOrderAt;
  final String? assignedAt;
  final String? code;
  final int? areaId;
  final String? areaName;

  /// One shop row (contract §4.2 `GET /api/booker/shops` and the
  /// `POST /api/booker/shops` response): exactly the booker's assigned
  /// shops plus their own pending requests. No financial fields are
  /// ever returned by the server, so none exist here.
  factory Shop.fromJson(Map<String, dynamic> json) {
    final last = json['last_order'];
    final lastMap = last is Map<String, dynamic> ? last : null;
    final lat = _asDouble(json['latitude']);
    final lng = _asDouble(json['longitude']);
    final status = json['status']?.toString() ?? 'active';
    final id = _asInt(json['id']);
    return Shop(
      id: (id ?? json['id'])?.toString() ?? '',
      serverId: id,
      name: json['name']?.toString() ?? '',
      owner: '',
      phone: json['phone']?.toString() ?? '',
      area: json['address']?.toString() ?? '',
      distanceKm: 0,
      lastOrder: lastMap?['created_at']?.toString(),
      lastOrderRef: lastMap?['reference']?.toString(),
      lastOrderStatus: lastMap?['status']?.toString(),
      lastOrderAt: lastMap?['created_at']?.toString(),
      approved: status == 'active',
      status: status,
      latitude: lat,
      longitude: lng,
      locationStatus:
          lat != null && lng != null ? 'Saved · accurate' : 'No location saved',
      assignedAt: json['assigned_at']?.toString(),
      code: json['code']?.toString() ?? json['customer_code']?.toString(),
      areaId: _asInt(json['area_id']),
      areaName: json['area_name']?.toString(),
    );
  }

  Map<String, dynamic> toJson() => {
        'id': serverId ?? int.tryParse(id),
        'name': name,
        'phone': phone,
        'address': area,
        'latitude': latitude,
        'longitude': longitude,
        'status': status,
        'assigned_at': assignedAt,
        if (code != null) 'code': code,
        if (areaId != null) 'area_id': areaId,
        if (areaName != null) 'area_name': areaName,
        'last_order': lastOrderRef == null && lastOrder == null
            ? null
            : {
                'reference': lastOrderRef,
                'status': lastOrderStatus,
                'created_at': lastOrder ?? lastOrderAt,
              },
      };

  bool get hasLocation => latitude != null && longitude != null;
  bool get isPending => status == 'pending_approval';

  String get distanceLabel => '${distanceKm.toStringAsFixed(1)} km';
}

class CartLine {
  CartLine({required this.product, required this.unit, required this.qty});

  factory CartLine.fromJson(Map<String, dynamic> json) {
    final productJson = json['product'];
    final product = productJson is Map<String, dynamic>
        ? Product.fromJson(productJson)
        : const Product(
            id: '',
            name: '',
            generic: '',
            code: '',
            category: '',
            unitsPerPack: 0,
            packPrice: 0,
            unitPrice: 0,
            packsAvailable: 0,
            unitsAvailable: 0,
            hasPhoto: false,
          );
    final unit = json['unit']?.toString() == 'unit'
        ? UnitKind.unit
        : UnitKind.pack;
    return CartLine(
      product: product,
      unit: unit,
      qty: _asInt(json['qty']) ?? 0,
    );
  }

  final Product product;
  final UnitKind unit;
  int qty;

  double get unitPrice => product.priceFor(unit);
  int get available => product.availableFor(unit);
  double get lineTotal => qty * unitPrice;

  /// Q4 (decided): over-stock is allowed with a warning — never clamped.
  /// Unknown stock (`stockKnown == false`) is never treated as
  /// over-stock: it is shown as "Stock unavailable — sync required".
  bool get needsStockConfirmation =>
      product.stockKnown && product.hasValidPack && qty > available;

  Map<String, dynamic> toJson() => {
        'product': product.toJson(),
        'unit': unit == UnitKind.pack ? 'pack' : 'unit',
        'qty': qty,
      };

  /// Wire shape for `POST /api/booker/order-requests` (contract §4.2):
  /// one of `pack_quantity` / `unit_quantity` per line (pack OR unit
  /// only), plus the phone's price snapshot (`pack_price`).
  Map<String, dynamic> toSubmitJson() {
    final body = <String, dynamic>{
      'product_id': product.serverId ?? int.tryParse(product.id),
      'pack_price': product.packPrice,
    };
    if (unit == UnitKind.pack) {
      body['pack_quantity'] = qty;
    } else {
      body['unit_quantity'] = qty;
    }
    return body;
  }

  CartLine copy() => CartLine(product: product, unit: unit, qty: qty);
}

/// One line of a server order (contract §4.2 `serializeOrder`).
class OrderLine {
  OrderLine({
    required this.productId,
    required this.productName,
    required this.productCode,
    required this.packSize,
    required this.packQuantity,
    required this.unitQuantity,
    required this.packPrice,
    required this.lineTotal,
    required this.needsStockConfirmation,
    this.tradeSchemeId,
  });

  factory OrderLine.fromJson(Map<String, dynamic> json) {
    final packQty = _asInt(json['pack_quantity']) ?? 0;
    final unitQty = _asInt(json['unit_quantity']) ?? 0;
    final packPrice = _asDouble(json['pack_price']) ?? 0;
    final packSize = _asInt(json['pack_size']) ?? 0;
    final lineTotal = _asDouble(json['line_total']) ??
        (packQty * packPrice +
            (packSize > 0 ? unitQty * packPrice / packSize : 0));
    return OrderLine(
      productId: _asInt(json['product_id']) ?? 0,
      productName: json['product_name']?.toString() ?? '',
      productCode: json['product_code']?.toString() ?? '',
      packSize: packSize,
      packQuantity: packQty,
      unitQuantity: unitQty,
      packPrice: packPrice,
      lineTotal: lineTotal,
      needsStockConfirmation:
          json['needs_stock_confirmation'] == true ||
              json['needs_stock_confirmation'] == 1,
      tradeSchemeId: _asInt(json['trade_scheme_id']),
    );
  }

  final int productId;
  final String productName;
  final String productCode;
  final int packSize;
  final int packQuantity;
  final int unitQuantity;
  final double packPrice;
  final double lineTotal;
  final bool needsStockConfirmation;
  final int? tradeSchemeId;

  bool get isPack => packQuantity > 0;
  int get qty => isPack ? packQuantity : unitQuantity;
  UnitKind get unit => isPack ? UnitKind.pack : UnitKind.unit;
  double get unitPrice =>
      unit == UnitKind.pack
          ? packPrice
          : (packSize > 0 ? packPrice / packSize : 0);
  String get packDefinition =>
      packSize > 0 ? '1 pack = $packSize units' : 'Pack information unavailable';

  Map<String, dynamic> toJson() => {
        'product_id': productId,
        'product_name': productName,
        'product_code': productCode,
        'pack_size': packSize,
        'pack_quantity': packQuantity,
        'unit_quantity': unitQuantity,
        'pack_price': packPrice,
        'line_total': lineTotal,
        'needs_stock_confirmation': needsStockConfirmation,
        'trade_scheme_id': tradeSchemeId,
      };

  /// Back into an editable [CartLine] (reorder / edit). The product
  /// snapshot carries the server price; stock is unknown until the
  /// catalogue is re-synced, so it is never shown as a real figure.
  CartLine toCartLine() => CartLine(
        product: Product(
          id: '$productId',
          serverId: productId,
          name: productName,
          generic: '',
          code: productCode,
          category: '',
          unitsPerPack: packSize,
          packPrice: packPrice,
          unitPrice: unitPrice,
          packsAvailable: 0,
          unitsAvailable: 0,
          hasPhoto: false,
          stockKnown: false,
        ),
        unit: unit,
        qty: qty,
      );
}

/// One stage of a server order timeline (server timestamps only).
class TimelineEntry {
  TimelineEntry({required this.status, required this.at});

  factory TimelineEntry.fromJson(Map<String, dynamic> json) =>
      TimelineEntry(
        status: json['status']?.toString() ?? '',
        at: json['at']?.toString() ?? '',
      );

  final String status;
  final String at;

  Map<String, dynamic> toJson() => {'status': status, 'at': at};
}

/// A price that moved since the phone synced (contract §4.2: `POST
/// /api/booker/order-requests` answers 409 with `price_conflicts` and
/// creates NO order — never a silent rewrite).
class PriceConflict {
  PriceConflict({
    required this.productId,
    required this.productName,
    required this.packPriceSent,
    required this.packPriceCurrent,
    required this.priceSource,
  });

  factory PriceConflict.fromJson(Map<String, dynamic> json) =>
      PriceConflict(
        productId: _asInt(json['product_id']) ?? 0,
        productName: json['product_name']?.toString() ?? '',
        packPriceSent: _asDouble(json['pack_price_sent']) ?? 0,
        packPriceCurrent: _asDouble(json['pack_price_current']) ?? 0,
        priceSource: json['price_source']?.toString() ?? '',
      );

  final int productId;
  final String productName;
  final double packPriceSent;
  final double packPriceCurrent;
  final String priceSource;

  Map<String, dynamic> toJson() => {
        'product_id': productId,
        'product_name': productName,
        'pack_price_sent': packPriceSent,
        'pack_price_current': packPriceCurrent,
        'price_source': priceSource,
      };
}

/// Server order statuses (contract §4.2/§4.3):
/// received → under_review → accepted/rejected → packing → invoiced →
/// dispatched → delivered, plus cancelled (booker's own cancel).
/// Display labels are the server status words, capitalised — never
/// invented stages.
const List<String> serverOrderStatuses = [
  'received',
  'under_review',
  'accepted',
  'rejected',
  'packing',
  'invoiced',
  'dispatched',
  'delivered',
  'cancelled',
];

String serverStatusLabel(String status) {
  switch (status) {
    case 'received':
      return 'Received';
    case 'under_review':
      return 'Under review';
    case 'accepted':
      return 'Accepted';
    case 'rejected':
      return 'Rejected';
    case 'packing':
      return 'Packing';
    case 'invoiced':
      return 'Invoiced';
    case 'dispatched':
      return 'Dispatched';
    case 'delivered':
      return 'Delivered';
    case 'cancelled':
      return 'Cancelled';
    default:
      return status;
  }
}

/// One order request from the server (contract §4.2 `GET
/// /api/booker/order-requests[/:id]`). The phone never creates an
/// invoice or deducts stock — `sale_invoice_id` is only ever set by
/// the desk converting an accepted order.
class ServerOrder {
  ServerOrder({
    required this.id,
    required this.reference,
    required this.bookerUserId,
    required this.customerId,
    required this.status,
    required this.deliveryNote,
    required this.estimatedTotal,
    required this.idempotencyKey,
    required this.lines,
    required this.timeline,
    this.saleInvoiceId,
    this.saleInvoicePostedNumber,
    this.rejectedReason,
    this.overStock = false,
    this.receivedAt,
    this.underReviewAt,
    this.acceptedAt,
    this.rejectedAt,
    this.packingAt,
    this.invoicedAt,
    this.dispatchedAt,
    this.deliveredAt,
    this.cancelledAt,
    this.createdAt,
    this.updatedAt,
  });

  factory ServerOrder.fromJson(Map<String, dynamic> json) {
    final rawLines = json['lines'];
    final rawTimeline = json['timeline'];
    final saleInvoice = json['sale_invoice'];
    final saleMap =
        saleInvoice is Map<String, dynamic> ? saleInvoice : null;
    return ServerOrder(
      id: _asInt(json['id']) ?? 0,
      reference: json['reference']?.toString() ?? '',
      bookerUserId: _asInt(json['booker_user_id']),
      customerId: _asInt(json['customer_id']) ?? 0,
      status: json['status']?.toString() ?? '',
      deliveryNote: json['delivery_note']?.toString(),
      estimatedTotal: _asDouble(json['estimated_total']) ?? 0,
      idempotencyKey: json['idempotency_key']?.toString() ?? '',
      saleInvoiceId: _asInt(json['sale_invoice_id']),
      saleInvoicePostedNumber:
          saleMap?['posted_number']?.toString(),
      rejectedReason: json['rejected_reason']?.toString(),
      overStock: json['over_stock'] == true ||
          (rawLines is List &&
              rawLines.whereType<Map<String, dynamic>>().any(
                    (l) =>
                        l['needs_stock_confirmation'] == true ||
                        l['needs_stock_confirmation'] == 1,
                  )),
      lines: rawLines is List
          ? rawLines
              .whereType<Map<String, dynamic>>()
              .map(OrderLine.fromJson)
              .toList()
          : const [],
      timeline: rawTimeline is List
          ? rawTimeline
              .whereType<Map<String, dynamic>>()
              .map(TimelineEntry.fromJson)
              .toList()
          : const [],
      receivedAt: json['received_at']?.toString(),
      underReviewAt: json['under_review_at']?.toString(),
      acceptedAt: json['accepted_at']?.toString(),
      rejectedAt: json['rejected_at']?.toString(),
      packingAt: json['packing_at']?.toString(),
      invoicedAt: json['invoiced_at']?.toString(),
      dispatchedAt: json['dispatched_at']?.toString(),
      deliveredAt: json['delivered_at']?.toString(),
      cancelledAt: json['cancelled_at']?.toString(),
      createdAt: json['created_at']?.toString(),
      updatedAt: json['updated_at']?.toString(),
    );
  }

  final int id;
  final String reference;
  final int? bookerUserId;
  final int customerId;
  final String status;
  final String? deliveryNote;
  final double estimatedTotal;
  final String idempotencyKey;
  final int? saleInvoiceId;
  final String? saleInvoicePostedNumber;
  final String? rejectedReason;
  final bool overStock;
  final List<OrderLine> lines;
  final List<TimelineEntry> timeline;
  final String? receivedAt;
  final String? underReviewAt;
  final String? acceptedAt;
  final String? rejectedAt;
  final String? packingAt;
  final String? invoicedAt;
  final String? dispatchedAt;
  final String? deliveredAt;
  final String? cancelledAt;
  final String? createdAt;
  final String? updatedAt;

  String get statusLabel => serverStatusLabel(status);
  bool get isCancelled => status == 'cancelled';
  bool get isRejected => status == 'rejected';

  /// Editable only while received / under_review (contract §4.2 Q9);
  /// after the desk accepts, edit/cancel answer 422
  /// "Contact the order desk".
  bool get isEditable =>
      status == 'received' || status == 'under_review';

  /// Local filter buckets (prompt §7.1) mapped ONLY to real
  /// server/local states.
  String get filterBucket {
    switch (status) {
      case 'received':
      case 'under_review':
        return 'submitted';
      case 'accepted':
      case 'packing':
      case 'invoiced':
      case 'dispatched':
        return 'processing';
      case 'delivered':
        return 'completed';
      case 'rejected':
      case 'cancelled':
        return 'rejected';
      default:
        return 'submitted';
    }
  }

  int get totalPacks => lines.fold(
      0, (s, l) => s + (l.unit == UnitKind.pack ? l.qty : 0));
  int get totalUnits => lines.fold(
      0, (s, l) => s + (l.unit == UnitKind.unit ? l.qty : 0));

  Map<String, dynamic> toJson() => {
        'id': id,
        'reference': reference,
        'booker_user_id': bookerUserId,
        'customer_id': customerId,
        'status': status,
        'delivery_note': deliveryNote,
        'estimated_total': estimatedTotal,
        'idempotency_key': idempotencyKey,
        'sale_invoice_id': saleInvoiceId,
        'sale_invoice': saleInvoicePostedNumber == null
            ? null
            : {'posted_number': saleInvoicePostedNumber},
        'rejected_reason': rejectedReason,
        'over_stock': overStock,
        'lines': lines.map((l) => l.toJson()).toList(),
        'timeline': timeline.map((t) => t.toJson()).toList(),
        'received_at': receivedAt,
        'under_review_at': underReviewAt,
        'accepted_at': acceptedAt,
        'rejected_at': rejectedAt,
        'packing_at': packingAt,
        'invoiced_at': invoicedAt,
        'dispatched_at': dispatchedAt,
        'delivered_at': deliveredAt,
        'cancelled_at': cancelledAt,
        'created_at': createdAt,
        'updated_at': updatedAt,
      };
}

/// A local order draft (prompt §6.2): stable local id, one shop,
/// server product ids, pack-or-unit quantities, the price snapshot
/// shown to the booker, created/updated timestamps, editable before
/// submission, survives app closure (persisted via [SyncStore]).
/// The `idempotencyKey` is generated when the draft is created and
/// persisted BEFORE sending — a retry reuses it, so the server can
/// never create a duplicate order from it.
class OrderDraft {
  OrderDraft({
    required this.id,
    required this.shopId,
    required this.shopName,
    required this.lines,
    required this.idempotencyKey,
    required this.createdAt,
    required this.updatedAt,
    this.deliveryNote = '',
    this.waitingToSync = false,
    this.lastError,
  });

  factory OrderDraft.fromJson(Map<String, dynamic> json) {
    final rawLines = json['lines'];
    return OrderDraft(
      id: json['id']?.toString() ?? '',
      shopId: _asInt(json['shop_id']) ?? 0,
      shopName: json['shop_name']?.toString() ?? '',
      lines: rawLines is List
          ? rawLines
              .whereType<Map<String, dynamic>>()
              .map(CartLine.fromJson)
              .toList()
          : const [],
      idempotencyKey: json['idempotency_key']?.toString() ?? '',
      createdAt: DateTime.tryParse(json['created_at']?.toString() ?? '') ??
          DateTime.now(),
      updatedAt: DateTime.tryParse(json['updated_at']?.toString() ?? '') ??
          DateTime.now(),
      deliveryNote: json['delivery_note']?.toString() ?? '',
      waitingToSync: json['waiting_to_sync'] == true,
      lastError: json['last_error']?.toString(),
    );
  }

  final String id;
  final int shopId;
  final String shopName;
  final List<CartLine> lines;
  final String idempotencyKey;
  final DateTime createdAt;
  final DateTime updatedAt;
  final String deliveryNote;
  final bool waitingToSync;

  /// Last push/sync failure for this draft (P5 queue): why the order
  /// is still waiting, shown in the Sync Center. Null when the draft
  /// has never failed to push. Persisted in `drafts.json` so it
  /// survives app closure.
  final String? lastError;

  double get total => lines.fold(0.0, (s, l) => s + l.lineTotal);
  int get totalPacks => lines.fold(
      0, (s, l) => s + (l.unit == UnitKind.pack ? l.qty : 0));
  int get totalUnits => lines.fold(
      0, (s, l) => s + (l.unit == UnitKind.unit ? l.qty : 0));

  Map<String, dynamic> toJson() => {
        'id': id,
        'shop_id': shopId,
        'shop_name': shopName,
        'lines': lines.map((l) => l.toJson()).toList(),
        'idempotency_key': idempotencyKey,
        'created_at': createdAt.toIso8601String(),
        'updated_at': updatedAt.toIso8601String(),
        'delivery_note': deliveryNote,
        'waiting_to_sync': waitingToSync,
        if (lastError != null) 'last_error': lastError,
      };

  OrderDraft copyWith({
    List<CartLine>? lines,
    String? deliveryNote,
    bool? waitingToSync,
    String? lastError,
    bool clearLastError = false,
    DateTime? updatedAt,
  }) =>
      OrderDraft(
        id: id,
        shopId: shopId,
        shopName: shopName,
        lines: lines ?? this.lines,
        idempotencyKey: idempotencyKey,
        createdAt: createdAt,
        updatedAt: updatedAt ?? DateTime.now(),
        deliveryNote: deliveryNote ?? this.deliveryNote,
        waitingToSync: waitingToSync ?? this.waitingToSync,
        lastError: clearLastError ? null : (lastError ?? this.lastError),
      );
}

/// Money formatting: "Rs. 8,700" for whole rupees, "Rs. 8.50" otherwise.
String formatMoney(double value) {
  final rounded = (value * 100).round() / 100;
  final whole = rounded.truncate();
  final isWhole = (rounded - whole).abs() < 0.005;
  final digits = whole.toString();
  final buf = StringBuffer();
  for (var i = 0; i < digits.length; i++) {
    if (i > 0 && (digits.length - i) % 3 == 0) buf.write(',');
    buf.write(digits[i]);
  }
  if (isWhole) return 'Rs. $buf';
  final cents = ((rounded - whole) * 100).round().toString().padLeft(2, '0');
  return 'Rs. $buf.$cents';
}

/// "Last synced …" label for a [DateTime], or 'Never synced'.
String lastSyncedLabel(DateTime? at) {
  if (at == null) return 'Never synced';
  final now = DateTime.now();
  final diff = now.difference(at);
  if (diff.inMinutes < 1) return 'Last synced just now';
  if (diff.inMinutes < 60) return 'Last synced ${diff.inMinutes} min ago';
  if (diff.inHours < 24 && at.day == now.day) {
    final h = at.hour % 12 == 0 ? 12 : at.hour % 12;
    final ampm = at.hour < 12 ? 'AM' : 'PM';
    final min = at.minute.toString().padLeft(2, '0');
    return 'Last synced today, $h:$min $ampm';
  }
  return 'Last synced ${at.day}/${at.month}/${at.year}';
}

// =============================================================================
// Phase 2: Field Force GPS Tracking, Territories, and Shop Visits
// =============================================================================

/// Server-confirmed working/tracking session (`booker_tracking_sessions`).
class TrackingSession {
  const TrackingSession({
    required this.id,
    required this.bookerUserId,
    required this.status,
    required this.startedAt,
    this.endedAt,
    this.startLatitude,
    this.startLongitude,
    this.lastLatitude,
    this.lastLongitude,
    this.lastAccuracy,
    this.pointsCount = 0,
    this.notes,
  });

  factory TrackingSession.fromJson(Map<String, dynamic> json) =>
      TrackingSession(
        id: _asInt(json['id']) ?? 0,
        bookerUserId: _asInt(json['booker_user_id']) ?? 0,
        status: json['status']?.toString() ?? 'active',
        startedAt: json['started_at']?.toString() ?? '',
        endedAt: json['ended_at']?.toString(),
        startLatitude: _asDouble(json['start_latitude']),
        startLongitude: _asDouble(json['start_longitude']),
        lastLatitude: _asDouble(json['last_latitude']),
        lastLongitude: _asDouble(json['last_longitude']),
        lastAccuracy: _asDouble(json['last_accuracy']),
        pointsCount: _asInt(json['points_count']) ?? 0,
        notes: json['notes']?.toString(),
      );

  final int id;
  final int bookerUserId;
  final String status;
  final String startedAt;
  final String? endedAt;
  final double? startLatitude;
  final double? startLongitude;
  final double? lastLatitude;
  final double? lastLongitude;
  final double? lastAccuracy;
  final int pointsCount;
  final String? notes;

  bool get isActive => status == 'active';

  Map<String, dynamic> toJson() => {
        'id': id,
        'booker_user_id': bookerUserId,
        'status': status,
        'started_at': startedAt,
        'ended_at': endedAt,
        'start_latitude': startLatitude,
        'start_longitude': startLongitude,
        'last_latitude': lastLatitude,
        'last_longitude': lastLongitude,
        'last_accuracy': lastAccuracy,
        'points_count': pointsCount,
        'notes': notes,
      };
}

/// One GPS point captured on the device and queued/synced to
/// `POST /api/booker/tracking/points` or `/points/batch`.
class TrackingPoint {
  const TrackingPoint({
    required this.clientEventId,
    required this.sessionId,
    required this.latitude,
    required this.longitude,
    required this.capturedAt,
    this.accuracy,
    this.speed,
    this.heading,
    this.sequenceNo,
    this.receivedAt,
    this.poorAccuracy = false,
  });

  factory TrackingPoint.fromJson(Map<String, dynamic> json) => TrackingPoint(
        clientEventId: json['client_event_id']?.toString() ??
            'srv-${json['id'] ?? ''}',
        sessionId: _asInt(json['session_id']) ?? 0,
        latitude: _asDouble(json['latitude']) ?? 0,
        longitude: _asDouble(json['longitude']) ?? 0,
        accuracy: _asDouble(json['accuracy']),
        speed: _asDouble(json['speed']),
        heading: _asDouble(json['heading']),
        sequenceNo: _asInt(json['sequence_no']),
        capturedAt: json['captured_at']?.toString() ?? '',
        receivedAt: json['received_at']?.toString(),
        poorAccuracy: json['poor_accuracy'] == true ||
            ((_asDouble(json['accuracy']) ?? 0) > 50.0),
      );

  final String clientEventId;
  final int sessionId;
  final double latitude;
  final double longitude;
  final double? accuracy;
  final double? speed;
  final double? heading;
  final int? sequenceNo;
  final String capturedAt;
  final String? receivedAt;
  final bool poorAccuracy;

  Map<String, dynamic> toApiJson() => {
        'client_event_id': clientEventId,
        'session_id': sessionId,
        'latitude': latitude,
        'longitude': longitude,
        if (accuracy != null) 'accuracy': accuracy,
        if (speed != null) 'speed': speed,
        if (heading != null) 'heading': heading,
        if (sequenceNo != null) 'sequence_no': sequenceNo,
        'captured_at': capturedAt,
      };

  Map<String, dynamic> toStorageJson() => {
        ...toApiJson(),
        if (receivedAt != null) 'received_at': receivedAt,
        'poor_accuracy': poorAccuracy,
      };
}

/// Result of `POST /api/booker/tracking/points/batch`.
class BatchPointSyncResult {
  const BatchPointSyncResult({
    required this.accepted,
    required this.duplicates,
    required this.rejected,
    this.serverTime,
  });

  factory BatchPointSyncResult.fromJson(Map<String, dynamic> json) {
    final rawRej = json['rejected'];
    final rejected = <Map<String, dynamic>>[];
    if (rawRej is List) {
      for (final item in rawRej) {
        if (item is Map<String, dynamic>) rejected.add(item);
      }
    }
    return BatchPointSyncResult(
      accepted: _asInt(json['accepted']) ?? 0,
      duplicates: _asInt(json['duplicates']) ?? 0,
      rejected: rejected,
      serverTime: json['server_time']?.toString(),
    );
  }

  final int accepted;
  final int duplicates;
  final List<Map<String, dynamic>> rejected;
  final String? serverTime;
}

/// Assigned territory from `GET /api/booker/tracking/territories`.
class TrackingTerritory {
  const TrackingTerritory({
    required this.id,
    required this.name,
    this.code,
    this.color = '#0F766E',
    this.description,
    this.boundaryGeoJson,
    this.bookingDays = const [],
    this.effectiveFrom,
    this.effectiveTo,
    this.shopCount,
  });

  factory TrackingTerritory.fromJson(Map<String, dynamic> json) {
    final rawDays = json['booking_days'];
    final days = rawDays is List
        ? rawDays.map((e) => e.toString()).toList()
        : const <String>[];
    final rawBoundary = json['boundary_geojson'];
    final boundary = rawBoundary is Map<String, dynamic>
        ? rawBoundary
        : (rawBoundary is Map ? Map<String, dynamic>.from(rawBoundary) : null);
    return TrackingTerritory(
      id: _asInt(json['id']) ?? 0,
      name: json['name']?.toString() ?? '',
      code: json['code']?.toString(),
      color: json['color']?.toString() ?? '#0F766E',
      description: json['description']?.toString(),
      boundaryGeoJson: boundary,
      bookingDays: days,
      effectiveFrom: json['effective_from']?.toString(),
      effectiveTo: json['effective_to']?.toString(),
      shopCount: _asInt(json['shop_count']),
    );
  }

  final int id;
  final String name;
  final String? code;
  final String color;
  final String? description;
  final Map<String, dynamic>? boundaryGeoJson;
  final List<String> bookingDays;
  final String? effectiveFrom;
  final String? effectiveTo;
  final int? shopCount;

  Map<String, dynamic> toJson() => {
        'id': id,
        'name': name,
        'code': code,
        'color': color,
        'description': description,
        'boundary_geojson': boundaryGeoJson,
        'booking_days': bookingDays,
        'effective_from': effectiveFrom,
        'effective_to': effectiveTo,
        if (shopCount != null) 'shop_count': shopCount,
      };
}

/// Shop visit record from `POST /api/booker/visits/check-in`,
/// `check-out`, and `GET /api/booker/visits`.
class ShopVisit {
  const ShopVisit({
    required this.id,
    required this.bookerUserId,
    required this.customerId,
    required this.status,
    required this.arrivedAt,
    this.areaId,
    this.sessionId,
    this.departedAt,
    this.arrivalLatitude,
    this.arrivalLongitude,
    this.accuracy,
    this.distanceFromShopM,
    this.geofenceMatched = false,
    this.orderRequestId,
    this.notes,
    this.shopName,
    this.areaName,
    this.clientCheckinEventId,
  });

  factory ShopVisit.fromJson(Map<String, dynamic> json) => ShopVisit(
        id: _asInt(json['id']) ?? 0,
        bookerUserId: _asInt(json['booker_user_id']) ?? 0,
        customerId: _asInt(json['customer_id']) ?? 0,
        areaId: _asInt(json['area_id']),
        sessionId: _asInt(json['session_id']),
        status: json['status']?.toString() ?? 'checked_in',
        arrivedAt: json['arrived_at']?.toString() ?? '',
        departedAt: json['departed_at']?.toString(),
        arrivalLatitude: _asDouble(json['arrival_latitude']),
        arrivalLongitude: _asDouble(json['arrival_longitude']),
        accuracy: _asDouble(json['accuracy']),
        distanceFromShopM: _asDouble(json['distance_from_shop_m']),
        geofenceMatched:
            json['geofence_matched'] == 1 || json['geofence_matched'] == true,
        orderRequestId: _asInt(json['order_request_id']),
        notes: json['notes']?.toString(),
        shopName: json['shop_name']?.toString(),
        areaName: json['area_name']?.toString(),
        clientCheckinEventId: json['client_checkin_event_id']?.toString(),
      );

  final int id;
  final int bookerUserId;
  final int customerId;
  final int? areaId;
  final int? sessionId;
  final String status;
  final String arrivedAt;
  final String? departedAt;
  final double? arrivalLatitude;
  final double? arrivalLongitude;
  final double? accuracy;
  final double? distanceFromShopM;
  final bool geofenceMatched;
  final int? orderRequestId;
  final String? notes;
  final String? shopName;
  final String? areaName;
  final String? clientCheckinEventId;

  bool get isCheckedIn => status == 'checked_in';
  bool get isCheckedOut => status == 'checked_out';
  bool get hasOrder => orderRequestId != null;

  String get displayStateLabel {
    if (isCheckedOut) {
      return hasOrder ? 'Visit completed · Order booked' : 'Visit completed';
    }
    if (isCheckedIn) {
      return hasOrder ? 'Order booked' : 'Arrived';
    }
    return 'Not visited';
  }

  ShopVisit copyWith({
    String? status,
    String? departedAt,
    int? orderRequestId,
    String? notes,
  }) =>
      ShopVisit(
        id: id,
        bookerUserId: bookerUserId,
        customerId: customerId,
        areaId: areaId,
        sessionId: sessionId,
        status: status ?? this.status,
        arrivedAt: arrivedAt,
        departedAt: departedAt ?? this.departedAt,
        arrivalLatitude: arrivalLatitude,
        arrivalLongitude: arrivalLongitude,
        accuracy: accuracy,
        distanceFromShopM: distanceFromShopM,
        geofenceMatched: geofenceMatched,
        orderRequestId: orderRequestId ?? this.orderRequestId,
        notes: notes ?? this.notes,
        shopName: shopName,
        areaName: areaName,
        clientCheckinEventId: clientCheckinEventId,
      );

  Map<String, dynamic> toJson() => {
        'id': id,
        'booker_user_id': bookerUserId,
        'customer_id': customerId,
        'area_id': areaId,
        'session_id': sessionId,
        'status': status,
        'arrived_at': arrivedAt,
        'departed_at': departedAt,
        'arrival_latitude': arrivalLatitude,
        'arrival_longitude': arrivalLongitude,
        'accuracy': accuracy,
        'distance_from_shop_m': distanceFromShopM,
        'geofence_matched': geofenceMatched ? 1 : 0,
        'order_request_id': orderRequestId,
        'notes': notes,
        'shop_name': shopName,
        'area_name': areaName,
        'client_checkin_event_id': clientCheckinEventId,
      };
}
