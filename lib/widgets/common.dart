import 'package:material_ui/material_ui.dart';
import '../models.dart';

/// Bottom padding for sticky bottom action bars: 16dp plus the
/// system gesture-bar inset, so the primary button never hides
/// behind the Android gesture navigation bar (2026-12-05 audit:
/// bars padded with a fixed 16dp sat under the gesture bar on some
/// devices). Use for every bottom-anchored action bar.
EdgeInsets bottomActionPadding(BuildContext context) {
  return EdgeInsets.fromLTRB(
    16,
    16,
    16,
    16 + MediaQuery.of(context).viewPadding.bottom,
  );
}

/// Same idea for full-page columns whose content is pinned to the
/// bottom with a Spacer (24dp base instead of 16dp).
EdgeInsets bottomPagePadding(BuildContext context) {
  return EdgeInsets.fromLTRB(
    24,
    24,
    24,
    24 + MediaQuery.of(context).viewPadding.bottom,
  );
}

/// Section header: leading icon + title (+ optional trailing
/// action). Every section header in the app uses this so headers
/// are never bare text.
class SectionHeader extends StatelessWidget {
  const SectionHeader({
    super.key,
    required this.icon,
    required this.title,
    this.trailing,
  });

  final IconData icon;
  final String title;
  final Widget? trailing;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Row(
      children: [
        Icon(icon, size: 20, color: scheme.primary),
        const SizedBox(width: 8),
        Expanded(
          child: Text(
            title,
            style: Theme.of(context).textTheme.titleLarge,
          ),
        ),
        if (trailing case final Widget t) t,
      ],
    );
  }
}

/// Shared small widgets: status pills, scheme badges, shop rows, snackbars.

/// Lifecycle / status pill — verbatim wording lives in the callers
/// (design.md §3.5 / §6.2).
class StatusPill extends StatelessWidget {
  const StatusPill({
    super.key,
    required this.label,
    required this.icon,
    required this.kind,
  });

  final String label;
  final IconData icon;
  final PillKind kind;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final Color fg;
    final Color bg;
    switch (kind) {
      case PillKind.success:
        fg = Theme.of(context).brightness == Brightness.light
            ? KarobarColors.successText
            : const Color(0xFF4ADE80);
        bg = fg.withValues(alpha: 0.12);
      case PillKind.warning:
        fg = const Color(0xFF92400E);
        bg = const Color(0xFFFEF3C7);
      case PillKind.danger:
        fg = scheme.error;
        bg = scheme.error.withValues(alpha: 0.12);
      case PillKind.neutral:
        fg = scheme.onSurfaceVariant;
        bg = scheme.surfaceContainerHigh;
      case PillKind.info:
        fg = scheme.primary;
        bg = scheme.primaryContainer;
    }
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
      decoration: BoxDecoration(
        color: bg,
        borderRadius: BorderRadius.circular(20),
        border: Border.all(color: fg.withValues(alpha: 0.4)),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(icon, size: 14, color: fg),
          const SizedBox(width: 5),
          Flexible(
            child: Text(
              label,
              style: TextStyle(
                fontSize: 12,
                fontWeight: FontWeight.w600,
                color: fg,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

enum PillKind { success, warning, danger, neutral, info }

class KarobarColors {
  static const Color successText = Color(0xFF067A2E);
  static const Color warningText = Color(0xFF92400E);
  static const Color warningBg = Color(0xFFFEF3C7);
}

/// Green trade-scheme badge (§5.25).
class SchemeBadge extends StatelessWidget {
  const SchemeBadge({super.key, required this.scheme});

  final String scheme;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
      decoration: BoxDecoration(
        color: KarobarColors.successText.withValues(alpha: 0.12),
        borderRadius: BorderRadius.circular(8),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          const Icon(
            Icons.local_offer_outlined,
            size: 13,
            color: KarobarColors.successText,
          ),
          const SizedBox(width: 4),
          Flexible(
            child: Text(
              scheme,
              style: const TextStyle(
                fontSize: 12,
                fontWeight: FontWeight.w600,
                color: KarobarColors.successText,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

/// Persistent over-stock warning (Q4 — never clamped).
class OverStockWarning extends StatelessWidget {
  const OverStockWarning({super.key, this.compact = false, this.detail});

  final bool compact;

  /// Full detail text (e.g. "Requested 20 packs, last synced
  /// available 12 packs…"). Defaults to the generic wording.
  final String? detail;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.all(10),
      decoration: BoxDecoration(
        color: KarobarColors.warningBg,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: const Color(0xFFF59E0B)),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const Icon(
            Icons.warning_amber_rounded,
            size: 18,
            color: KarobarColors.warningText,
          ),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              compact
                  ? 'Needs stock confirmation'
                  : detail ??
                      'Needs stock confirmation. The quantity is kept as '
                          'requested — it is not clamped or changed. The order '
                          'desk confirms availability.',
              style: const TextStyle(
                fontSize: 13,
                color: KarobarColors.warningText,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

void showAppSnack(BuildContext context, String message) {
  ScaffoldMessenger.of(context)
    ..hideCurrentSnackBar()
    ..showSnackBar(SnackBar(content: Text(message)));
}

/// Product photo tile where a photo exists, initials tile otherwise (Q19).
class ProductTile extends StatelessWidget {
  const ProductTile({super.key, required this.product, this.size = 56});

  final Product product;
  final double size;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    if (product.hasPhoto) {
      return Container(
        width: size,
        height: size,
        decoration: BoxDecoration(
          color: scheme.primaryContainer,
          borderRadius: BorderRadius.circular(12),
        ),
        child: const Icon(Icons.inventory_2_outlined, size: 28),
      );
    }
    final initials = product.name
        .split(' ')
        .take(2)
        .map((w) => w[0])
        .join();
    return Container(
      width: size,
      height: size,
      decoration: BoxDecoration(
        color: scheme.surfaceContainerHigh,
        borderRadius: BorderRadius.circular(12),
      ),
      child: Center(
        child: Text(
          initials,
          style: TextStyle(
            fontSize: 18,
            fontWeight: FontWeight.w700,
            color: scheme.primary,
          ),
        ),
      ),
    );
  }
}

/// Stepper used for quantities (D5, D6 inline edit).
class QtyStepper extends StatelessWidget {
  const QtyStepper({
    super.key,
    required this.qty,
    required this.onChanged,
    this.unitLabel,
  });

  final int qty;
  final ValueChanged<int> onChanged;
  final String? unitLabel;

  @override
  Widget build(BuildContext context) {
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        _stepButton(context, Icons.remove, () => onChanged(qty - 1)),
        Container(
          constraints: const BoxConstraints(minWidth: 44),
          padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 8),
          child: Text(
            '$qty${unitLabel == null ? '' : ' $unitLabel'}',
            textAlign: TextAlign.center,
            style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w700),
          ),
        ),
        _stepButton(context, Icons.add, () => onChanged(qty + 1)),
      ],
    );
  }

  Widget _stepButton(
      BuildContext context, IconData icon, VoidCallback onTap) {
    final scheme = Theme.of(context).colorScheme;
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(24),
      child: Container(
        width: 48,
        height: 48,
        decoration: BoxDecoration(
          shape: BoxShape.circle,
          border: Border.all(color: scheme.outline),
          color: scheme.surface,
        ),
        child: Icon(icon, size: 20),
      ),
    );
  }
}
