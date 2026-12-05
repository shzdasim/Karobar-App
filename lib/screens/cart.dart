import 'package:material_ui/material_ui.dart';
import 'package:go_router/go_router.dart';
import '../models.dart';
import '../state/app_state.dart';
import '../widgets/common.dart';

/// D6 — Cart / current order. Entering with 0 lines shows D7 instead.
/// Live draft only: the cart is the working [OrderDraft] for one real
/// assigned shop, persisted after every change (survives app closure).
class CartScreen extends StatelessWidget {
  const CartScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final state = AppStateScope.of(context);
    if (state.cartLineCount == 0) return const EmptyCartScreen();
    final shop = state.currentShop;
    return Scaffold(
      appBar: AppBar(title: const Text('Cart')),
      body: Column(
        children: [
          if (shop != null)
            ListTile(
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
              title: Text(shop.name),
              subtitle: const Text(
                'Draft — not submitted · Cart belongs to this shop only',
              ),
              trailing: const Icon(Icons.chevron_right),
              onTap: () => context.push('/shops/${shop.id}'),
            ),
          Expanded(
            child: ListView.builder(
              padding: const EdgeInsets.symmetric(horizontal: 16),
              itemCount: state.cartLines.length,
              itemBuilder: (context, i) {
                final line = state.cartLines[i];
                return _CartLineCard(line: line);
              },
            ),
          ),
          Padding(
            // Gesture-bar safe (2026-12-05 audit).
            padding: bottomActionPadding(context),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                TextField(
                  decoration: const InputDecoration(
                    labelText: 'Delivery note (for the order desk)',
                    hintText: 'Optional note…',
                    prefixIcon: Icon(Icons.edit_note_outlined),
                  ),
                  onChanged: (v) => state.setOrderNote(v),
                ),
                const SizedBox(height: 12),
                Row(
                  children: [
                    Expanded(
                      child: Text(
                        '${state.cartLineCount} products · '
                        '${state.cartPackCount} packs · '
                        '${state.cartUnitCount} units',
                      ),
                    ),
                    const SizedBox(width: 8),
                    Text(
                      formatMoney(state.cartTotal),
                      style: const TextStyle(
                        fontSize: 20,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 4),
                const Text(
                  'Estimated order total — never "Invoice total". '
                  'No invoice exists yet.',
                  style: TextStyle(fontSize: 12),
                ),
                if (state.cartHasOverStockWarning) ...[
                  const SizedBox(height: 8),
                  const Text(
                    'Some lines need stock confirmation — the order desk '
                    'confirms availability.',
                    style: TextStyle(fontSize: 12),
                  ),
                ],
                const SizedBox(height: 12),
                OutlinedButton.icon(
                  onPressed: () {
                    final shopId = state.currentShop?.id;
                    if (shopId == null) {
                      context.go('/shops');
                    } else {
                      context.push('/catalogue/$shopId');
                    }
                  },
                  icon: const Icon(Icons.add),
                  label: const Text('Add more products'),
                ),
                const SizedBox(height: 8),
                FilledButton.icon(
                  onPressed: () => context.push('/review'),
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
}

class _CartLineCard extends StatefulWidget {
  const _CartLineCard({required this.line});

  final CartLine line;

  @override
  State<_CartLineCard> createState() => _CartLineCardState();
}

class _CartLineCardState extends State<_CartLineCard> {
  late final TextEditingController _qtyController;

  @override
  void initState() {
    super.initState();
    _qtyController =
        TextEditingController(text: '${widget.line.qty}');
  }

  @override
  void didUpdateWidget(covariant _CartLineCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.line.qty.toString() != _qtyController.text) {
      _qtyController.text = '${widget.line.qty}';
    }
  }

  @override
  void dispose() {
    _qtyController.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final state = AppStateScope.of(context);
    final line = widget.line;
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Expanded(
                  child: Text(
                    line.product.name,
                    style: Theme.of(context).textTheme.titleMedium,
                  ),
                ),
                IconButton(
                  icon: const Icon(Icons.delete_outline),
                  tooltip: 'Remove',
                  onPressed: () {
                    final removed = line.copy();
                    state.removeLine(line);
                    ScaffoldMessenger.of(context)
                      ..hideCurrentSnackBar()
                      ..showSnackBar(
                        SnackBar(
                          content: const Text('Item removed'),
                          action: SnackBarAction(
                            label: 'Undo',
                            onPressed: () => state.addToCart(
                              removed.product,
                              removed.unit,
                              removed.qty,
                            ),
                          ),
                        ),
                      );
                  },
                ),
              ],
            ),
            Text(
              '${line.product.packDefinition} · '
              '${formatMoney(line.unitPrice)}/${line.unit.singular}',
            ),
            Text(
              line.product.stockKnown
                  ? 'Available: ${line.available} ${line.unit.label} '
                      '(as of ${line.product.stockAsOf ?? 'last sync'})'
                  : 'Stock unavailable — sync required',
              style: const TextStyle(fontSize: 13),
            ),
            const SizedBox(height: 8),
            // Wrap, not Row: stepper (48dp buttons) + the 72dp qty
            // field + the line total need ~350dp, more than a 360dp
            // phone's card width — the total flows to a second line
            // instead of overflowing (2026-12-05 audit: 136px).
            Wrap(
              alignment: WrapAlignment.spaceBetween,
              crossAxisAlignment: WrapCrossAlignment.center,
              spacing: 8,
              runSpacing: 8,
              children: [
                Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    QtyStepper(
                      qty: line.qty,
                      unitLabel: line.unit.singular,
                      onChanged: (q) => state.setLineQty(line, q),
                    ),
                    const SizedBox(width: 8),
                    SizedBox(
                      width: 72,
                      child: TextField(
                        controller: _qtyController,
                        keyboardType: TextInputType.number,
                        decoration: const InputDecoration(
                          labelText: 'Qty',
                          isDense: true,
                        ),
                        onSubmitted: (v) {
                          final q = int.tryParse(v.trim());
                          if (q != null && q > 0) {
                            state.setLineQty(line, q);
                          } else {
                            _qtyController.text = '${line.qty}';
                          }
                        },
                      ),
                    ),
                  ],
                ),
                Text(
                  formatMoney(line.lineTotal),
                  style: const TextStyle(
                    fontSize: 16,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ],
            ),
            if (line.needsStockConfirmation) ...[
              const SizedBox(height: 8),
              OverStockWarning(
                compact: false,
                detail:
                    'Requested ${line.qty} ${line.unit.label}, last synced '
                    'available ${line.available} ${line.unit.label}. '
                    'The quantity is kept as requested — it is not '
                    'clamped or changed. The order desk confirms '
                    'availability.',
              ),
            ],
          ],
        ),
      ),
    );
  }
}

/// D7 — Empty cart.
class EmptyCartScreen extends StatelessWidget {
  const EmptyCartScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final state = AppStateScope.of(context);
    final shop = state.currentShop;
    return Scaffold(
      appBar: AppBar(title: const Text('Cart')),
      body: Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(
            mainAxisAlignment: MainAxisAlignment.center,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              if (shop != null)
                Text(
                  shop.name,
                  textAlign: TextAlign.center,
                  style: Theme.of(context).textTheme.titleLarge,
                ),
              const SizedBox(height: 16),
              const Icon(Icons.shopping_cart_outlined, size: 64),
              const SizedBox(height: 16),
              const Text(
                'No products added yet',
                textAlign: TextAlign.center,
                style: TextStyle(fontSize: 18, fontWeight: FontWeight.w600),
              ),
              const SizedBox(height: 24),
              FilledButton(
                onPressed: () {
                  final shopId = shop?.id;
                  if (shopId == null) {
                    context.go('/shops');
                  } else {
                    context.push('/catalogue/$shopId');
                  }
                },
                child: const Text('Browse products'),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
