import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:go_router/go_router.dart';
import '../models.dart';
import '../services/booker_http.dart';
import '../services/catalogue_repository.dart';
import '../state/app_state.dart';
import '../widgets/common.dart';

/// D1 — Product catalogue for the current shop. LIVE data only
/// (contract §4.2 `GET /api/booker/catalogue`): the full paginated
/// pull is cached locally and searched/filtered in memory — no network
/// per keystroke, no sample products anywhere in this flow.
///
/// Prices are the server-resolved booker prices for this shop
/// (`pack_price` + `price_source`); stock is the server's
/// `available_packs` with `stock_as_of`. Over-stock is a warning,
/// never a clamp (Q4). A product with no valid pack shows "Pack
/// information unavailable" and cannot be ordered.
class CatalogueScreen extends StatefulWidget {
  const CatalogueScreen({super.key, required this.shopId});

  final String shopId;

  @override
  State<CatalogueScreen> createState() => _CatalogueScreenState();
}

class _CatalogueScreenState extends State<CatalogueScreen> {
  String _query = '';
  String? _category;
  String? _brand;
  StockFilter _stock = StockFilter.all;
  bool _loading = true;
  bool _syncing = false;
  int _fetched = 0;
  int _total = 0;
  BookerHttpFailure? _error;
  Timer? _debounce;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => _ensureData());
  }

  @override
  void dispose() {
    _debounce?.cancel();
    super.dispose();
  }

  Future<void> _ensureData() async {
    final state = AppStateScope.of(context);
    final shop = state.shopsRepo.shopById(widget.shopId);
    // Shop-first (§6.1): browsing this shop's catalogue with a
    // non-empty cart for another shop asks save-as-draft / discard /
    // cancel first — never silently transfers the cart.
    if (shop != null && state.shopSwitchNeedsGuard(shop)) {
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
      if (!mounted) return;
      if (choice == null || choice == 'cancel') {
        context.pop();
        return;
      }
      if (choice == 'save') {
        await state.saveDraftAndSwitch(shop);
      } else {
        state.discardAndSwitch(shop);
      }
    } else if (shop != null) {
      state.startOrderFor(shop);
    }
    final repo = state.catalogueRepo;
    if (repo.hasData) {
      setState(() => _loading = false);
      return;
    }
    await _sync(full: true);
  }

  Future<void> _sync({bool full = false}) async {
    final state = AppStateScope.of(context);
    final shop = state.shopsRepo.shopById(widget.shopId);
    setState(() {
      _loading = true;
      _syncing = false;
      _error = null;
      _fetched = 0;
      _total = 0;
    });
    if (shop == null) {
      // Unknown shop id: an error state, never a fallback shop.
      setState(() {
        _loading = false;
        _error = BookerHttpFailure(
          'not_found',
          'That shop was not found on this phone. Sync your shops and '
          'try again.',
          status: 404,
        );
      });
      return;
    }
    if (!state.transportConfigured) {
      setState(() => _loading = false);
      return; // _error stays null: the not-configured card renders.
    }
    if (!state.paired) {
      setState(() {
        _loading = false;
        _error = BookerHttpFailure(
          'session_expired',
          'Sign in to sync the catalogue.',
          status: 401,
        );
      });
      return;
    }
    setState(() => _syncing = true);
    try {
      final outcome = await state.syncCatalogueAndShops(
        customerId: shop.serverId,
        forceFullCatalogue: full,
        onCatalogueProgress: (fetched, total) {
          if (mounted) {
            setState(() {
              _fetched = fetched;
              _total = total;
            });
          }
        },
      );
      if (!mounted) return;
      setState(() {
        _loading = false;
        _syncing = false;
        _fetched = outcome.fetched;
        _total = outcome.total;
      });
      if (outcome.partial && mounted) {
        showAppSnack(
          context,
          'Catalogue partially synced — ${outcome.fetched} of '
          '${outcome.total} products. Retry to finish the sync.',
        );
      }
    } on BookerHttpFailure catch (e) {
      if (!mounted) return;
      if (e.code == 'session_expired') {
        await state.handleSessionExpired();
      }
      setState(() {
        _loading = false;
        _syncing = false;
        _error = e;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _syncing = false;
        _error = BookerHttpFailure(
          'server_error',
          'The catalogue could not be synced.',
        );
      });
    }
  }

  void _onQueryChanged(String v) {
    _debounce?.cancel();
    _debounce = Timer(const Duration(milliseconds: 200), () {
      if (mounted) setState(() => _query = v);
    });
  }

  @override
  Widget build(BuildContext context) {
    final state = AppStateScope.of(context);
    final shop = state.shopsRepo.shopById(widget.shopId);
    final repo = state.catalogueRepo;
    final results = repo.hasData
        ? repo.search(
            query: _query,
            category: _category,
            brand: _brand,
            stock: _stock,
          )
        : <Product>[];

    return Scaffold(
      appBar: AppBar(
        title: Text(shop?.name ?? 'Catalogue'),
        actions: [
          IconButton(
            icon: Badge(
              label: Text('${state.cartLineCount}'),
              isLabelVisible: state.cartLineCount > 0,
              child: const Icon(Icons.shopping_cart_outlined),
            ),
            onPressed: () => context.push('/cart'),
            tooltip: 'Cart',
          ),
        ],
      ),
      body: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 4, 16, 8),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  shop == null
                      ? 'Shop not found'
                      : 'Order for this shop · ${state.lastSyncLabel}',
                  style: TextStyle(
                    color: Theme.of(context).colorScheme.onSurfaceVariant,
                  ),
                ),
                if (repo.stockAsOf != null)
                  Text(
                    'Stock as of ${repo.stockAsOf}',
                    style: TextStyle(
                      fontSize: 12,
                      color: Theme.of(context).colorScheme.onSurfaceVariant,
                    ),
                  ),
                const SizedBox(height: 12),
                TextField(
                  decoration: const InputDecoration(
                    hintText: 'Search name, code, barcode, brand…',
                    prefixIcon: Icon(Icons.search),
                  ),
                  onChanged: _onQueryChanged,
                ),
                const SizedBox(height: 8),
                SingleChildScrollView(
                  scrollDirection: Axis.horizontal,
                  child: Row(
                    children: [
                      ChoiceChip(
                        label: const Text('All'),
                        selected: _category == null,
                        onSelected: (_) =>
                            setState(() => _category = null),
                      ),
                      ...repo.categories.map(
                        (c) => Padding(
                          padding: const EdgeInsets.only(left: 8),
                          child: ChoiceChip(
                            label: Text(c.name),
                            selected: _category == c.name,
                            onSelected: (_) => setState(
                              () => _category =
                                  _category == c.name ? null : c.name,
                            ),
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 8),
                Row(
                  children: [
                    Expanded(
                      child: DropdownButtonFormField<String>(
                        initialValue: _brand,
                        isExpanded: true,
                        decoration: const InputDecoration(
                          labelText: 'Brand',
                          isDense: true,
                        ),
                        items: [
                          const DropdownMenuItem<String>(
                            value: null,
                            child: Text(
                              'All brands',
                              overflow: TextOverflow.ellipsis,
                            ),
                          ),
                          ...repo.brands.map(
                            (b) => DropdownMenuItem<String>(
                              value: b.name,
                              child: Text(
                                b.name,
                                overflow: TextOverflow.ellipsis,
                              ),
                            ),
                          ),
                        ],
                        onChanged: (v) => setState(() => _brand = v),
                      ),
                    ),
                    const SizedBox(width: 8),
                    Expanded(
                      child: DropdownButtonFormField<StockFilter>(
                        initialValue: _stock,
                        isExpanded: true,
                        decoration: const InputDecoration(
                          labelText: 'Stock',
                          isDense: true,
                        ),
                        items: const [
                          DropdownMenuItem(
                            value: StockFilter.all,
                            child: Text(
                              'All stock',
                              overflow: TextOverflow.ellipsis,
                            ),
                          ),
                          DropdownMenuItem(
                            value: StockFilter.inStock,
                            child: Text(
                              'In stock',
                              overflow: TextOverflow.ellipsis,
                            ),
                          ),
                          DropdownMenuItem(
                            value: StockFilter.lowStock,
                            child: Text(
                              'Low stock',
                              overflow: TextOverflow.ellipsis,
                            ),
                          ),
                          DropdownMenuItem(
                            value: StockFilter.outOfStock,
                            child: Text(
                              'Out of stock',
                              overflow: TextOverflow.ellipsis,
                            ),
                          ),
                        ],
                        onChanged: (v) =>
                            setState(() => _stock = v ?? StockFilter.all),
                      ),
                    ),
                  ],
                ),
                if (repo.partialSync) ...[
                  const SizedBox(height: 8),
                  _WarningBanner(
                    text: 'Catalogue partially synced — some products may '
                        'be missing. Pull to retry.',
                    onRetry: () => _sync(full: true),
                  ),
                ],
              ],
            ),
          ),
          Expanded(child: _body(state, shop, results)),
          // Bottom bar: lines/packs + Estimated total + Review.
          // Gesture-bar safe (2026-12-05 audit).
          Container(
            padding: bottomActionPadding(context),
            decoration: BoxDecoration(
              color: Theme.of(context).colorScheme.surface,
              border: Border(
                top: BorderSide(
                  color: Theme.of(context).colorScheme.outline,
                ),
              ),
            ),
            child: Row(
              children: [
                Expanded(
                  child: Text(
                    '${state.cartLineCount} lines · '
                    '${state.cartPackCount} packs | '
                    'Estimated total ${formatMoney(state.cartTotal)}',
                    style: const TextStyle(fontWeight: FontWeight.w600),
                  ),
                ),
                const SizedBox(width: 12),
                FilledButton.icon(
                  onPressed: () => context.push('/cart'),
                  icon: const Icon(Icons.arrow_forward),
                  label: const Text('Review Order'),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _body(AppState state, Shop? shop, List<Product> results) {
    if (_loading) return _loadingBody();
    if (_error != null) return _errorBody(_error!);
    if (shop == null) {
      return const _ActionState(
        icon: Icons.store_outlined,
        title: 'Shop not found',
        body: 'That shop is not on this phone. Sync your shops and try '
            'again.',
      );
    }
    if (!state.catalogueRepo.hasData) {
      return _ActionState(
        icon: Icons.inventory_2_outlined,
        title: 'Catalogue is empty',
        body: 'The shop computer returned no products. If the shop has '
            'products, try syncing again.',
        actionLabel: 'Retry sync',
        onAction: () => _sync(full: true),
      );
    }
    if (results.isEmpty) {
      return _ActionState(
        icon: Icons.search_off_outlined,
        title: 'No products match your search.',
        body: 'Try a different name, code or barcode, or clear the '
            'filters.',
        actionLabel: 'Clear search & filters',
        onAction: () => setState(() {
          _query = '';
          _category = null;
          _brand = null;
          _stock = StockFilter.all;
        }),
      );
    }
    return RefreshIndicator(
      onRefresh: () => _sync(),
      child: ListView.builder(
        padding: const EdgeInsets.symmetric(horizontal: 16),
        itemCount: results.length,
        itemBuilder: (context, i) => _ProductRow(product: results[i]),
      ),
    );
  }

  Widget _loadingBody() {
    return ListView(
      padding: const EdgeInsets.symmetric(horizontal: 16),
      children: [
        if (_syncing && _total > 0) ...[
          LinearProgressIndicator(
            value: _total > 0 ? _fetched / _total : null,
          ),
          const SizedBox(height: 8),
          Text(
            'Syncing products… $_fetched of $_total',
            style: const TextStyle(fontWeight: FontWeight.w600),
          ),
          const SizedBox(height: 12),
        ] else ...[
          const LinearProgressIndicator(),
          const SizedBox(height: 8),
          const Text('Loading catalogue…'),
          const SizedBox(height: 12),
        ],
        for (var i = 0; i < 6; i++)
          const Card(
            child: SizedBox(height: 96, child: _SkeletonRow()),
          ),
      ],
    );
  }

  Widget _errorBody(BookerHttpFailure error) {
    final isSession = error.code == 'session_expired';
    final isUnreachable = error.code == 'server_unreachable';
    return _ActionState(
      icon: isSession
          ? Icons.lock_outline
          : isUnreachable
              ? Icons.cloud_off_outlined
              : Icons.error_outline,
      title: isSession
          ? 'Your session expired'
          : isUnreachable
              ? 'Shop computer did not answer'
              : 'Catalogue could not sync',
      body: error.message,
      actionLabel: isSession ? 'Sign in again' : 'Retry sync',
      onAction: isSession
          ? () => context.push('/pin')
          : () => _sync(full: true),
    );
  }
}

class _SkeletonRow extends StatelessWidget {
  const _SkeletonRow();

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Padding(
      padding: const EdgeInsets.all(12),
      child: Row(
        children: [
          Container(
            width: 56,
            height: 56,
            decoration: BoxDecoration(
              color: scheme.surfaceContainerHigh,
              borderRadius: BorderRadius.circular(12),
            ),
          ),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisAlignment: MainAxisAlignment.center,
              children: [
                Container(
                  height: 14,
                  width: 180,
                  color: scheme.surfaceContainerHigh,
                ),
                const SizedBox(height: 8),
                Container(
                  height: 12,
                  width: 120,
                  color: scheme.surfaceContainerHigh,
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _WarningBanner extends StatelessWidget {
  const _WarningBanner({required this.text, required this.onRetry});

  final String text;
  final VoidCallback onRetry;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.all(10),
      decoration: BoxDecoration(
        color: KarobarColors.warningBg,
        borderRadius: BorderRadius.circular(12),
      ),
      child: Row(
        children: [
          const Icon(
            Icons.warning_amber_rounded,
            color: KarobarColors.warningText,
          ),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              text,
              style: const TextStyle(color: KarobarColors.warningText),
            ),
          ),
          TextButton(onPressed: onRetry, child: const Text('Retry')),
        ],
      ),
    );
  }
}

class _ActionState extends StatelessWidget {
  const _ActionState({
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
    // Scrollable: on a short viewport (or with large text scaling)
    // the icon + title + body + button do not fit the Expanded
    // above the bottom bar — scroll instead of overflowing
    // (2026-12-05 audit: the error state overflowed by 105px).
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

class _ProductRow extends StatelessWidget {
  const _ProductRow({required this.product});

  final Product product;

  @override
  Widget build(BuildContext context) {
    final state = product.stockState;
    final canOrder = product.hasValidPack && product.inStock;
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                InkWell(
                  onTap: () => context.push('/product/${product.id}'),
                  child: ProductTile(product: product),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: InkWell(
                    onTap: () => context.push('/product/${product.id}'),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          product.name,
                          style: Theme.of(context).textTheme.titleMedium,
                        ),
                        Text(
                          '${product.generic.isEmpty ? '' : '${product.generic} · '}${product.code}',
                          style: TextStyle(
                            color: Theme.of(context)
                                .colorScheme
                                .onSurfaceVariant,
                            fontSize: 13,
                          ),
                        ),
                        if (product.brand.isNotEmpty ||
                            product.category.isNotEmpty)
                          Text(
                            [
                              if (product.brand.isNotEmpty) product.brand,
                              if (product.category.isNotEmpty)
                                product.category,
                            ].join(' · '),
                            style: const TextStyle(fontSize: 13),
                          ),
                        Text(
                          product.packDefinition,
                          style: const TextStyle(fontSize: 13),
                        ),
                        const SizedBox(height: 4),
                        Text(
                          product.priceKnown
                              ? '${formatMoney(product.packPrice)}/pack · '
                                  '${product.stockLabel}'
                              : 'Price unavailable · ${product.stockLabel}',
                          style: TextStyle(
                            fontWeight: FontWeight.w600,
                            color: state == StockState.outOfStock ||
                                    state == StockState.packInvalid
                                ? Theme.of(context).colorScheme.error
                                : null,
                          ),
                        ),
                        Text(
                          'Unit ${formatMoney(product.unitPrice)} · '
                          '${product.unitsAvailable} units',
                          style: const TextStyle(fontSize: 13),
                        ),
                      ],
                    ),
                  ),
                ),
                const SizedBox(width: 8),
                FilledButton.icon(
                  onPressed: canOrder
                      ? () => showQuantitySheet(context, product)
                      : null,
                  icon: const Icon(Icons.add),
                  label: Text(
                    !product.hasValidPack
                        ? 'No pack info'
                        : product.inStock
                            ? 'Add'
                            : 'Out of stock',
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

/// D4 — Product detail (full screen), live data only.
class ProductDetailScreen extends StatelessWidget {
  const ProductDetailScreen({super.key, required this.productId});

  final String productId;

  @override
  Widget build(BuildContext context) {
    final state = AppStateScope.of(context);
    final product = state.catalogueRepo.productById(productId);
    if (product == null) {
      return Scaffold(
        appBar: AppBar(title: const Text('Product')),
        body: const _ActionState(
          icon: Icons.search_off_outlined,
          title: 'Product not found',
          body: 'That product is not in the synced catalogue. Sync the '
              'catalogue and try again.',
        ),
      );
    }
    final canOrder = product.hasValidPack && product.inStock;
    return Scaffold(
      appBar: AppBar(title: Text(product.name)),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          Center(child: ProductTile(product: product, size: 120)),
          const SizedBox(height: 16),
          Text(
            product.name,
            style: Theme.of(context).textTheme.headlineMedium,
            textAlign: TextAlign.center,
          ),
          Text(
            '${product.generic.isEmpty ? '' : '${product.generic} · '}${product.code}',
            textAlign: TextAlign.center,
            style: TextStyle(
              color: Theme.of(context).colorScheme.onSurfaceVariant,
            ),
          ),
          if (product.barcode.isNotEmpty)
            Text(
              'Barcode: ${product.barcode}',
              textAlign: TextAlign.center,
              style: TextStyle(
                color: Theme.of(context).colorScheme.onSurfaceVariant,
              ),
            ),
          const SizedBox(height: 16),
          Card(
            child: Padding(
              padding: const EdgeInsets.all(16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(product.packDefinition),
                  const SizedBox(height: 4),
                  Text(
                    product.priceKnown
                        ? '${formatMoney(product.packPrice)}/pack · '
                            '${product.stockLabel}'
                        : 'Price unavailable · ${product.stockLabel}',
                    style: const TextStyle(fontWeight: FontWeight.w600),
                  ),
                  Text(
                    'Unit ${formatMoney(product.unitPrice)} · '
                    '${product.unitsAvailable} units available',
                  ),
                  if (product.priceSource.isNotEmpty) ...[
                    const SizedBox(height: 4),
                    Text(
                      'Price source: ${product.priceSource}',
                      style: const TextStyle(fontSize: 13),
                    ),
                  ],
                  const SizedBox(height: 8),
                  Text(
                    'Stock as of ${product.stockAsOf ?? '—'} · '
                    '${state.lastSyncLabel}. No batch or expiry data is '
                    'shown to bookers.',
                    style: const TextStyle(fontSize: 13),
                  ),
                  if (!product.hasValidPack) ...[
                    const SizedBox(height: 12),
                    const Text(
                      'Pack information unavailable — this product cannot '
                      'be ordered until the shop corrects its pack size.',
                      style: TextStyle(
                        fontSize: 13,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ],
                ],
              ),
            ),
          ),
          const SizedBox(height: 16),
          // 2026-12-05 audit: the screen had TWO buttons doing the
          // identical thing ("Open quantity sheet" + "Go to quantity
          // entry"). One button only.
          FilledButton.icon(
            onPressed: canOrder
                ? () => showQuantitySheet(context, product)
                : null,
            icon: const Icon(Icons.add_shopping_cart_outlined),
            label: const Text('Open quantity sheet'),
          ),
        ],
      ),
    );
  }
}

/// D4 sheet + D5 quantity entry (bottom sheet over D1/D4).
Future<void> showQuantitySheet(BuildContext context, Product product) {
  return showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    shape: const RoundedRectangleBorder(
      borderRadius: BorderRadius.vertical(top: Radius.circular(28)),
    ),
    builder: (context) => QuantitySheet(product: product),
  );
}

class QuantitySheet extends StatefulWidget {
  const QuantitySheet({super.key, required this.product});

  final Product product;

  @override
  State<QuantitySheet> createState() => _QuantitySheetState();
}

class _QuantitySheetState extends State<QuantitySheet> {
  UnitKind _unit = UnitKind.pack;
  int _qty = 0;
  bool _showKeypad = false;

  Product get _product => widget.product;
  double get _lineTotal => _qty * _product.priceFor(_unit);
  bool get _overStock => _qty > _product.availableFor(_unit);

  void _appendDigit(String d) {
    setState(() {
      final next = int.tryParse('$_qty$d') ?? _qty;
      if (next <= 9999) _qty = next;
    });
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Padding(
      padding: EdgeInsets.only(
        left: 20,
        right: 20,
        top: 12,
        // Keyboard inset + gesture-bar inset: the sheet's buttons
        // never hide behind the Android gesture navigation bar
        // (2026-12-05 audit).
        bottom: MediaQuery.of(context).viewInsets.bottom +
            MediaQuery.of(context).viewPadding.bottom +
            20,
      ),
      child: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Center(
              child: Container(
                width: 40,
                height: 4,
                decoration: BoxDecoration(
                  color: scheme.outline,
                  borderRadius: BorderRadius.circular(2),
                ),
              ),
            ),
            const SizedBox(height: 16),
            Row(
              children: [
                ProductTile(product: _product),
                const SizedBox(width: 12),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        _product.name,
                        style: Theme.of(context).textTheme.titleMedium,
                      ),
                      Text(_product.packDefinition),
                      Text(
                        '${formatMoney(_product.packPrice)}/pack · '
                        'Unit ${formatMoney(_product.unitPrice)}',
                        style: const TextStyle(fontSize: 13),
                      ),
                    ],
                  ),
                ),
              ],
            ),
            const SizedBox(height: 16),
            // Packs / Units segmented switcher.
            SegmentedButton<UnitKind>(
              segments: const [
                ButtonSegment(
                  value: UnitKind.pack,
                  label: Text('Packs'),
                  icon: Icon(Icons.inventory_2_outlined),
                ),
                ButtonSegment(
                  value: UnitKind.unit,
                  label: Text('Units'),
                  icon: Icon(Icons.circle_outlined),
                ),
              ],
              selected: {_unit},
              onSelectionChanged: (s) => setState(() {
                _unit = s.first;
                _qty = 0;
              }),
            ),
            const SizedBox(height: 16),
            Row(
              mainAxisAlignment: MainAxisAlignment.spaceBetween,
              children: [
                QtyStepper(
                  qty: _qty,
                  unitLabel: _unit.singular,
                  onChanged: (q) => setState(
                    () => _qty = q.clamp(0, 9999),
                  ),
                ),
                TextButton.icon(
                  onPressed: () =>
                      setState(() => _showKeypad = !_showKeypad),
                  icon: const Icon(Icons.keyboard_outlined),
                  label: const Text('Keypad'),
                ),
              ],
            ),
            if (_showKeypad) ...[
              const SizedBox(height: 8),
              _keypad(),
            ],
            const SizedBox(height: 12),
            Text(
              'Line total: ${formatMoney(_lineTotal)}',
              style: Theme.of(context).textTheme.titleMedium,
            ),
            Text(
              '${_product.availableFor(_unit)} ${_unit.label} available',
              style: TextStyle(
                color: _overStock
                    ? Theme.of(context).colorScheme.error
                    : scheme.onSurfaceVariant,
              ),
            ),
            if (_overStock) ...[
              const SizedBox(height: 12),
              const OverStockWarning(),
            ],
            if (_product.scheme != null) ...[
              const SizedBox(height: 12),
              SchemeBadge(scheme: _product.scheme!),
            ],
            const SizedBox(height: 16),
            FilledButton(
              // Disabled at quantity 0 (v2.3).
              onPressed: _qty == 0
                  ? null
                  : () {
                      AppStateScope.of(context).addToCart(
                        _product,
                        _unit,
                        _qty,
                      );
                      Navigator.of(context).pop();
                      showAppSnack(
                        context,
                        'Product added — $_qty ${_unit.label}',
                      );
                    },
              child: const Text('Add to order'),
            ),
            const SizedBox(height: 8),
            TextButton(
              onPressed: () => Navigator.of(context).pop(),
              child: const Text('Cancel'),
            ),
          ],
        ),
      ),
    );
  }

  Widget _keypad() {
    return Column(
      children: [
        for (final row in [
          ['1', '2', '3'],
          ['4', '5', '6'],
          ['7', '8', '9'],
          ['C', '0', '⌫'],
        ])
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 3),
            child: Row(
              mainAxisAlignment: MainAxisAlignment.center,
              children: row.map((d) {
                return Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 5),
                  child: OutlinedButton(
                    onPressed: () {
                      if (d == 'C') {
                        setState(() => _qty = 0);
                      } else if (d == '⌫') {
                        setState(() => _qty = _qty ~/ 10);
                      } else {
                        _appendDigit(d);
                      }
                    },
                    style: OutlinedButton.styleFrom(
                      minimumSize: const Size(72, 48),
                    ),
                    // Backspace is a real icon, not a text glyph
                    // (2026-12-05 audit).
                    child: d == '⌫'
                        ? const Icon(Icons.backspace_outlined)
                        : Text(d, style: const TextStyle(fontSize: 18)),
                  ),
                );
              }).toList(),
            ),
          ),
      ],
    );
  }
}
