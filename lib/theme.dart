import 'package:material_ui/material_ui.dart';

/// Karobar Blue — the single theme (design.md §3.2), Light and Dark.
/// Primary #006DE3, navy #002458, growth green #069539 (success signal
/// only — never a button fill, never body text; text green is #067A2E).
class KarobarTheme {
  static const Color primary = Color(0xFF006DE3);
  static const Color navy = Color(0xFF002458);
  static const Color growthGreen = Color(0xFF069539);
  static const Color successText = Color(0xFF067A2E);
  static const Color primaryInkOnSoft = Color(0xFF0057B8);
  static const Color primaryInkDark = Color(0xFF8FC3F7);

  static ThemeData light() {
    const scheme = ColorScheme.light(
      primary: primary,
      onPrimary: Colors.white,
      secondary: navy,
      onSecondary: Colors.white,
      tertiary: successText,
      error: Color(0xFFB91C1C),
      surface: Colors.white,
      onSurface: Color(0xFF0A1F33),
      surfaceContainerLowest: Colors.white,
      surfaceContainerLow: Color(0xFFF4F7FB),
      surfaceContainer: Color(0xFFEAF2FA),
      surfaceContainerHigh: Color(0xFFE3EEFB),
      outline: Color(0xFF8AA0B5),
    );
    return _build(scheme, Brightness.light);
  }

  static ThemeData dark() {
    const scheme = ColorScheme.dark(
      primary: primary,
      onPrimary: Colors.white,
      secondary: Color(0xFF9DBBE8),
      onSecondary: Color(0xFF071426),
      tertiary: Color(0xFF4ADE80),
      error: Color(0xFFF87171),
      surface: Color(0xFF0B1B33),
      onSurface: Color(0xFFEAF2FA),
      surfaceContainerLowest: Color(0xFF071426),
      surfaceContainerLow: Color(0xFF0B1B33),
      surfaceContainer: Color(0xFF12263F),
      surfaceContainerHigh: Color(0xFF1B3355),
      outline: Color(0xFF5B7189),
    );
    return _build(scheme, Brightness.dark);
  }

  static ThemeData _build(ColorScheme scheme, Brightness brightness) {
    return ThemeData(
      colorScheme: scheme,
      brightness: brightness,
      useMaterial3: true,
      scaffoldBackgroundColor: scheme.surfaceContainerLow,
      appBarTheme: AppBarTheme(
        backgroundColor: scheme.surface,
        foregroundColor: scheme.onSurface,
        elevation: 0,
        centerTitle: false,
        titleTextStyle: TextStyle(
          fontSize: 22,
          fontWeight: FontWeight.w700,
          color: scheme.onSurface,
        ),
      ),
      filledButtonTheme: FilledButtonThemeData(
        style: ButtonStyle(
          // Disabled MUST look disabled: 2026-12-05 the old
          // styleFrom(backgroundColor: primary) resolved the primary
          // fill in every state, so a button disabled while an
          // attempt ran looked exactly like a live button that did
          // nothing when tapped. Enabled: primary fill, white text.
          // Disabled: faint grey fill, faint text.
          backgroundColor: WidgetStateProperty.resolveWith(
            (states) => states.contains(WidgetState.disabled)
                ? scheme.onSurface.withValues(alpha: 0.12)
                : primary,
          ),
          foregroundColor: WidgetStateProperty.resolveWith(
            (states) => states.contains(WidgetState.disabled)
                ? scheme.onSurface.withValues(alpha: 0.38)
                : Colors.white,
          ),
          minimumSize: const WidgetStatePropertyAll(Size(0, 52)),
          shape: WidgetStatePropertyAll(
            RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(16),
            ),
          ),
          textStyle: const WidgetStatePropertyAll(
            TextStyle(
              fontSize: 16,
              fontWeight: FontWeight.w600,
            ),
          ),
        ),
      ),
      outlinedButtonTheme: OutlinedButtonThemeData(
        style: OutlinedButton.styleFrom(
          minimumSize: const Size(0, 52),
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(16),
          ),
          textStyle: const TextStyle(
            fontSize: 16,
            fontWeight: FontWeight.w600,
          ),
        ),
      ),
      textButtonTheme: TextButtonThemeData(
        style: TextButton.styleFrom(
          textStyle: const TextStyle(
            fontSize: 15,
            fontWeight: FontWeight.w600,
          ),
        ),
      ),
      cardTheme: CardThemeData(
        color: scheme.surface,
        elevation: 0,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(16),
          side: BorderSide(color: scheme.outline.withValues(alpha: 0.3)),
        ),
      ),
      chipTheme: ChipThemeData(
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(20),
        ),
        selectedColor: scheme.primaryContainer,
      ),
      inputDecorationTheme: InputDecorationTheme(
        border: OutlineInputBorder(
          borderRadius: BorderRadius.circular(16),
        ),
        filled: true,
        fillColor: scheme.surface,
      ),
      navigationBarTheme: NavigationBarThemeData(
        backgroundColor: scheme.surface,
        indicatorColor: scheme.primaryContainer,
        labelTextStyle: WidgetStateProperty.all(
          const TextStyle(fontSize: 12, fontWeight: FontWeight.w600),
        ),
      ),
      snackBarTheme: SnackBarThemeData(
        backgroundColor: brightness == Brightness.light
            ? navy
            : scheme.surfaceContainerHigh,
        contentTextStyle: TextStyle(
          color: brightness == Brightness.light
              ? Colors.white
              : scheme.onSurface,
        ),
        behavior: SnackBarBehavior.floating,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(12),
        ),
      ),
      textTheme: const TextTheme(
        displaySmall: TextStyle(fontSize: 28, fontWeight: FontWeight.w700),
        headlineMedium: TextStyle(fontSize: 22, fontWeight: FontWeight.w700),
        titleLarge: TextStyle(fontSize: 18, fontWeight: FontWeight.w600),
        titleMedium: TextStyle(fontSize: 16, fontWeight: FontWeight.w600),
        bodyLarge: TextStyle(fontSize: 16),
        bodyMedium: TextStyle(fontSize: 14),
        bodySmall: TextStyle(fontSize: 12),
        labelLarge: TextStyle(fontSize: 14, fontWeight: FontWeight.w600),
      ),
    );
  }
}
