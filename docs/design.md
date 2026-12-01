# Karobar-App Official Design System — Theme 1: Apothecary Slate

**Version:** 1.1.2 (Final Correction Pass — Pre-Approval Specification)  
**Status:** Authoritative Specification — Pending Explicit Human Approval  
**Target Delivery:** Windows Desktop Host (`.NET 9` `net9.0` + Embedded Kestrel + Microsoft Edge WebView2 on `native-windows-app`) & Browser-Served Web SPA (Node.js/Express + MySQL on `nodejs`, Laravel + Vite on `main`)  
**Verified Frontend Stack (`package.json`):** React `19.3.0` + React Router `7.8.0` + Tailwind CSS `4.3.3` + Vite `8.2.2` + `@heroicons/react` `2.2.0` + Recharts `3.1.2` + React-Select `5.10.2` + React-Datepicker `9.1.0` + React-Hot-Toast `2.5.2` + FilePond `4.32.8` (`react-filepond` `7.1.3`) + QRCode `1.5.4`

---

## Table of Contents

1. [Document Purpose, Authority, and Verified Baseline](#1-document-purpose-authority-and-verified-baseline)
2. [Theme 1 Identity](#2-theme-1-identity)
3. [Design Philosophy](#3-design-philosophy)
4. [Design Principles](#4-design-principles)
5. [Color System & WCAG 2.1 Contrast Audit](#5-color-system--wcag-21-contrast-audit)
6. [Semantic Color System](#6-semantic-color-system)
7. [User-Configurable Colors & Safe Customization](#7-user-configurable-colors--safe-customization)
8. [Typography System](#8-typography-system)
9. [Spacing System & Dimension Rules](#9-spacing-system--dimension-rules)
10. [Layout System](#10-layout-system)
11. [Button System & Semantic Action Rules](#11-button-system--semantic-action-rules)
12. [Button Sizes & Interactive Hit Targets](#12-button-sizes--interactive-hit-targets)
13. [Button States](#13-button-states)
14. [Inputs, Forms, and Date Pickers](#14-inputs-forms-and-date-pickers)
15. [Tables and Data Grids](#15-tables-and-data-grids)
16. [Cards and Dashboard Components](#16-cards-and-dashboard-components)
17. [Dialogs and Modals](#17-dialogs-and-modals)
18. [Navigation](#18-navigation)
19. [Dropdowns and Menus](#19-dropdowns-and-menus)
20. [Badges and Status Indicators](#20-badges-and-status-indicators)
21. [Toasts and Notifications](#21-toasts-and-notifications)
22. [Tabs](#22-tabs)
23. [Tooltips](#23-tooltips)
24. [Icons](#24-icons)
25. [Radius System](#25-radius-system)
26. [Shadow System](#26-shadow-system)
27. [Charts and Data Visualization](#27-charts-and-data-visualization)
28. [POS Design Standards](#28-pos-design-standards)
29. [Inventory Design Standards](#29-inventory-design-standards)
30. [Financial Data Presentation](#30-financial-data-presentation)
31. [Reports](#31-reports)
32. [Settings](#32-settings)
33. [Responsive Behavior & Windows DPI Scaling](#33-responsive-behavior--windows-dpi-scaling)
34. [Accessibility & Verified Keyboard Workflows](#34-accessibility--verified-keyboard-workflows)
35. [Animation and Motion](#35-animation-and-motion)
36. [Canonical Design Token Registry](#36-canonical-design-token-registry)
37. [Component Reuse Rules](#37-component-reuse-rules)
38. [Prohibited Design Practices](#38-prohibited-design-practices)
39. [Exceptions Policy & Approved Exceptions](#39-exceptions-policy--approved-exceptions)
40. [Design System Compliance & Verification Process](#40-design-system-compliance--verification-process)
41. [Future Evolution and Versioning](#41-future-evolution-and-versioning)

---

## 1. Document Purpose, Authority, and Verified Baseline

This document is the **single source of truth** for the visual identity, design tokens, component architecture, layout standards, interaction states, accessibility requirements, and UI governance of **Karobar-App**.

### 1.1 Binding Authority
- Every future UI redesign, new screen, shared component, or styling refactor **must** conform to this specification once explicitly approved.
- Developers and AI coding agents **must not** invent ad-hoc colors, font sizes, spacing values, border radii, button variants, or card wrappers outside the tokens in Section 36 and the approved exceptions in Section 39.
- When a legacy pattern in the codebase conflicts with this document, **this document takes precedence** during redesign phases.
- Visual redesign work **must preserve** all existing business logic, API contracts, permissions, and verified keyboard workflows.

### 1.2 Verified Platform & Technology Architecture
This specification strictly distinguishes **current verified facts** from **planned implementation requirements**:

| Layer | Current Verified Implementation | Notes / Distinctions |
| :--- | :--- | :--- |
| **Frontend SPA** | React `19.3.0`, React Router `7.8.0`, Tailwind CSS `4.3.3` (`@tailwindcss/postcss` `4.3.3`, `@import 'tailwindcss' source('../')`), Vite `8.2.2` (`@vitejs/plugin-react` `6.1.1`) | Verified in `package.json`, `vite.config.js`, and `resources/css/app.css`. |
| **Desktop Host** | `.NET 9` (`<TargetFramework>net9.0</TargetFramework>` in `native-win/Directory.Build.props`) + Embedded Kestrel + **Microsoft Edge WebView2** (`origin/native-windows-app`) | There is **no Electron** runtime. Note: `native-win/SERVER_AND_TERMINALS_SETUP_GUIDE.md` mentions `.NET 10` in prose, while `Directory.Build.props`, `build-native-win.ps1`, and `Karobar-Native-Setup.iss` target `net9.0`. |
| **Web / LAN Servers** | Node.js/Express + MySQL (`nodejs` branch, port `3001`) and Laravel + Vite (`main` branch) | Both serve the same React SPA bundle. |
| **Installed UI Libraries** | `@heroicons/react` `2.2.0`, `recharts` `3.1.2`, `react-select` `5.10.2`, `react-datepicker` `9.1.0`, `react-hot-toast` `2.5.2`, `filepond` `4.32.8` (`react-filepond` `7.1.3`), `qrcode` `1.5.4` | Verified in `package.json`. Neither `framer-motion` nor `lucide-react` is installed. |
| **Theme Engine (Current)** | `resources/js/context/ThemeContext.jsx` (`LIGHT_THEME` / `DARK_THEME` defaulting to `#3b82f6`, persisted via `/api/theme-settings/active` and `localStorage` key `karobar_active_theme_v1`) + `resources/js/utils/buttonStyles.js` (`getButtonTextColor()` using YIQ formula `(0.299R + 0.587G + 0.114B)/255`) | **Planned Future Implementation:** Update `LIGHT_THEME` / `DARK_THEME` defaults to Theme 1 (`Apothecary Slate`), replace YIQ with WCAG 2.1 relative luminance, and write canonical `--color-*` tokens. |
| **Shell Dimensions (Current vs. Target)** | Current `resources/css/app.css`: `html { font-size: 14px }`, `.workspace-sidebar-expanded` `248px`, `.workspace-sidebar-collapsed` `64px`, `.workspace-topbar` `min-height: 48px`. | **Design-System Target:** `--sidebar-w-expanded: 244px`, `--sidebar-w-collapsed: 60px`, `--topbar-h: 46px` (aligned to Section 9/10 tokens during Theme 1 implementation). |

### 1.3 Audit Baseline (Existing Legacy Inconsistencies)
1. **Four competing button systems:** `GlassBtn` (`.g-btn-*`), `.theme-btn-*` (`resources/css/app.css`), `.products-action*` (`Products/index.jsx`), `getThemeButtonClasses()` (`buttonStyles.js` / `NetProfitReport.jsx`), plus unstyled inline Tailwind buttons (`BarcodePos.jsx`).
2. **Four competing card containers:** `<GlassCard>` (`.g-card`), `.products-panel`, `.dashboard-panel`, and inline Tailwind cards (`NetProfitReport.jsx`).
3. **Inconsistent date pickers:** `ModernDatePicker.jsx` exists (with `portalId="datepicker-portal"` and `popperProps={{ strategy: "fixed" }}`), yet 10+ modules (`SaleDetailReport.jsx`, `NetProfitReport.jsx`, `ProductForm.jsx`, `CustomerForm.jsx`, `PurchaseInvoiceForm.jsx`, `PurchaseOrders.jsx`, `Accounting/index.jsx`, `Payments/index.jsx`, `Expenses/index.jsx`, `HrPayrollCenter.jsx`, `CustomerLedgerPage.jsx`, `SupplierLedgerPage.jsx`) still use raw `<input type="date">`.
4. **Hardcoded HEX values:** Scattered across `BarcodePos.jsx`, `Products/index.jsx`, `SaleDetailReport.jsx`, `NetProfitReport.jsx`, `Setting.jsx`, `Suppliers/index.jsx`, `Customers/index.jsx`, and `ClassicSidebar.jsx`.
5. **Duplicated contrast helper:** `getContrastText()` is copy-pasted locally across multiple pages instead of importing `getButtonTextColor()` from `resources/js/utils/buttonStyles.js`.
6. **Mixed border radii:** Arbitrary mix of `5px`, `8px`, `12px`, `16px`, `20px`, `24px`, and `28px`.
7. **Conflicting `radiusMap` inside `ThemeContext.jsx`:** `useEffect` sets `pill: '5px'` / `outlined: '5px'`, while `saveTheme` / `activateTheme` set `pill: '9999px'` / `outlined: '0.5rem'`.
8. **Duplicate `@layer base` border shim** in `resources/css/app.css` (lines 594 and 619).
9. **Missing `rounded-sm` option** in `ThemeSetting.jsx` `BUTTON_STYLES` despite still being mapped in `ThemeContext.jsx` and `buttonStyles.js`.

---

## 2. Theme 1 Identity

| Attribute | Value |
| :--- | :--- |
| **Official Theme Name** | **Apothecary Slate** (Theme 1) |
| **Theme ID** | `apothecary-slate` |
| **Brand Primary** | Deep Clinical Teal (`#0F766E`) |
| **Brand Secondary** | Slate Charcoal (`#334155`) |
| **Surface Character (Light)** | Crisp Matte Paper (`#F6F8F9` canvas, `#FFFFFF` cards) with `1px` hairline structural dividers and accessible `>= 3.0:1` control borders |
| **Surface Character (Dark)** | Deep Mineral Slate (`#0B1117` canvas, `#131B24` cards) |
| **Target Aesthetic** | Clinical precision meets commercial clarity — calm, authoritative, high-legibility desktop software |

---

## 3. Design Philosophy

Karobar-App is daily operational software used by pharmacists, cashiers, inventory clerks, and business owners for **8–12 hours a day**. Its visual design must feel like a precision instrument, not a marketing website or a consumer social app.

- **Calm Authority:** Cool-neutral slate canvases and crisp matte surfaces reduce glare and eye fatigue during long shifts.
- **Clinical Precision:** Deep teal (`#0F766E`) communicates trust, healthcare rigor, and financial stability without the harshness of bright `#3B82F6` SaaS blue.
- **Restrained Depth:** Visual hierarchy relies on **surface contrast, `1px` borders, and disciplined typography** — never heavy drop shadows, blurry glassmorphism on data-dense tables, or decorative gradients.
- **Speed & Scannability:** Financial numbers, stock counts, expiry tiers, and POS totals are aligned, tabular, and immediately scannable.

---

## 4. Design Principles

1. **Clarity Over Decoration:** Every border, background tint, icon, and color must serve comprehension or action.
2. **One Pattern Per Purpose:** A button, date picker, table, modal, or card must look and behave identically across every module.
3. **Token-First Architecture:** Components reference canonical CSS custom properties (Section 36), never raw HEX literals.
4. **Keyboard-First Productivity:** High-frequency workflows (POS, Invoices, Search, Modals) must remain fully operable via keyboard with unmistakable `:focus-visible` rings.
5. **Accessible by Default:** Color is never the sole indicator of status; text, icons, or numeric signs always accompany semantic color.
6. **Balanced-Compact Density:** Show 10–15 table rows and key KPIs without excessive scrolling while preserving usable interactive targets.
7. **Visual Hierarchy:**
   - *Level 1 (Dominant):* Page title (`--type-h1`), single Primary CTA, and POS/Invoice Grand Total (`--type-display`).
   - *Level 2 (Structural):* Section titles (`--type-h2`), card titles (`--type-h3`), table headers, active tabs.
   - *Level 3 (Content):* Body text, form inputs, table cells, secondary buttons.
   - *Level 4 (Supporting):* Captions, timestamps, `<kbd>` hints, helper text.

---

## 5. Color System & WCAG 2.1 Contrast Audit

All colors are defined as CSS custom properties on `:root` (Light Mode default) and `.dark` (Dark Mode). **Components must never use raw HEX values** outside approved exceptions (Section 39).

### 5.1 Foundation Colors

| Token | Purpose | Light Mode | Dark Mode |
| :--- | :--- | :--- | :--- |
| `--color-bg-app` | Root application canvas behind shell | `#F3F6F8` | `#0B1117` |
| `--color-bg-primary` | Main workspace background | `#F6F8F9` | `#0F161E` |
| `--color-bg-secondary` | Sidebar, toolbar, table header surface | `#EEF2F5` | `#151E28` |
| `--color-bg-tertiary` | Recessed wells, input adornments, `<kbd>` chips | `#E5EBEF` | `#1C2733` |
| `--color-surface` | Standard card, panel, input, and form container | `#FFFFFF` | `#131B24` |
| `--color-surface-elevated` | Modals, dropdowns, popovers, sticky headers | `#FFFFFF` | `#1A2430` |
| `--color-surface-hover` | Row hover, menu item hover, secondary button hover | `#F1F5F8` | `#1E2A36` |
| `--color-surface-active` | Pressed surface / active list row | `#E6EEF2` | `#243240` |
| `--color-surface-selected` | Selected table row / active nav item fill | `#E6F4F2` | `#112D2B` |
| `--color-surface-disabled` | Disabled inputs, read-only fields, disabled buttons | `#F1F4F6` | `#161E27` |

### 5.2 Text Colors

| Token | Purpose | Light Mode | Dark Mode |
| :--- | :--- | :--- | :--- |
| `--color-text-primary` | Headings, primary data, input values | `#111827` | `#F1F5F9` |
| `--color-text-secondary` | Labels, table headers, descriptions | `#475569` | `#CBD5E1` |
| `--color-text-tertiary` | Supporting labels, timestamps, axis labels, overlines | `#5B6A7E` | `#94A3B8` |
| `--color-text-muted` | Secondary metadata, `<kbd>` hints | `#5E6D82` | `#7A8B9E` |
| `--color-text-placeholder` | Non-essential input placeholder text only | `#64748B` | `#7A8B9E` |
| `--color-text-disabled` | Disabled controls and labels (WCAG 1.4.3 exempt) | `#9CA3AF` | `#526071` |
| `--color-text-inverse` | Text on dark/brand-filled surfaces | `#FFFFFF` | `#FFFFFF` |
| `--color-text-link` | Interactive inline links & breadcrumbs | `#0F766E` | `#2DD4BF` |

### 5.3 Border Colors

| Token | Purpose | Light Mode | Dark Mode |
| :--- | :--- | :--- | :--- |
| `--color-border-default` | Interactive controls: inputs, secondary buttons, checkboxes | `#8291A0` | `#5E7083` |
| `--color-border-subtle` | Non-interactive card edges, table row dividers | `#E2E8F0` | `#1E2A36` |
| `--color-border-strong` | Emphasized dividers, hovered input borders | `#64748B` | `#7A8B9E` |
| `--color-border-focus` | Keyboard `:focus-visible` & active input ring | `#0F766E` | `#2DD4BF` |
| `--color-border-selected` | Selected card, active tab, selected row outline | `#0F766E` | `#14B8A6` |
| `--color-border-disabled` | Disabled inputs and buttons (WCAG 1.4.11 exempt) | `#CBD5E1` | `#283543` |

### 5.4 Brand Colors (Default Apothecary Slate Palette)

| Token | Purpose | Light Mode | Dark Mode |
| :--- | :--- | :--- | :--- |
| `--color-brand-primary` | Primary CTA fill, key brand accent | `#0F766E` | `#0F766E` |
| `--color-brand-primary-hover` | Primary CTA hover fill | `#0D645D` | `#115E59` |
| `--color-brand-primary-active` | Primary CTA pressed fill | `#0A504A` | `#0D4B47` |
| `--color-brand-primary-soft` | Active nav bg, selected chip bg | `#E6F4F2` | `#112D2B` |
| `--color-brand-primary-ink` | Bright teal for text/icons on surface | `#0F766E` | `#2DD4BF` |
| `--color-brand-secondary` | Secondary structural/chart accent | `#334155` | `#64748B` |
| `--color-brand-secondary-hover` | Secondary structural hover | `#1E293B` | `#94A3B8` |
| `--color-brand-secondary-soft` | Secondary soft surface | `#EEF2F6` | `#1E293B` |
| `--color-brand-accent` | Clinical Sky highlight (info callouts, sync indicators) | `#0369A1` | `#38BDF8` |
| `--color-brand-accent-soft` | Accent soft background | `#E0F2FE` | `#0C2D42` |

### 5.5 Mathematically Verified WCAG 2.1 Contrast Audit Matrix

All ratios below are independently computed from sRGB relative luminance (`L = 0.2126 R_lin + 0.7152 G_lin + 0.0722 B_lin`). Normal text requires `>= 4.5:1` (**AA-Text**); UI components, borders, and graphical chart elements require `>= 3.0:1` (**AA-UI** / **Graphics-Only**).

| Foreground / Element | Background | Light Ratio | Dark Ratio | Classification / Restriction |
| :--- | :--- | :--- | :--- | :--- |
| `--color-text-primary` | `--color-surface` | `17.74:1` | `15.84:1` | Pass AA-Text |
| `--color-text-primary` | `--color-bg-primary` | `16.65:1` | `16.61:1` | Pass AA-Text |
| `--color-text-primary` | `--color-bg-secondary` | `15.76:1` | `15.36:1` | Pass AA-Text |
| `--color-text-primary` | `--color-surface-selected` | `15.70:1` | `13.37:1` | Pass AA-Text |
| `--color-text-secondary` | `--color-surface` | `7.58:1` | `11.69:1` | Pass AA-Text |
| `--color-text-secondary` | `--color-bg-secondary` | `6.73:1` | `11.33:1` | Pass AA-Text |
| `--color-text-tertiary` | `--color-surface` | `5.52:1` | `6.77:1` | Pass AA-Text |
| `--color-text-tertiary` | `--color-bg-primary` | `5.18:1` | `7.10:1` | Pass AA-Text |
| `--color-text-tertiary` | `--color-bg-secondary` | `4.90:1` | `6.56:1` | Pass AA-Text |
| `--color-text-muted` | `--color-surface` | `5.27:1` | `4.97:1` | Pass AA-Text |
| `--color-text-muted` | `--color-bg-secondary` | `4.68:1` | `4.82:1` | Pass AA-Text |
| `--color-text-placeholder` | `--color-surface` | `4.76:1` | `4.97:1` | Pass AA-Text |
| `--color-text-link` / `--color-brand-primary-ink` | `--color-surface` | `5.47:1` | `9.32:1` | Pass AA-Text |
| `--color-brand-primary-ink` | `--color-surface-selected` | `4.84:1` | `7.87:1` | Pass AA-Text |
| `--color-text-disabled` | `--color-surface-disabled` | `2.30:1` | `2.62:1` | **WCAG 1.4.3 Exempt** (disabled controls only) |
| `--btn-primary-ink` (`#FFFFFF`) | `--color-brand-primary` | `5.47:1` | `5.47:1` | Pass AA-Text |
| `--btn-primary-ink` (`#FFFFFF`) | `--color-brand-primary-hover` | `7.00:1` | `7.58:1` | Pass AA-Text |
| `--btn-primary-ink` (`#FFFFFF`) | `--color-brand-primary-active` | `9.30:1` | `9.93:1` | Pass AA-Text |
| Secondary Btn Text (`--color-text-primary`) | `--color-surface` / `--color-surface-hover` | `17.74:1` / `16.18:1` | `15.84:1` / `13.31:1` | Pass AA-Text |
| Secondary Btn Border (`--color-border-default`) | `--color-surface` | `3.23:1` | `3.41:1` | Pass AA-UI (`>= 3.0:1`) |
| Tertiary Btn Text (`--color-text-secondary` / hover) | `--color-surface` / `--color-surface-hover` | `7.58:1` / `16.18:1` | `11.69:1` / `13.31:1` | Pass AA-Text |
| Action Edit/Print (`--color-info-fg`) | `--color-surface` (rest) | `5.93:1` | `8.10:1` | Pass AA-Text |
| Action Delete/Reject (`--color-danger-fg`) | `--color-surface` (rest) | `6.47:1` | `6.27:1` | Pass AA-Text |
| Action Approve/Restore (`--color-success-fg`) | `--color-surface` (rest) | `5.02:1` | `9.96:1` | Pass AA-Text |
| Action Void/Archive (`--color-warning-fg`) | `--color-surface` (rest) | `7.09:1` | `10.40:1` | Pass AA-Text |
| `--color-border-strong` | `--color-surface` | `4.76:1` | `4.97:1` | Pass AA-UI & Text |
| `--color-border-focus` | `--color-surface` | `5.47:1` | `9.32:1` | Pass AA-UI & Text |
| `--color-border-selected` | `--color-surface` | `5.47:1` | `6.97:1` | Pass AA-UI & Text |
| Tooltip Ink (`#FFFFFF` / `#111827`) | Tooltip Bg (`#111827` / `#F1F5F9`) | `17.74:1` | `16.19:1` | Pass AA-Text |
| `--color-brand-secondary` | `--color-surface` | `10.35:1` | `3.65:1` | Light: AA-Text; **Dark: AA-UI / Graphics only (prohibited for text)** |

### 5.6 Color Usage & Financial Rules
- **Permitted:** Semantic tokens from Sections 5, 6, and 27 only.
- **Prohibited:** Hardcoded HEX literals or raw Tailwind palette classes (`bg-blue-600`, `text-indigo-500`) inside feature components.
- **Financial Color Discipline:**
  - Revenue / Net Cash In / Profit: `--color-success-fg` (`#15803D` light / `#4ADE80` dark).
  - Expenses / Payables / Refunds / Negative Margin: `--color-danger-fg` (`#B91C1C` light / `#F87171` dark).
  - Neutral totals (Invoice Count, Stock Units, Subtotal): `--color-text-primary`.

---

## 6. Semantic Color System

Every semantic state defines four tokens: `fg` (text/icon on `bg`), `bg` (soft fill), `border`, and `solid` (filled badge or modal confirmation fill with `#FFFFFF` ink).

| State | Role | Light Mode (`fg` / `bg` / `border` / `solid`) | Dark Mode (`fg` / `bg` / `border` / `solid`) | Contrast (`fg` on `bg` L/D) | Solid Contrast (`#FFFFFF` on `solid`) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Success** | Completed sale, paid, in stock, restore, approve | `#15803D` / `#ECFDF5` / `#86EFAC` / `#15803D` | `#4ADE80` / `#0D2818` / `#166534` / `#15803D` | `4.76:1` / `9.04:1` | `5.02:1` |
| **Warning** | Low stock, near expiry (31–90d), partial payment | `#92400E` / `#FFFBEB` / `#FCD34D` / `#B45309` | `#FBBF24` / `#2A1F0A` / `#92400E` / `#B45309` | `6.84:1` / `9.69:1` | `5.02:1` |
| **Danger / Error** | Delete, void, expired, out of stock, validation error | `#B91C1C` / `#FEF2F2` / `#FCA5A5` / `#B91C1C` | `#F87171` / `#2C1215` / `#991B1B` / `#B91C1C` | `5.91:1` / `6.30:1` | `6.47:1` |
| **Info** | Edit, print, sync status, neutral operational notice | `#0369A1` / `#F0F9FF` / `#7DD3FC` / `#0369A1` | `#38BDF8` / `#0D2536` / `#075985` / `#0369A1` | `5.57:1` / `7.34:1` | `5.93:1` |
| **Neutral** | Draft, archived, inactive, default tags | `#475569` / `#F1F5F9` / `#CBD5E1` / `#475569` | `#CBD5E1` / `#1E293B` / `#475569` / `#475569` | `6.92:1` / `9.85:1` | `7.58:1` |

### Semantic Rules
- **Success** must never be used for destructive or neutral actions.
- **Danger** must never be used for navigation, save, or non-destructive actions.
- **Warning** must never be used purely for decoration.
- **Info** must never be confused with Success.

---

## 7. User-Configurable Colors & Safe Customization

Users can customize theme and button colors in **Settings → Appearance & Theme** without compromising readability or semantic integrity.

### 7.1 Customization Boundaries

| Category | Customizable? | Rules & Constraints |
| :--- | :--- | :--- |
| **Brand Primary (`--color-brand-primary`)** | **Yes** (Presets + Color Picker) | Validated across all derived states (Section 7.2). |
| **Primary Button (`--btn-primary-bg`)** | **Yes** | Defaults to `--color-brand-primary`. Auto-calculates `--btn-primary-ink`, `--btn-primary-hover`, and `--btn-primary-active`. |
| **Secondary Button (`--btn-secondary-bg`, `--btn-secondary-border`)** | **Yes** (Curated Presets) | Must maintain `>= 3.0:1` border contrast against `--color-surface` and `>= 4.5:1` text contrast. |
| **Tertiary Button (`--btn-tertiary-fg`)** | **Yes** (Curated Presets) | Must maintain `>= 4.5:1` text contrast against `--color-surface` and `--color-surface-hover`. |
| **Action Buttons** | **Restricted** (Curated Presets Only) | Edit/Print/View may use Brand/Info/Neutral presets; **Delete/Reject** is locked to Danger-family presets; **Approve/Restore** is locked to Success-family presets. |
| **Semantic Status Colors** (Error, Warning, Success, Expiry, Financial +/-) | **No** | Locked to Section 6 tokens so clinical, expiry, and financial warnings remain unambiguous. |
| **Foundation Surfaces & Text** | **Mode Toggle Only** (Light / Dark) | Users switch between Light and Dark Mode; individual surface HEX overrides are not exposed. |

### 7.2 Deterministic Derivation & Complete Contrast-Validation Engine
1. **WCAG Relative Luminance (`getButtonTextColor`):** Replaces the legacy YIQ formula in `buttonStyles.js` with true WCAG 2.1 relative luminance (`L = 0.2126 R_lin + 0.7152 G_lin + 0.0722 B_lin`). Compares contrast against `#FFFFFF` and `#111827` and selects the higher-contrast ink **only if it achieves `>= 4.5:1`**.
2. **Deterministic Hover & Pressed Derivation (sRGB → HSL, rounded to integer `0–255` `#RRGGBB`):**
   - *Apothecary Slate Defaults:* Use the exact curated tokens in Section 36 (`#0D645D` / `#0A504A` Light; `#115E59` / `#0D4B47` Dark).
   - *Custom User Colors:* Convert base `#RRGGBB` to HSL (`H`, `S`, `L`). If `--btn-primary-ink` is `#FFFFFF` (`L < 50%`), set `L_hover = clamp(L - 4, 8, 92)` (or `L + 5` if `L < 16`) and `L_active = clamp(L - 9, 6, 90)`. If `#111827` (`L >= 50%`), set `L_hover = clamp(L - 6, 8, 92)` and `L_active = clamp(L - 12, 6, 90)`.
3. **Deterministic Soft Tint & Focus Derivation:**
   - `--color-surface-selected` / `--color-brand-primary-soft`: sRGB linear blend `Math.round(0.12 * C_brand + 0.88 * C_surface)` in Light Mode (`0.18` brand + `0.82` surface in Dark Mode).
   - `--input-focus-ring`: `rgba(R, G, B, 0.16)` in Light Mode (`0.20` in Dark Mode) derived from `--color-border-focus`.
4. **Full-Matrix Validation Gate (Light & Dark Mode):** Before enabling **Save**, Settings must validate **every** generated combination:
   - `--btn-primary-ink` on **Default**, **Hover**, and **Pressed** fills `>= 4.5:1` in both Light and Dark Mode.
   - `--color-text-link` / `--color-brand-primary-ink` on `--color-surface` and `--color-surface-selected` `>= 4.5:1` in both modes.
   - `--color-border-focus` and `--btn-secondary-border` on `--color-surface` `>= 3.0:1` in both modes.
   - **Failure / Rejection Behavior:** Passing only the base color is insufficient. If **any** derived state (hover, pressed, link, selected, or border) fails its threshold, Save is blocked, an inline Danger alert specifies the failing state and ratio, and the user must pick another color or click **Auto-Adjust to AA**.
5. **Disabled State:** Always uses `--color-surface-disabled` + `--color-text-disabled` + `--color-border-disabled` + `opacity: 0.52` (never derived from custom brand colors).
6. **Persistence & Reset:** Saved to `/api/theme-settings/active` (MySQL `theme_settings`) and cached in `localStorage` (`karobar_active_theme_v1`). A **Reset to Apothecary Slate Defaults** Secondary button restores all Section 36 defaults.

---

## 8. Typography System

### 8.1 Font Families, Verification & Offline Strategy
- **Current Verified State (`resources/css/app.css`):**
  - `--font-ui` uses OS system fonts (`-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif`). No custom font files are currently bundled in `package.json`.
  - Urdu classes (`.urdu-text`, `.urdu-input` in `resources/css/app.css` lines 4520 & 4528) declare: `"Noto Nastaliq Urdu", "Jameel Noori Nastaleeq", "Noto Naskh Arabic", "Geeza Pro", "Segoe UI", Tahoma, sans-serif`.
- **Official Theme 1 Font Stacks:**
  - `--font-ui`: `"Inter", "Segoe UI", -apple-system, BlinkMacSystemFont, Roboto, "Helvetica Neue", Arial, sans-serif`
  - `--font-mono`: `"JetBrains Mono", "Cascadia Mono", Consolas, ui-monospace, monospace`
  - `--font-urdu`: `"Jameel Noori Nastaleeq", "Norri Nastalique", "Noto Nastaliq Urdu", "Noto Naskh Arabic", "Segoe UI", Tahoma, sans-serif`
- **Latin & Monospace Bundling (Verified License):** Self-host `@fontsource/inter` and `@fontsource/jetbrains-mono` (**SIL Open Font License 1.1**, verified free for commercial offline bundling) inside the Vite build so Windows WebView2 and offline LAN terminals render identically without internet access, falling back to `Segoe UI` / `Consolas`.
- **Urdu Font Strategy (Explicit Priority & Unresolved Decision):**
  1. **Preferred Design Font:** **Jameel Noori Nastaleeq** (often referred to as *Norri Nastalique* / *Noori Nastaleeq*, derived from Monotype's Noori Nastaleeq calligraphy). It is **only guaranteed if pre-installed on the user's Windows machine** (`C:\Windows\Fonts`).
  2. **Unresolved Licensing / Redistribution Issue:** Traditional *Jameel Noori Nastaleeq* / *Noori Nastaleeq* `.ttf` packages carry **ambiguous or proprietary redistribution clauses** that often prohibit commercial software bundling without written publisher authorization, and authentic Nastaleeq `GSUB` ligature tables are large (`10–20 MB+`). **Do not silently substitute or silently bundle it.**
  3. **Legally Bundleable Offline Font:** **Noto Nastaliq Urdu** (Google Fonts, **SIL Open Font License 1.1** — verified free for commercial offline bundling, WebView2-compatible, full Urdu ligatures & punctuation, ~`0.5–1.5 MB` WOFF2 subset).
  4. **Fallback Fonts:** `"Noto Naskh Arabic"` (clean Naskh fallback for tight spaces), `"Segoe UI"` (Windows system), `"Tahoma"`.
  5. **Pending Human Decision:** Confirm whether to (A) bundle `Noto Nastaliq Urdu` (SIL OFL 1.1) offline while keeping `"Jameel Noori Nastaleeq", "Norri Nastalique"` first in `--font-urdu` so machines with it installed use it automatically, or (B) obtain formal commercial redistribution clearance for `Jameel Noori Nastaleeq`.

### 8.2 Root Scale & Readability Minimums
- **Root (`html`):** `14px` (`1rem = 14px`).
- **Minimum Sizes:**
  - **Essential reading & operational data** (body copy, form labels, inputs, table cells, buttons): **Minimum `12px` (`0.857rem`)**.
  - **`11px` (`--type-caption` / `--type-table-th`)** is strictly limited to secondary metadata, timestamps, `<kbd>` hints, tooltips, and uppercase table column headers.
  - **`10px` (`--type-overline`)** is strictly limited to uppercase sidebar section headers.
  - **Prohibited:** Text smaller than `10px` anywhere in the UI.
- **Numeric Alignment:** `font-variant-numeric: tabular-nums` is mandatory on all monetary values, quantities, percentages, and table numbers.

### 8.3 Named Typography Tokens

| Token | Size (`rem` / `px`) | Weight | Line Height | Letter Spacing | Permitted Usage |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `--type-display` | `1.714rem` (`24px`) | `700` | `1.2` | `-0.025em` | POS Grand Total, hero KPI figure |
| `--type-h1` | `1.428rem` (`20px`) | `600` | `1.25` | `-0.02em` | Screen / Page Titles |
| `--type-h2` | `1.143rem` (`16px`) | `600` | `1.3` | `-0.015em` | Section Titles, Modal Titles |
| `--type-h3` | `1rem` (`14px`) | `600` | `1.35` | `-0.01em` | Card Titles, Sub-section Headers |
| `--type-h4` | `0.928rem` (`13px`) | `600` | `1.4` | `0` | Form Group Headers, Drawer Titles |
| `--type-body-lg` | `1rem` (`14px`) | `400` | `1.5` | `0` | Modal confirmation body, lead descriptions |
| `--type-body` | `0.928rem` (`13px`) | `400` | `1.5` | `0` | Default body copy, standard text |
| `--type-body-sm` | `0.857rem` (`12px`) | `400` | `1.45` | `0` | Page descriptions, secondary card text, toasts |
| `--type-label` | `0.857rem` (`12px`) | `500` | `1.35` | `0` | Form labels, button labels, tabs, sidebar items |
| `--type-input` | `0.928rem` (`13px`) | `400` | `1.4` | `0` | All text/number/select/date inputs |
| `--type-numeric` | `0.928rem` (`13px`) | `600` | `1.3` | `0` | Financial amounts (`tabular-nums`) |
| `--type-table-td` | `0.857rem` (`12px`) | `400` | `1.4` | `0` | Business data table cells |
| `--type-table-th` | `0.785rem` (`11px`) | `600` | `1.3` | `0.03em` | Table column headers (secondary metadata) |
| `--type-caption` | `0.785rem` (`11px`) | `400` | `1.4` | `0.01em` | Helper text, timestamps, `<kbd>` hints, tooltips |
| `--type-overline` | `0.714rem` (`10px`) | `600` | `1.3` | `0.06em` | Sidebar section headers (uppercase only) |

### 8.4 Urdu & Mixed-Script Rules (Preventing Clipping)
- Urdu blocks and inputs **must** set `dir="rtl"` (or `dir="auto"` for mixed input), `font-family: var(--font-urdu)`, and `line-height: 1.85` to accommodate tall Nastaliq ascenders/descenders and stacked ligatures.
- **Controls, Tables, Dialogs, Buttons, Navigation:** Containers holding Urdu text must use `min-height` (never fixed `height` with `overflow: hidden`): `>= 36px` for inputs/buttons/table rows, `padding-block: 4px`+, and `line-height: 1.85`.
- **Mixed English + Urdu & Numerals:** Isolate directional runs with `unicode-bidi: isolate` / `dir="auto"`; wrap Latin SKUs and financial numerals (`tabular-nums`) in `<span dir="ltr">` so numbers and punctuation (`Rs. 1,250.00`) never reorder inside RTL sentences.

---

## 9. Spacing System & Dimension Rules

Theme 1 strictly separates **Base Spacing Tokens** (4px grid), **Component Dimensions**, and **Permitted Optical Exceptions**.

### 9.1 A. Base Spacing Tokens (Strict 4px Grid)

| Token | Value | Standard Usage |
| :--- | :--- | :--- |
| `--space-0` | `0px` | Reset |
| `--space-1` | `4px` | Tight gaps (adjacent table action buttons, badge-to-text, label-to-input) |
| `--space-2` | `8px` | Icon-to-text gap (`lg`/`pos`), form footer button gap, compact grid gap |
| `--space-3` | `12px` | Shell outer padding, sidebar gap, form row gap, toolbar item gap |
| `--space-4` | `16px` | Standard card padding, section gap, modal body padding, form column gap |
| `--space-5` | `20px` | Modal horizontal padding, elevated header padding |
| `--space-6` | `24px` | Major page section separation |
| `--space-8` | `32px` | Empty state vertical padding |

### 9.2 B. Component Dimensions (Fixed Sizing Tokens)
- **Control Heights:** `--control-h-xs: 26px`, `--control-h-sm: 30px`, `--control-h-md: 34px`, `--control-h-lg: 40px`, `--control-h-pos: 44px`.
- **Border Widths:** `--border-w-thin: 1px`, `--border-w-focus: 2px`, `--border-w-accent: 3px`.
- **Icon Sizes:** `--icon-xs: 14px`, `--icon-sm: 14px`, `--icon-md: 16px`, `--icon-lg: 18px`, `--icon-xl: 24px`, `--icon-empty: 40px`.
- **Layout Widths:** `--sidebar-w-expanded: 244px`, `--sidebar-w-collapsed: 60px`, `--topbar-h: 46px`.

### 9.3 C. Permitted Non-Grid Optical Exceptions
Non-4px values are **prohibited** except for these 5 documented optical adjustments:
1. `2px`: Focus ring outline & offset, vertical gap between stacked sidebar nav items, badge vertical padding (`2px 8px`).
2. `3px`: Segmented tab bar inner padding, toast/active-nav accent bar width, `xs` hit-target expansion inset (`-3px`).
3. `6px`: Optical icon-to-text gap inside `sm`/`md` buttons; compact POS table cell vertical padding (`6px 12px`).
4. `10px`: Optical horizontal padding inside `sm` buttons and `sm`/`md` inputs (`0 10px`).
5. `14px`: Optical horizontal padding inside `md` buttons (`0 14px`) and KPI card vertical padding (`14px 16px`).

---

## 10. Layout System

- **Desktop App Shell (`.workspace-shell`):** `width: 100%; max-width: 100%; box-sizing: border-box; overflow-x: clip;`, flex row with `--space-3` (`12px`) gap and `--space-3` (`12px`) padding.
- **Sidebar Slot:** `--sidebar-w-expanded` (`244px`) when pinned, `--sidebar-w-collapsed` (`60px`) compact rail, or `12px`-offset floating dock (`max-width: calc(100vw - 24px)`) when auto-hidden.
- **Topbar (`.workspace-topbar`):** `--topbar-h` (`46px`) min-height, flex row that wraps cleanly on narrow windows (`< 1280px`) without forcing horizontal overflow.
- **Main Content Area (`.workspace-main`):** `flex: 1; min-width: 0; max-width: 100%;`.
- **Forms:** 2-column or 3-column CSS Grid (`max-width: 1200px`), `--space-4` (`16px`) column gap, `--space-3` (`12px`) row gap.
- **POS Full-Screen Workflow:** Occupies `100dvh` with a `44px` POS header bar and 2-column split (Left 65–68% `min-width: 0` cart & search; Right 32–35% `min-width: 320px` customer, summary & tender controls; stacks cleanly below `1024px`).

---

## 11. Button System & Semantic Action Rules

Every button in Karobar-App **must** render through one unified `<Button>` primitive with two orthogonal axes: **Category (`variant`)** and **Semantic Intent (`intent`)**.

### 11.1 Primary (`variant="primary"`) & Workflow Rule
- **Workflow Rule:** The **Primary** button is strictly the **single action that advances or completes the principal task of the current workflow**:
  - Product / Customer / Supplier form → **Save**
  - Sale Invoice / POS → **Complete Sale**
  - Purchase Order / Invoice workflow → **Submit / Save**
  - Report filter bar → **Generate / Apply** (when manual apply is required)
  - Confirmation dialog → **Confirm** the specific operation (e.g., *Delete*, *Void*, *Restore*, *Approve*)
  - Approval workflow → **Approve** (only when approval is the principal task of that screen/dialog)
- **Strict Cap:** Maximum **one** Primary CTA per toolbar, form footer, or dialog footer. Alternative actions (*Save & Print*, *Save & Close*, *Export*, *Cancel*, *Back*) **must** remain Secondary or Tertiary unless they belong to a separate workflow step.
- **Appearance:** Solid `--btn-primary-bg` (default `#0F766E`), text `--btn-primary-ink` (`#FFFFFF`), border `1px solid transparent`.

### 11.2 Secondary (`variant="secondary"`)
- **Purpose:** Supporting workflow actions (e.g., *Cancel*, *Back*, *Close*, *Save & Print*, *Export*, *Filter*, *Reset*).
- **Appearance:** Fill `--btn-secondary-bg` (`--color-surface`), border `1px solid var(--btn-secondary-border)`, text `--color-text-primary`. Hover shifts to `--btn-secondary-hover` (`--color-surface-hover`) + `--color-border-strong`.

### 11.3 Tertiary (`variant="tertiary"`)
- **Purpose:** Low-emphasis inline actions and toolbar utilities (e.g., *View all*, *Clear filter*, *Compact Rail*, modal close `X`).
- **Forms:** Text-only, Icon + Text, or Icon-only (Icon-only **must** include `aria-label` and `<Tooltip>`).
- **Appearance:** Transparent background, `1px solid transparent` border, text `--btn-tertiary-fg` (`--color-text-secondary`). Hover fills `--btn-tertiary-hover` (`--color-surface-hover`) and shifts ink to `--color-text-primary`.

### 11.4 Action (`variant="action"`) & Semantic Action Matrix
- **Trigger vs. Confirmation Rule:** A compact table-row or toolbar **trigger** (`variant="action"`, `emphasis="ghost"`) initiates or opens an operation. For destructive/irreversible operations (**Void**, **Delete**, **Reject**), the trigger **must never** execute the mutation directly — it opens a confirmation dialog whose **Confirm** button executes the operation.
- **Treatment Definitions:**
  - `ghost`: Transparent background at rest, semantic foreground ink; tinted soft fill on hover.
  - `hover-only`: Neutral ink at rest, semantic ink + soft fill revealed on hover (used when keeping dense rows calm).
  - `soft`: Semantic `fg` on semantic `bg` + `border` at rest (used for inline status-action chips).
  - `solid`: Solid semantic fill with `#FFFFFF` ink — **strictly prohibited in table rows** and reserved exclusively for modal confirmation buttons.

| Operation | `intent` | Trigger Treatment (Table / Toolbar) | Confirmation Dialog Treatment | Icon Usage | Text Usage | Confirmation Required? | Primary Eligible? | Allowed in Table Rows? |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **View** | `neutral` | `ghost` (`--color-text-secondary` → `--color-surface-hover`) | N/A | `EyeIcon` | Icon-only (table) / Icon+Text | No | **No** (Non-primary) | Yes (trigger) |
| **Edit** | `info` | `ghost` (`--btn-action-edit-fg` → `--btn-action-edit-bg`) | N/A | `PencilSquareIcon` | Icon-only (table) / Icon+Text | No | **No** (Non-primary) | Yes (trigger) |
| **Print** | `info` | `ghost` (`--btn-action-edit-fg` → `--btn-action-edit-bg`) | N/A | `PrinterIcon` | Icon-only (table) / Icon+Text | No | **No** (Non-primary) | Yes (trigger) |
| **Download** | `info` | `ghost` (`--btn-action-edit-fg` → `--btn-action-edit-bg`) | N/A | `ArrowDownTrayIcon` | Icon-only (table) / Icon+Text | No | **No** (Non-primary) | Yes (trigger) |
| **Duplicate** | `neutral` | `ghost` (`--color-text-secondary` → `--color-surface-hover`) | N/A | `DocumentDuplicateIcon` | Icon-only (table) / Icon+Text | No | **No** (Non-primary) | Yes (trigger) |
| **Restore** | `success` | `ghost` (`--btn-action-approve-fg` → `--btn-action-approve-bg`) | `solid` (`--color-success-solid` + `#FFFFFF`) | `ArrowUturnLeftIcon` | Icon-only (table) / Icon+Text (modal) | Recommended | **Only** inside Restore confirmation dialog | Yes (trigger) |
| **Approve** | `success` | `ghost` or `soft` (`--btn-action-approve-fg` / `--btn-action-approve-bg`) | `solid` (`--color-success-solid` + `#FFFFFF`) | `CheckCircleIcon` | Icon+Text in detail toolbars/modals | Yes (financial/PO) | **Yes**, when approval is the principal workflow action | Yes (trigger) |
| **Archive** | `warning` | `ghost` (`--color-warning-fg` → `--color-warning-bg`) | `solid` (`--color-warning-solid` + `#FFFFFF`) | `ArchiveBoxIcon` | Icon-only (table) / Icon+Text (modal) | Yes | **No** (Not a routine Primary) | Yes (trigger) |
| **Void** | `warning` | `ghost` (`--color-warning-fg` → `--color-warning-bg`) | `solid` (`--color-warning-solid` or `--color-danger-solid` + `#FFFFFF`) | `NoSymbolIcon` | Icon+Text (toolbar) / Icon-only (tight table) | **Mandatory** (`VoidInvoiceModal`) | **Only** as the confirmation dialog's Primary action | Yes (trigger only; never executes directly) |
| **Delete** | `danger` | `hover-only` or `ghost` (`--btn-action-delete-fg` → `--btn-action-delete-bg`) | `solid` (`--color-danger-solid` + `#FFFFFF`) | `TrashIcon` | Icon-only (table) / Icon+Text (modal) | **Mandatory** (`DeleteConfirmationModal`) | **Only** as the confirmation dialog's destructive Primary action | Yes (trigger only; never executes directly) |
| **Reject** | `danger` | `ghost` (`--btn-action-delete-fg` → `--btn-action-delete-bg`) | `solid` (`--color-danger-solid` + `#FFFFFF`) | `XCircleIcon` | Icon+Text (approval) / Icon-only (table) | **Mandatory** | **Only** as the confirmation dialog's destructive Primary action | Yes (trigger only; never executes directly) |

---

## 12. Button Sizes & Interactive Hit Targets

| Size | Visual Height | Width Behavior | Padding (`H × V`) | Font Size / Weight | Icon Size | Icon Gap | Radius | Min Width | Effective Interactive Hit Area | Allowed Contexts |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `xs` | `26px` (`--control-h-xs`) | Hug / `26px` square | `8px × 3px` (`0` if icon) | `12px` / `500` | `14px` | `4px` | `4px` (`--radius-xs`) | `26px` | `26×26px` visual; expand to `32×32px` via `::after { content: ""; position: absolute; inset: -3px; }` when `>= 6px` gap exists (or keep `>= 4px` gap in `32px` compact rows so adjacent hit areas never overlap) | **Strictly restricted:** Inline table row & dense list action triggers only |
| `sm` | `30px` (`--control-h-sm`) | Hug / `30px` square | `10px × 5px` (`0` if icon) | `12px` / `500` | `14px` | `6px` | `6px` (`--radius-sm`) | `30px` | `30×30px` (or `34×34px` via `inset: -2px` where toolbar height allows) | Toolbars, filter bars, topbar controls, pagination |
| `md` | `34px` (`--control-h-md`) | Hug (or `w-full` in narrow modals) | `14px × 7px` | `12px` / `600` | `16px` | `6px` | `6px` (`--radius-sm`) | `72px` | `>= 34×34px` | **Default:** General app buttons, forms, dialogs |
| `lg` | `40px` (`--control-h-lg`) | Hug or `w-full` | `18px × 9px` | `13px` / `600` | `18px` | `8px` | `10px` (`--radius-md`) | `96px` | `>= 40×40px` | Primary auth submit, high-emphasis dialog confirm |
| `pos` | `44px` (`--control-h-pos`) | `w-full` or fixed | `18px × 10px` | `14px` / `600` | `18px` | `8px` | `10px` (`--radius-md`) | `110px` | `>= 44×44px` (touch & mouse friendly) | **POS Checkout:** Complete Sale, Tender, Cash/Card |

- **Mouse, Keyboard & Touch Behavior:** All `<Button>` controls activate on `Enter`, `Space`, and primary pointer click, use `type="button"` unless `type="submit"` is explicit, and show `:focus-visible`. Touch/stylus targets on POS use `pos` (`44×44px`) or `lg` (`40×40px`).
- **Windows High-DPI Clipping Rule:** Never set fixed `width` on text buttons; always use `min-width` + `white-space: nowrap` (or wrap cleanly inside responsive toolbars) so `125%`–`175%` Windows DPI scaling never clips labels.

---

## 13. Button States

| State | Visual & Behavioral Specification |
| :--- | :--- |
| **Default** | Base fill, border, and ink per category. |
| **Hover** | `--motion-fast` (`140ms ease-out`) transition to hover fill/border. No `scale()` bounce or vertical jump. |
| **Focus / `:focus-visible`** | `2px solid var(--color-border-focus)` with `outline-offset: 2px`. Never suppressed. |
| **Pressed (`:active`)** | Active fill (`--color-brand-primary-active` or `--color-surface-active`); optional `translateY(0.5px)`. |
| **Disabled** | `opacity: 0.52`, `cursor: not-allowed`, `pointer-events: none` on the `<button>`, fill `--color-surface-disabled`, text `--color-text-disabled`, border `--color-border-disabled`. **Tooltip Rule:** When a disabled button requires an explanatory tooltip (e.g., *"Shift must be open"*), wrap the `<button>` in a focusable/hoverable `<span tabindex="0">` wrapper so the `<Tooltip>` remains accessible while the inner `<button>` retains `pointer-events: none`. |
| **Loading** | Prepend `14px` spinner (`animate-spin`), preserve button `min-width`, set `aria-busy="true"` and `disabled`, keep descriptive text (e.g., *"Saving..."*). |
| **Selected / Toggle On** | Fill `--color-brand-primary-soft`, border `1px solid var(--color-border-selected)`, text `--color-brand-primary-ink`, `aria-pressed="true"`. |
| **Toggle Off** | Standard Secondary appearance, `aria-pressed="false"`. |

---

## 14. Inputs, Forms, and Date Pickers

- **Purpose:** Consistent, accessible data entry across inventory, invoices, and settings.
- **Anatomy:** Label (`--type-label`, required `*` in `--color-danger-fg`) → Input container → Inline error/helper (`--type-caption`).
- **Sizes:** `sm` (`--control-h-sm` `30px` for filter toolbars), `md` (`--input-h` / `--control-h-md` `34px` default), `lg` (`--control-h-lg` `40px` for POS barcode input). Urdu inputs use `min-height: 36px` + `line-height: 1.85`.
- **Tokens:** Background `--input-bg`, border `1px solid var(--input-border)` (`>= 3.0:1`), radius `--radius-sm` (`6px`), padding `0 10px`, text `--type-input` (`13px`), placeholder `--color-text-placeholder`, `tabular-nums` for numeric/currency.
- **States:** Hover (`--color-border-strong`), Focus (`--color-border-focus` + `0 0 0 3px var(--input-focus-ring)`), Error (`--color-danger-fg` + `aria-invalid="true"` + `aria-describedby`), Disabled (`--color-surface-disabled` + `--color-text-disabled`).
- **Checkboxes / Radios / Switches:** `16px × 16px` control (`--radius-xs` checkbox, `--radius-pill` radio/switch), `8px` gap to label, `--color-brand-primary` checked fill.
- **Date Pickers (`<ModernDatePicker>`):** Must use `portalId="datepicker-portal"` and `popperProps={{ strategy: "fixed" }}` with `z-index: 9999`. Wrapper width `>= 144px` (`w-36 sm:w-40`) prevents `DD/MM/YYYY` clipping. Raw `<input type="date">` is prohibited.

---

## 15. Tables and Data Grids

- **Purpose:** High-density scannable business records.
- **Anatomy:** Wrapped in `<Card>` (`padding: 0`, `overflow: hidden`) → Optional filter toolbar (`12px 16px`) → Scrollable wrapper (`overflow-x: auto`) → Sticky `<thead>` (`--color-bg-secondary`, `--type-table-th`, `<th scope="col">`) → `<tbody>` (`38px` standard `min-height`, `32px` compact/POS `min-height`, `1px solid var(--color-border-subtle)`) → Pagination footer (`12px 16px`).
- **Alignment & Action Column:** Text left; dates left/center; quantities, prices, totals **right-aligned** (`tabular-nums`); action column right-aligned with `--space-1` (`4px`) gap between `xs` triggers.
- **States:** Row hover `--color-surface-hover`; selected `--color-surface-selected` + `2px` left `--color-border-selected` border; empty state (`--icon-empty` `40px` muted icon + `--type-h3` + 1-line guidance); skeleton rows matching `38px` height.
- **Urdu / Mixed-Script Rows:** Rows containing Urdu text expand naturally (`height: auto; min-height: 38px; line-height: 1.85`) without clipping.
- **Prohibited:** `backdrop-filter: blur()` on table containers, `xs` buttons outside action columns.

---

## 16. Cards and Dashboard Components

Consolidates `<GlassCard>`, `.products-panel`, `.dashboard-panel`, and `.settings-panel` into one `<Card>` primitive:
- **Standard Card:** `--color-surface`, `1px solid var(--color-border-subtle)`, `--radius-md` (`10px`), `--shadow-none`, padding `--space-4` (`16px`).
- **Elevated Card:** `--color-surface-elevated`, `1px solid var(--color-border-default)`, `--shadow-elevated`.
- **KPI / Statistic Card:** Padding `14px 16px`; top row (label `--type-label` + `16px` icon in `32px` soft-tinted square), middle row (`--type-display` `tabular-nums`), bottom row (semantic delta badge + period caption).
- **Interactive Card:** Hover shifts border to `--color-border-strong` and shadow to `--shadow-subtle`; `:focus-visible` ring on focusable cards.
- **Responsive KPI Grid:** 4-col (`>= 1280px` with `minmax(0, 1fr)` so cards never clip at `1280px`) → 2-col (`1024px–1279px`) → 1-col (`< 1024px`).

---

## 17. Dialogs and Modals

- **Anatomy:** Backdrop (`rgba(11, 17, 23, 0.52)`) → Dialog panel (`--color-surface-elevated`, `1px solid var(--color-border-default)`, `--radius-lg` `14px`, `--shadow-dialog`) → Header (`--type-h2` + `30px` `sm` Tertiary close button) → Scrollable Body (`max-height: calc(100dvh - 180px)`, `16px 20px` padding) → Footer (`12px 20px`, right-aligned buttons, `--space-2` `8px` gap).
- **Widths:** Confirmation `420px`, Form `560px`, Complex/Table `780px`–`960px` (always `max-width: calc(100vw - 24px)`).
- **Keyboard & Accessibility:** `role="dialog"`, `aria-modal="true"`, `aria-labelledby`, focus trap on open, `Escape` closes (unless an active commit is in progress). Destructive confirmations place initial focus on **Cancel** (Secondary) and use `solid` Danger confirmation for the Primary dialog action.

---

## 18. Navigation

- **Pinned Sidebar:** `--sidebar-w-expanded` (`244px`), `--color-bg-secondary`, `1px solid var(--color-border-subtle)`, `--radius-md` (`10px`).
- **Collapsed Rail:** `--sidebar-w-collapsed` (`60px`), icon-only with mandatory `<Tooltip>`.
- **Nav Item:** `32px` `min-height`, `--radius-sm` (`6px`), `--type-label` (`12px`, `min-width: 0` with `text-overflow: ellipsis` or clean wrapping for Urdu `line-height: 1.85`), `16px` (`--icon-md`) icon. Active uses `--color-surface-selected`, `--color-brand-primary-ink`, and `3px` (`--border-w-accent`) left accent bar.
- **Section Headers:** `--type-overline` (`10px` uppercase, `--color-text-tertiary` `4.90:1` Light / `6.56:1` Dark on `--color-bg-secondary`).
- **Topbar:** `--topbar-h` (`46px`) `min-height`, `flex-wrap: wrap` so items wrap cleanly onto 2 rows below `1280px` (`<kbd>` hints shown at `2xl:` only).
- **Responsive:** Slide-over drawer (`244px`) on `< 1024px` with `Escape` and backdrop dismiss.

---

## 19. Dropdowns and Menus

- **Portal Rule:** All dropdowns, `react-select` menus, and `<ModernDatePicker>` popovers **must** portal to `document.body` (`#datepicker-portal`, `menuPortalTarget={document.body}`) with `z-index: 9999`.
- **Appearance:** `--color-surface-elevated`, `1px solid var(--color-border-default)`, `--radius-md` (`10px`), `--shadow-elevated`, `--space-1` (`4px`) padding.
- **Items:** `32px` `min-height`, `6px 10px` padding, `--radius-sm` (`6px`), `--type-body-sm` (`12px`). Hover `--color-surface-hover`; selected `--color-surface-selected`; disabled `--color-text-disabled`.
- **Keyboard & Accessibility:** `ArrowUp` / `ArrowDown` navigation, `Enter` select, `Escape` close, `role="listbox"` / `role="menu"`.

---

## 20. Badges and Status Indicators

- **Shape:** `--radius-pill` (`9999px`) for status pills/counts; `--radius-sm` (`6px`) for SKU/batch/schedule codes.
- **Sizes:** `sm` (`20px` `min-height`, `11px` `--type-caption`), `md` (`24px` `min-height`, `12px` `--type-label` `600` weight), `2px 8px` padding.
- **Tokens:** Section 6 `fg` / `bg` / `border` (or `solid` with `#FFFFFF` ink for high-priority counts).
- **Accessibility:** Must always contain text (never a bare colored dot without a label).

---

## 21. Toasts and Notifications

- **Toasts (`react-hot-toast`):** Top-right (`16px` offset), max width `380px` (`max-width: calc(100vw - 24px)`), `--color-surface-elevated`, `1px solid var(--color-border-default)`, `3px` (`--border-w-accent`) left semantic bar, `--radius-md`, `--shadow-elevated`. Duration: `3500ms` (Success/Info), `5000ms` (Warning/Error). Uses `role="status"` / `aria-live="polite"`.
- **Notification Center:** Grouped by severity with unread count badge and "Mark all read" Tertiary action.

---

## 22. Tabs

- **Segmented Bar:** `--color-bg-secondary`, `3px` inner padding, `--radius-md` (`10px`), `1px solid var(--color-border-subtle)`.
- **Tab Item:** `--control-h-sm` (`30px`) `min-height`, `4px 12px` padding, `--radius-sm` (`6px`), `--type-label` (`12px`), `white-space: nowrap`. Active uses `--color-surface` + `--color-text-primary` (`600`) + `--shadow-subtle`.
- **Keyboard & Accessibility:** `role="tablist"`, `role="tab"`, `aria-selected`, `ArrowLeft` / `ArrowRight` switching; wraps or scrolls horizontally on `< 1024px`.

---

## 23. Tooltips

- **Mandatory:** On every icon-only button and truncated table cell.
- **Appearance:** `#111827` bg / `#FFFFFF` text (`17.74:1`) in Light Mode; `#F1F5F9` bg / `#111827` text (`16.19:1`) in Dark Mode; `--type-caption` (`11px`), `4px 8px` padding, `--radius-sm` (`6px`), `240px` max width (wraps cleanly for long/Urdu labels with `line-height: 1.85` when Urdu).
- **Timing & Accessibility:** `300ms` open delay, `0ms` close delay; triggers on both hover and `:focus-visible`; `role="tooltip"` + `aria-describedby`.

---

## 24. Icons

- **Library:** Exclusively `@heroicons/react` v2.2 (`24/outline` default; `24/solid` only for active/filled states like favorites).
- **Prohibited:** Mixing icon libraries or using Unicode emojis as functional UI icons.
- **Sizes:** `--icon-xs` (`14px`), `--icon-sm` (`14px`), `--icon-md` (`16px`), `--icon-lg` (`18px`), `--icon-xl` (`24px`), `--icon-empty` (`40px`). Decorative icons must set `aria-hidden="true"`.

---

## 25. Radius System

| Token | Value | Usage |
| :--- | :--- | :--- |
| `--radius-xs` | `4px` | `xs` buttons, inline code/SKU chips, checkboxes |
| `--radius-sm` | `6px` | `sm`/`md` buttons, inputs, selects, nav items, tabs, menu items, tooltips |
| `--radius-md` | `10px` | Cards, KPI tiles, dropdowns, popovers, toasts, `lg`/`pos` buttons, sidebar panel |
| `--radius-lg` | `14px` | Dialogs, modals, drawers |
| `--radius-pill` | `9999px` | Status badges, notification counters, toggle switches |

---

## 26. Shadow System

| Token | Light Mode | Dark Mode | Usage |
| :--- | :--- | :--- | :--- |
| `--shadow-none` | `none` | `none` | Standard cards, table containers, inline panels |
| `--shadow-subtle` | `0 1px 2px rgba(15, 23, 42, 0.05)` | `0 1px 2px rgba(0, 0, 0, 0.35)` | Active tabs, hover cards, topbar |
| `--shadow-elevated` | `0 6px 18px -4px rgba(15, 23, 42, 0.10), 0 0 0 1px rgba(15, 23, 42, 0.04)` | `0 8px 20px -4px rgba(0, 0, 0, 0.55)` | Dropdown menus, date pickers, toasts, floating dock |
| `--shadow-dialog` | `0 20px 44px -12px rgba(15, 23, 42, 0.22)` | `0 24px 52px -12px rgba(0, 0, 0, 0.72)` | Modals, confirmation dialogs |

---

## 27. Charts and Data Visualization

| Token | Series | Light Mode (vs `#FFFFFF`) | Dark Mode (vs `#131B24`) | Contrast Classification |
| :--- | :--- | :--- | :--- | :--- |
| `--chart-sales` | Sales / Revenue | `#0F766E` (`5.47:1`) | `#14B8A6` (`6.97:1`) | AA-Text & Graphics |
| `--chart-purchases` | Purchases / COGS | `#0369A1` (`5.93:1`) | `#38BDF8` (`8.10:1`) | AA-Text & Graphics |
| `--chart-profit` | Net Profit / Margin | `#15803D` (`5.02:1`) | `#4ADE80` (`9.96:1`) | AA-Text & Graphics |
| `--chart-expenses` | Expenses / Returns | `#B91C1C` (`6.47:1`) | `#F87171` (`6.27:1`) | AA-Text & Graphics |
| `--chart-inventory` | Stock Valuation | `#4F46E5` (`6.29:1`) | `#818CF8` (`5.82:1`) | AA-Text & Graphics |
| `--chart-cash` | Cash / Liquid | `#0D9488` (`3.74:1`) | `#2DD4BF` (`9.32:1`) | **Light: Graphics-only (`>= 3.0:1`, prohibited for small text)**; Dark: AA-Text |
| `--chart-credit` | Credit / Receivables | `#B45309` (`5.02:1`) | `#FBBF24` (`10.40:1`) | AA-Text & Graphics |
| `--chart-compare` | Prior Period | `#5B6A7E` (`5.52:1`) | `#94A3B8` (`6.77:1`) | AA-Text & Graphics |

- Gridlines use `--color-border-subtle` (`strokeDasharray="3 3"`), axis labels use `11px` (`--type-caption`) `--color-text-tertiary` (`5.18:1` on `--color-bg-primary`), and tooltips use `--color-surface-elevated` with `tabular-nums`.

---

## 28. POS Design Standards

- **Priority:** High-speed scanning, zero-latency keyboard flow, and error prevention.
- **Verified Keyboard Workflows (Must Be Preserved — `BarcodePos.jsx` lines 814–840):**
  - `F2`: Focus Barcode / SKU input
  - `F3`: Focus Product Search (`ProductSearchInput`)
  - `F4` or `Alt+S`: **Complete Sale**
  - `F8`: Park Cart (hold current cart)
  - `Alt+C`: Exact Total / Exact Cash
- **Layout:** `40px` (`lg`) barcode input; `32px` `min-height` compact cart rows with inline qty steppers; `65–68%` (`min-width: 0`) cart pane + `32–35%` (`min-width: 320px`) right summary panel (`>= 1024px`, stacked below `1024px`) with **Grand Total** in `--type-display` (`24px` bold); full-width `pos` (`44px`) Primary **Complete Sale** button.

---

## 29. Inventory Design Standards

- **Stock Quantities:** Always `tabular-nums` (e.g., `12 Packs · 120 Units`).
- **Stock Badges:** `In Stock` (Success), `Low Stock` (Warning + `ExclamationTriangleIcon`), `Out of Stock` (Danger).
- **Expiry Tiers:** `Expired` (`<= 0d`, Danger), `Critical` (`1–30d`, Danger), `Near Expiry` (`31–90d`, Warning), `Safe` (`> 90d`, neutral text).
- **Controlled Drugs:** Narcotic / Schedule items display a distinct `Info` or `Warning` schedule chip (`Narcotic` / `Rx`).

---

## 30. Financial Data Presentation

- **Numerals:** `tabular-nums` mandatory on all amounts.
- **Format:** `Rs.` (or store currency) with 2 decimal places (`Rs. 1,250.00`).
- **Sign & Color:** Positive/Profit uses `--color-success-fg` (`+` prefix on deltas); Negative/Loss/Overdue uses `--color-danger-fg` (`-` prefix); Debit (`Dr`) and Credit (`Cr`) must always include text labels alongside color.

---

## 31. Reports

- **3-Zone Layout:** (1) Header + Export/Print Secondary actions → (2) Filter bar (`ModernDatePicker` + `SearchSelect`) → (3) Up to 4 KPI summary cards + sticky-header `.report-table` with totals footer (`--color-bg-secondary`, `600` weight).
- **Print (`@media print`):** Hides sidebar, topbar, filter inputs, and action buttons; forces `#FFFFFF` background and `#000000` ink (approved exception in Section 39).

---

## 32. Settings

- **Verified Structure (`Setting.jsx`):** Category tabs (`Store Profile`, `Sales & Currency`, `Appearance & Theme`, `Pharmacy & Stickers`, `Operator PINs`, `FBR Fiscalization`, `Document Sharing` [`whatsapp`, `smtp`, `pdf_design`], `Print & Receipt Layouts`, `Cube AI Assistant`, `Software License`) + grouped `--color-surface` cards (`16px` padding). *(Note: `Backups / SQLite Import` and `Users & Roles` are separate routes, not tabs inside `Setting.jsx`.)*
- **Appearance Section:** Live preview swatch/button bar + **Reset to Apothecary Slate Defaults** Secondary button.

---

## 33. Responsive Behavior & Windows DPI Scaling

Physical monitor resolution differs from **effective CSS viewport** (`Effective Width = Physical Width ÷ Windows DPI Scale`). **Browser-only tests do not constitute Windows WebView2 or OS DPI verification.**

| Physical × Windows DPI | Effective CSS Viewport | Current Verification Status | Required Layout Behavior |
| :--- | :--- | :--- | :--- |
| `1920×1080` @ `100%` | `1920×1080` | **Not Tested — Acceptance Test Required** (WebView2) | Pinned `244px` sidebar, single-row topbar with `<kbd>` hints, 4-col KPI grid, full tables. |
| `1920×1080` @ `125%` | `1536×864` | **Not Tested — Acceptance Test Required** (WebView2) | Same as `>= 1440px` tier (`1440×900` verified in Chrome at 100%). |
| `1920×1080` @ `150%` | `1280×720` | **Not Tested — Acceptance Test Required** (WebView2) | Pinned `244px` sidebar, single-row topbar (`<kbd>` hints hidden `< 2xl`), 4-col KPI grid (`minmax(0, 1fr)`). |
| `1920×1080` @ `175%` | `1097×617` | **Not Tested — Acceptance Test Required** (WebView2) | `60px` collapsed rail or `244px` sidebar, wrapping topbar, 2-col KPI grid, horizontal table scroll inside `<Card>`. |
| `1366×768` @ `100%` | `1366×768` | **Not Tested — Acceptance Test Required** (WebView2) | Pinned `244px` sidebar, single-row topbar, 4-col KPI grid (`minmax(0, 1fr)`). |
| `1366×768` @ `125%` | `1093×614` | **Not Tested — Acceptance Test Required** (WebView2) | Wrapping topbar, 2-col KPI grid, horizontal table scroll inside `<Card>`. |
| `1366×768` @ `150%` | `911×512` | **Not Tested — Acceptance Test Required** (WebView2) | Compact/drawer sidebar, 1-col KPI/form grids, stacked POS tender summary. |
| `1280×720` @ `100%` | `1280×720` | **Not Tested — Acceptance Test Required** (WebView2) | Pinned `244px` sidebar, single-row topbar, 4-col KPI grid (`1280×800` verified in Chrome at 100%). |
| `1280×720` @ `150%` | `853×480` | **Not Tested — Acceptance Test Required** (WebView2) | Drawer sidebar, wrapping topbar, 1-col grids, stacked POS, scrollable modal bodies. |
| `1024×768` @ `100%` | `1024×768` | **Verified in Chrome (100% zoom)**; WebView2 Pending | Wrapping topbar, 2-col KPI grid, zero shell horizontal clipping. |
| `800×600` (Min Target) | `800×600` | **Not Tested — Acceptance Test Required** | Minimum supported effective CSS viewport (see criteria below). |

### 33.1 Minimum Effective Viewport (`800×600`) Acceptance Criteria
Every redesigned screen must pass all 9 checks at `800×600` effective CSS pixels:
1. **Sidebar:** Switches to `244px` slide-over drawer with `Escape`/backdrop close; never pushes content off-screen.
2. **Topbar:** Wraps cleanly onto 2 rows without clipping action buttons.
3. **Tables:** Wide tables scroll inside `<Card>` (`overflow-x: auto`); page shell has `0px` horizontal overflow.
4. **Forms:** Multi-column grids collapse to 1 column (`minmax(0, 1fr)`).
5. **Modal Dialogs:** Width `<= calc(100vw - 24px)`, body scrolls inside `max-height: calc(100dvh - 180px)`, footer buttons stay visible.
6. **POS:** Stacks right summary/tender panel cleanly below cart without hiding **Complete Sale**.
7. **Buttons:** Wrap cleanly inside toolbars (`min-width` + `white-space: nowrap`, no text truncation).
8. **Urdu RTL:** Logical properties (`padding-inline`, `text-align: start`) mirror cleanly with `line-height: 1.85`.
9. **Horizontal Overflow:** `document.documentElement.scrollWidth <= window.innerWidth`.

---

## 34. Accessibility & Verified Keyboard Workflows

- **Contrast:** Verified `>= 4.5:1` text and `>= 3.0:1` interactive borders/icons in Light & Dark Mode (Section 5.5).
- **Verified Global Shortcuts (Must Be Preserved):**
  - `Alt+K`: Quick Page Navigation Search (`Topbar.jsx` line 610)
  - `Alt+P`: Global Product & Batch Lookup (`Topbar.jsx` line 598) — **Contextual Override:** on `/sale-invoices/:id`, `Alt+P` prints the invoice
  - `Alt+D`: Cash Drawer Register modal (`Topbar.jsx` line 617)
  - `Alt+A`: Financial Accounts Register modal (`Topbar.jsx` line 626)
  - `Alt+G`: Screen-Aware Bilingual Guide Bot (`Topbar.jsx` line 633)
  - `Ctrl+R` / `Cmd+R`: Refresh Dashboard data (`Dashboard.jsx` line 720) — **Contextual Override:** overrides browser reload while on Dashboard
  - `Escape`: Close active modal, drawer, or dropdown (`Topbar.jsx` line 686, `KeyboardShortcutsModal.jsx` line 225)
- **Focus & Errors:** `2px solid var(--color-border-focus)` (`outline-offset: 2px`) on `:focus-visible`; `aria-invalid="true"` + `aria-describedby` on invalid fields; never use color alone for status.

---

## 35. Animation and Motion

- **Tokens:** `--motion-fast: 140ms ease-out` (hover/focus/tabs), `--motion-normal: 220ms cubic-bezier(0.22, 1, 0.36, 1)` (modals/drawers).
- **Prohibited:** Bouncing springs, `scale()` hover enlargements on nav items/buttons, or continuous pulse/float animations on business controls.
- **Reduced Motion:** `@media (prefers-reduced-motion: reduce)` disables all non-essential transitions and animations.

---

## 36. Canonical Design Token Registry

Every single design token in Theme 1 is registered individually below with exact deterministic values. **No shorthand ranges. No vague section references.**

| Token Name | Category | Purpose | Light Mode | Dark Mode | Customizable | Derived | Derivation Formula | Allowed Usage | Prohibited Usage |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `--color-bg-app` | background | Root canvas behind shell | `#F3F6F8` | `#0B1117` | No | No | `—` | `body` / root app wrapper | Cards, inputs, buttons |
| `--color-bg-primary` | background | Main workspace canvas | `#F6F8F9` | `#0F161E` | No | No | `—` | `.workspace-shell`, `.workspace-main` | Modals, elevated menus |
| `--color-bg-secondary` | background | Sidebar, toolbar, `<thead>`, tab bar | `#EEF2F5` | `#151E28` | No | No | `—` | Sidebar, table headers, tab bars | Primary text, solid buttons |
| `--color-bg-tertiary` | background | Recessed wells, `<kbd>` chips | `#E5EBEF` | `#1C2733` | No | No | `—` | Input adornments, `<kbd>` chips | Primary card backgrounds |
| `--color-surface` | surface | Standard card, input, panel fill | `#FFFFFF` | `#131B24` | No | No | `—` | Cards, inputs, secondary buttons | Root app canvas |
| `--color-surface-elevated` | surface | Elevated overlay surface | `#FFFFFF` | `#1A2430` | No | No | `—` | Modals, dropdowns, toasts, popovers | Inline table cells |
| `--color-surface-hover` | surface | Hover state for rows/menus | `#F1F5F8` | `#1E2A36` | No | No | `—` | Table rows, menu items, secondary hover | Default resting card fill |
| `--color-surface-active` | surface | Pressed state surface | `#E6EEF2` | `#243240` | No | No | `—` | `:active` list rows & secondary buttons | Resting backgrounds |
| `--color-surface-selected` | surface | Selected row / active nav fill | `#E6F4F2` | `#112D2B` | No | Yes | sRGB `round(0.12 * --color-brand-primary + 0.88 * --color-surface)` (L) / `0.18 + 0.82` (D) | Active nav item, selected table row | Unselected buttons |
| `--color-surface-disabled` | surface | Disabled control fill | `#F1F4F6` | `#161E27` | No | No | `—` | Disabled inputs & buttons | Active controls |
| `--color-text-primary` | text | Primary headings & data | `#111827` | `#F1F5F9` | No | No | `—` | Headings, body, input values, totals | Disabled labels |
| `--color-text-secondary` | text | Labels & descriptions | `#475569` | `#CBD5E1` | No | No | `—` | Form labels, table headers, tertiary btns | Hero KPI figures |
| `--color-text-tertiary` | text | Supporting timestamps & overlines | `#5B6A7E` | `#94A3B8` | No | No | `—` | Captions, axis labels, sidebar overlines | Primary headings |
| `--color-text-muted` | text | Secondary metadata & `<kbd>` | `#5E6D82` | `#7A8B9E` | No | No | `—` | Helper text, `<kbd>` hints | Essential table cells |
| `--color-text-placeholder` | text | Input placeholder text | `#64748B` | `#7A8B9E` | No | No | `—` | `::placeholder` only | Labels, body text, badges |
| `--color-text-disabled` | text | Disabled control text | `#9CA3AF` | `#526071` | No | No | `—` | Disabled labels & values (WCAG exempt) | Active readable text |
| `--color-text-inverse` | text | Text on dark/brand fills | `#FFFFFF` | `#FFFFFF` | No | No | `—` | Solid badges, Light-mode tooltips | Light surfaces |
| `--color-text-link` | text | Inline links & breadcrumbs | `#0F766E` | `#2DD4BF` | No | Yes | `var(--color-brand-primary-ink)` | Links, breadcrumbs | Disabled text |
| `--color-border-default` | border | Interactive control border | `#8291A0` | `#5E7083` | No | No | `—` | Inputs, secondary btns, checkboxes | Non-interactive hairlines |
| `--color-border-subtle` | border | Non-interactive hairlines | `#E2E8F0` | `#1E2A36` | No | No | `—` | Card edges, table row dividers | Interactive control borders |
| `--color-border-strong` | border | Emphasized / hover borders | `#64748B` | `#7A8B9E` | No | No | `—` | Input hover, emphasized dividers | Subtle row dividers |
| `--color-border-focus` | border | Focus-visible ring | `#0F766E` | `#2DD4BF` | No | Yes | `var(--color-brand-primary-ink)` | `:focus-visible` outlines, focused inputs | Resting borders |
| `--color-border-selected` | border | Active/selected outline | `#0F766E` | `#14B8A6` | No | Yes | `--color-brand-primary` (L) / HSL `L+15%` AA-UI (D) | Selected cards, active tabs, selected rows | Error borders |
| `--color-border-disabled` | border | Disabled control border | `#CBD5E1` | `#283543` | No | No | `—` | Disabled inputs & buttons | Active inputs |
| `--color-brand-primary` | brand | Primary brand fill | `#0F766E` | `#0F766E` | **Yes** | No | `—` (validated `>= 4.5:1` with ink in L/D) | Primary CTA default, active accents | Destructive actions |
| `--color-brand-primary-hover` | brand | Primary hover fill | `#0D645D` | `#115E59` | No | Yes | Curated default; custom HSL `L - 4%` (dark fill) / `L - 6%` (light fill) | Primary CTA hover | Resting fill |
| `--color-brand-primary-active` | brand | Primary pressed fill | `#0A504A` | `#0D4B47` | No | Yes | Curated default; custom HSL `L - 9%` (dark fill) / `L - 12%` (light fill) | Primary CTA `:active` | Resting fill |
| `--color-brand-primary-soft` | brand | Soft brand tint | `#E6F4F2` | `#112D2B` | No | Yes | `var(--color-surface-selected)` | Active chips, nav selection, toggle-on | Error states |
| `--color-brand-primary-ink` | brand | Brand text/icon on surface | `#0F766E` | `#2DD4BF` | No | Yes | `--color-brand-primary` if `>= 4.5:1` on surface, else HSL `L` adjusted to `>= 4.5:1` | Active nav text, KPI icons, links | Solid dark button fills |
| `--color-brand-secondary` | brand | Secondary structural accent | `#334155` | `#64748B` | **Yes** | No | `—` | Secondary structural/chart accents | Dark-mode body text |
| `--color-brand-secondary-hover` | brand | Secondary hover | `#1E293B` | `#94A3B8` | No | Yes | Curated default; custom HSL `L - 9%` (L) / `L + 18%` (D) | Secondary hover states | Primary CTA |
| `--color-brand-secondary-soft` | brand | Secondary soft surface | `#EEF2F6` | `#1E293B` | No | Yes | sRGB `round(0.10 * --color-brand-secondary + 0.90 * --color-surface)` | Secondary tags | Danger warnings |
| `--color-brand-accent` | brand | Clinical Sky highlight | `#0369A1` | `#38BDF8` | No | No | `—` | Sync indicators, info highlights | Error alerts |
| `--color-brand-accent-soft` | brand | Clinical Sky soft fill | `#E0F2FE` | `#0C2D42` | No | No | `—` | Info icon containers | Danger backgrounds |
| `--color-success-fg` | semantic | Success text & icons | `#15803D` | `#4ADE80` | No | No | `—` | Profit, paid badges, Approve/Restore | Destructive actions |
| `--color-success-bg` | semantic | Success soft surface | `#ECFDF5` | `#0D2818` | No | No | `—` | Success badges, Approve hover bg | Error banners |
| `--color-success-border` | semantic | Success border | `#86EFAC` | `#166534` | No | No | `—` | Success alerts & badges | Neutral cards |
| `--color-success-solid` | semantic | Success solid fill (`#FFFFFF` ink) | `#15803D` | `#15803D` | No | No | `—` | Solid badges, Restore/Approve modal confirm | Dense table rows |
| `--color-warning-fg` | semantic | Warning text & icons | `#92400E` | `#FBBF24` | No | No | `—` | Low stock, near expiry, Void/Archive | Decorative tags |
| `--color-warning-bg` | semantic | Warning soft surface | `#FFFBEB` | `#2A1F0A` | No | No | `—` | Warning badges, Void/Archive hover bg | Primary CTA |
| `--color-warning-border` | semantic | Warning border | `#FCD34D` | `#92400E` | No | No | `—` | Warning alerts & badges | Standard inputs |
| `--color-warning-solid` | semantic | Warning solid fill (`#FFFFFF` ink) | `#B45309` | `#B45309` | No | No | `—` | Solid badges, Archive/Void modal confirm | Dense table rows |
| `--color-danger-fg` | semantic | Danger text & icons | `#B91C1C` | `#F87171` | No | No | `—` | Errors, expired, Delete/Reject | Save, View, Navigation |
| `--color-danger-bg` | semantic | Danger soft surface | `#FEF2F2` | `#2C1215` | No | No | `—` | Danger badges, Delete hover bg | Routine cards |
| `--color-danger-border` | semantic | Danger border | `#FCA5A5` | `#991B1B` | No | No | `—` | Error alerts & invalid inputs | Normal inputs |
| `--color-danger-solid` | semantic | Danger solid fill (`#FFFFFF` ink) | `#B91C1C` | `#B91C1C` | No | No | `—` | Delete/Reject confirmation dialog btn | Dense table rows |
| `--color-info-fg` | semantic | Info text & icons | `#0369A1` | `#38BDF8` | No | No | `—` | Info notices, Edit/Print/Download | Success/Danger states |
| `--color-info-bg` | semantic | Info soft surface | `#F0F9FF` | `#0D2536` | No | No | `—` | Info badges, Edit/Print hover bg | Error alerts |
| `--color-info-border` | semantic | Info border | `#7DD3FC` | `#075985` | No | No | `—` | Info callouts & badges | Standard borders |
| `--color-info-solid` | semantic | Info solid fill (`#FFFFFF` ink) | `#0369A1` | `#0369A1` | No | No | `—` | Solid info badges | Dense table rows |
| `--color-neutral-fg` | semantic | Neutral badge/action ink | `#475569` | `#CBD5E1` | No | No | `—` | Neutral badges, View/Duplicate | Error alerts |
| `--color-neutral-bg` | semantic | Neutral soft surface | `#F1F5F9` | `#1E293B` | No | No | `—` | Draft/Inactive badges | Active selection |
| `--color-neutral-border` | semantic | Neutral badge border | `#CBD5E1` | `#475569` | No | No | `—` | Neutral tags & chips | Focus rings |
| `--color-neutral-solid` | semantic | Neutral solid fill (`#FFFFFF` ink) | `#475569` | `#475569` | No | No | `—` | Solid neutral count badges | Primary CTAs |
| `--btn-primary-bg` | button | Primary button background | `var(--color-brand-primary)` | `var(--color-brand-primary)` | **Yes** | No | `—` | Primary `<Button>` | Secondary/Tertiary |
| `--btn-primary-hover` | button | Primary button hover | `var(--color-brand-primary-hover)` | `var(--color-brand-primary-hover)` | No | Yes | HSL `L - 4%` (dark) / `L - 6%` (light) from `--btn-primary-bg` | Primary `<Button>:hover` | Resting fill |
| `--btn-primary-active` | button | Primary button pressed | `var(--color-brand-primary-active)` | `var(--color-brand-primary-active)` | No | Yes | HSL `L - 9%` (dark) / `L - 12%` (light) from `--btn-primary-bg` | Primary `<Button>:active` | Resting fill |
| `--btn-primary-ink` | button | Primary button text | `#FFFFFF` | `#FFFFFF` | No | Yes | WCAG 2.1 luminance `max(CR(#FFF), CR(#111827)) >= 4.5:1` | Primary `<Button>` text/icon | Low-contrast text |
| `--btn-secondary-bg` | button | Secondary button fill | `var(--color-surface)` | `var(--color-surface)` | **Yes** | No | `—` | Secondary `<Button>` | Primary CTA |
| `--btn-secondary-border` | button | Secondary button border | `var(--color-border-default)` | `var(--color-border-default)` | **Yes** | No | `—` (`>= 3.0:1` vs `--color-surface`) | Secondary `<Button>` border | Subtle dividers |
| `--btn-secondary-hover` | button | Secondary button hover | `var(--color-surface-hover)` | `var(--color-surface-hover)` | No | Yes | sRGB `L - 4%` (L) / `L + 4%` (D) from `--btn-secondary-bg` | Secondary `<Button>:hover` | Resting fill |
| `--btn-tertiary-fg` | button | Tertiary button text | `var(--color-text-secondary)` | `var(--color-text-secondary)` | **Yes** | No | `—` (`>= 4.5:1` vs `--color-surface`) | Tertiary `<Button>` | Primary CTA |
| `--btn-tertiary-hover` | button | Tertiary button hover | `var(--color-surface-hover)` | `var(--color-surface-hover)` | No | No | `—` | Tertiary `<Button>:hover` | Resting fill |
| `--btn-action-edit-fg` | button | Edit/Print/Download ink | `var(--color-info-fg)` | `var(--color-info-fg)` | Preset | No | `—` | Edit, Print, Download action btns | Delete actions |
| `--btn-action-edit-bg` | button | Edit/Print/Download hover bg | `var(--color-info-bg)` | `var(--color-info-bg)` | Preset | No | `—` | Edit, Print, Download `:hover` | Resting fill |
| `--btn-action-delete-fg` | button | Delete/Reject ink | `var(--color-danger-fg)` | `var(--color-danger-fg)` | Preset | No | `—` | Delete, Reject action btns | Edit/Save actions |
| `--btn-action-delete-bg` | button | Delete/Reject hover bg | `var(--color-danger-bg)` | `var(--color-danger-bg)` | Preset | No | `—` | Delete, Reject `:hover` | Resting fill |
| `--btn-action-approve-fg` | button | Approve/Restore ink | `var(--color-success-fg)` | `var(--color-success-fg)` | Preset | No | `—` | Approve, Restore action btns | Delete actions |
| `--btn-action-approve-bg` | button | Approve/Restore hover bg | `var(--color-success-bg)` | `var(--color-success-bg)` | Preset | No | `—` | Approve, Restore `:hover` | Resting fill |
| `--input-bg` | input | Standard input fill | `var(--color-surface)` | `var(--color-surface)` | No | No | `—` | Text, select, date inputs | Disabled inputs |
| `--input-border` | input | Standard input border | `var(--color-border-default)` | `var(--color-border-default)` | No | No | `—` | Text, select, date inputs | Error inputs |
| `--input-h` | input | Default input height | `34px` | `34px` | No | No | `—` | Standard form inputs | Toolbar `sm` / POS `lg` |
| `--input-focus-ring` | input | Input focus halo | `rgba(15, 118, 110, 0.16)` | `rgba(45, 212, 191, 0.20)` | No | Yes | `rgba(R, G, B, 0.16)` (L) / `0.20` (D) from `--color-border-focus` | Focused input `box-shadow` | Resting inputs |
| `--font-ui` | typography | Primary UI font stack | `"Inter", "Segoe UI", -apple-system, BlinkMacSystemFont, Roboto, "Helvetica Neue", Arial, sans-serif` | `"Inter", "Segoe UI", -apple-system, BlinkMacSystemFont, Roboto, "Helvetica Neue", Arial, sans-serif` | No | No | `—` | All UI text | Code/SKU monospace |
| `--font-mono` | typography | Monospace font stack | `"JetBrains Mono", "Cascadia Mono", Consolas, ui-monospace, monospace` | `"JetBrains Mono", "Cascadia Mono", Consolas, ui-monospace, monospace` | No | No | `—` | SKUs, barcodes, `<kbd>`, logs | Prose paragraphs |
| `--font-urdu` | typography | Urdu Nastaliq stack | `"Jameel Noori Nastaleeq", "Norri Nastalique", "Noto Nastaliq Urdu", "Noto Naskh Arabic", "Segoe UI", Tahoma, sans-serif` | `"Jameel Noori Nastaleeq", "Norri Nastalique", "Noto Nastaliq Urdu", "Noto Naskh Arabic", "Segoe UI", Tahoma, sans-serif` | No | No | `—` | Urdu text & RTL inputs (`lh: 1.85`) | English numeric tables |
| `--type-display` | typography | Hero KPI / POS Grand Total | `1.714rem` (`24px`) | `1.714rem` (`24px`) | No | No | `—` | POS Grand Total, hero KPI | Body copy |
| `--type-h1` | typography | Page title size | `1.428rem` (`20px`) | `1.428rem` (`20px`) | No | No | `—` | Top-level page `<h1>` | Card titles |
| `--type-h2` | typography | Section / Modal title | `1.143rem` (`16px`) | `1.143rem` (`16px`) | No | No | `—` | Section headers, modal titles | Table cells |
| `--type-h3` | typography | Card / Sub-section title | `1rem` (`14px`) | `1rem` (`14px`) | No | No | `—` | Card titles, empty-state headings | Captions |
| `--type-h4` | typography | Form group / Drawer title | `0.928rem` (`13px`) | `0.928rem` (`13px`) | No | No | `—` | Form group headers, drawer titles | Page titles |
| `--type-body-lg` | typography | Lead / Modal confirm body | `1rem` (`14px`) | `1rem` (`14px`) | No | No | `—` | Dialog confirmation text | Table cells |
| `--type-body` | typography | Default body copy | `0.928rem` (`13px`) | `0.928rem` (`13px`) | No | No | `—` | Standard prose & descriptions | Overlines |
| `--type-body-sm` | typography | Secondary body / Toasts | `0.857rem` (`12px`) | `0.857rem` (`12px`) | No | No | `—` | Subtitles, toasts, menu items | Page titles |
| `--type-label` | typography | Labels, buttons, tabs, nav | `0.857rem` (`12px`) | `0.857rem` (`12px`) | No | No | `—` | Form labels, buttons, tabs, nav | Long prose |
| `--type-input` | typography | Input text size | `0.928rem` (`13px`) | `0.928rem` (`13px`) | No | No | `—` | Inputs, selects, date pickers | Table headers |
| `--type-numeric` | typography | Financial figures | `0.928rem` (`13px`) | `0.928rem` (`13px`) | No | No | `—` | Monetary amounts (`tabular-nums`) | Prose |
| `--type-table-td` | typography | Table cell text | `0.857rem` (`12px`) | `0.857rem` (`12px`) | No | No | `—` | Business data table cells | Modal titles |
| `--type-table-th` | typography | Table header text | `0.785rem` (`11px`) | `0.785rem` (`11px`) | No | No | `—` | Sticky `<thead>` headers | Essential body text |
| `--type-caption` | typography | Supporting metadata | `0.785rem` (`11px`) | `0.785rem` (`11px`) | No | No | `—` | Timestamps, `<kbd>`, tooltips, axis | Primary data cells |
| `--type-overline` | typography | Uppercase nav section label | `0.714rem` (`10px`) | `0.714rem` (`10px`) | No | No | `—` | Sidebar section headers only | Body, inputs, tables |
| `--space-0` | spacing | Zero reset | `0px` | `0px` | No | No | `—` | Margin/padding reset | Gaps |
| `--space-1` | spacing | Tight gap | `4px` | `4px` | No | No | `—` | Action button gaps, badge-to-text | Card padding |
| `--space-2` | spacing | Small gap | `8px` | `8px` | No | No | `—` | Button footer gap, `lg` icon gap | Page section gaps |
| `--space-3` | spacing | Medium-tight gap | `12px` | `12px` | No | No | `—` | Shell padding, form row gap | Empty states |
| `--space-4` | spacing | Standard container padding | `16px` | `16px` | No | No | `—` | Card padding, modal body, form cols | Dense action gaps |
| `--space-5` | spacing | Elevated header padding | `20px` | `20px` | No | No | `—` | Modal horizontal padding | Table cells |
| `--space-6` | spacing | Section separation | `24px` | `24px` | No | No | `—` | Major page section gaps | Button padding |
| `--space-8` | spacing | Generous vertical space | `32px` | `32px` | No | No | `—` | Empty state vertical padding | Dense toolbars |
| `--control-h-xs` | component | `xs` button height | `26px` | `26px` | No | No | `—` | Table row action triggers only | Forms, POS |
| `--control-h-sm` | component | `sm` control height | `30px` | `30px` | No | No | `—` | Toolbar buttons, filter inputs, tabs | POS checkout |
| `--control-h-md` | component | `md` control height | `34px` | `34px` | No | No | `—` | Default buttons & form inputs | Table action icons |
| `--control-h-lg` | component | `lg` control height | `40px` | `40px` | No | No | `—` | POS barcode input, auth CTA | Dense table rows |
| `--control-h-pos` | component | `pos` button height | `44px` | `44px` | No | No | `—` | POS Complete Sale & tender buttons | Standard forms |
| `--border-w-thin` | component | Standard border width | `1px` | `1px` | No | No | `—` | Cards, inputs, dividers | Focus rings |
| `--border-w-focus` | component | Focus ring width | `2px` | `2px` | No | No | `—` | `:focus-visible` outlines | Card dividers |
| `--border-w-accent` | component | Accent bar width | `3px` | `3px` | No | No | `—` | Active nav indicator, toast bar | Inputs |
| `--icon-xs` | icon | `xs` button icon | `14px` | `14px` | No | No | `—` | `xs` action buttons, badges | Page headers |
| `--icon-sm` | icon | `sm` button icon | `14px` | `14px` | No | No | `—` | `sm` toolbar buttons | Empty states |
| `--icon-md` | icon | Default UI icon | `16px` | `16px` | No | No | `—` | `md` buttons, nav items, inputs | Empty states |
| `--icon-lg` | icon | Prominent UI icon | `18px` | `18px` | No | No | `—` | `lg`/`pos` buttons, KPI tiles | Table `xs` actions |
| `--icon-xl` | icon | Header icon | `24px` | `24px` | No | No | `—` | Page/modal headers | Table rows |
| `--icon-empty` | icon | Empty state icon | `40px` | `40px` | No | No | `—` | Empty tables & panels | Inline controls |
| `--radius-xs` | radius | Micro corner radius | `4px` | `4px` | No | No | `—` | `xs` buttons, SKU chips, checkboxes | Modals, cards |
| `--radius-sm` | radius | Control corner radius | `6px` | `6px` | No | No | `—` | `sm`/`md` buttons, inputs, tabs, nav | Status pills |
| `--radius-md` | radius | Container corner radius | `10px` | `10px` | No | No | `—` | Cards, dropdowns, toasts, `lg`/`pos` btns | Dialogs |
| `--radius-lg` | radius | Overlay corner radius | `14px` | `14px` | No | No | `—` | Dialogs, modals, drawers | Table cells |
| `--radius-pill` | radius | Full pill radius | `9999px` | `9999px` | No | No | `—` | Status badges, counters, switches | Cards, inputs |
| `--shadow-none` | shadow | Flat elevation | `none` | `none` | No | No | `—` | Standard cards, table wrappers | Modals |
| `--shadow-subtle` | shadow | Light surface lift | `0 1px 2px rgba(15, 23, 42, 0.05)` | `0 1px 2px rgba(0, 0, 0, 0.35)` | No | No | `—` | Active tabs, hover cards, topbar | Modals |
| `--shadow-elevated` | shadow | Floating menu lift | `0 6px 18px -4px rgba(15, 23, 42, 0.10), 0 0 0 1px rgba(15, 23, 42, 0.04)` | `0 8px 20px -4px rgba(0, 0, 0, 0.55)` | No | No | `—` | Dropdowns, date pickers, toasts | Standard cards |
| `--shadow-dialog` | shadow | Modal elevation | `0 20px 44px -12px rgba(15, 23, 42, 0.22)` | `0 24px 52px -12px rgba(0, 0, 0, 0.72)` | No | No | `—` | Dialogs & confirmation modals | Inline panels |
| `--chart-sales` | chart | Sales / Revenue series | `#0F766E` | `#14B8A6` | No | No | `—` | Recharts sales series | UI body text |
| `--chart-purchases` | chart | Purchases / COGS series | `#0369A1` | `#38BDF8` | No | No | `—` | Recharts purchases series | Error states |
| `--chart-profit` | chart | Net Profit series | `#15803D` | `#4ADE80` | No | No | `—` | Recharts profit series | Expense series |
| `--chart-expenses` | chart | Expenses / Returns series | `#B91C1C` | `#F87171` | No | No | `—` | Recharts expense series | Profit series |
| `--chart-inventory` | chart | Stock Valuation series | `#4F46E5` | `#818CF8` | No | No | `—` | Recharts inventory series | Primary CTA |
| `--chart-cash` | chart | Cash / Liquid series | `#0D9488` | `#2DD4BF` | No | No | `—` | Recharts cash bars/lines (graphics only) | Small text in Light Mode |
| `--chart-credit` | chart | Credit / Receivables series | `#B45309` | `#FBBF24` | No | No | `—` | Recharts credit series | Success states |
| `--chart-compare` | chart | Prior Period comparison | `#5B6A7E` | `#94A3B8` | No | No | `—` | Recharts comparison series | Primary series |
| `--sidebar-w-expanded` | layout | Pinned sidebar width | `244px` | `244px` | No | No | `—` | `ClassicSidebar` expanded | Mobile drawer |
| `--sidebar-w-collapsed` | layout | Collapsed rail width | `60px` | `60px` | No | No | `—` | `ClassicSidebar` collapsed | Expanded labels |
| `--topbar-h` | layout | Topbar min-height | `46px` | `46px` | No | No | `—` | `Topbar` | POS header bar |
| `--motion-fast` | motion | Micro-interaction timing | `140ms ease-out` | `140ms ease-out` | No | No | `—` | Hover, focus, tab switches | Modals |
| `--motion-normal` | motion | Overlay transition timing | `220ms cubic-bezier(0.22, 1, 0.36, 1)` | `220ms cubic-bezier(0.22, 1, 0.36, 1)` | No | No | `—` | Modals, drawers | Button hover |

---

## 37. Component Reuse Rules

During Theme 1 implementation, modules **must** migrate to single shared primitives:
1. **Buttons:** Consolidate `GlassBtn`, `.theme-btn-*`, `.products-action*`, and `getThemeButtonClasses()` into one `<Button variant="..." intent="..." size="..." />`.
2. **Cards:** Consolidate `GlassCard`, `.products-panel`, `.dashboard-panel`, and `.settings-panel` into one `<Card variant="..." />`.
3. **Date Pickers:** Replace all raw `<input type="date">` instances with `<ModernDatePicker />`.
4. **Contrast Helper:** Remove all local `getContrastText()` copies and import the WCAG contrast helper from `resources/js/utils/buttonStyles.js`.
5. **Selects:** Use one shared `getSelectStyles()` helper bound to CSS variables.

---

## 38. Prohibited Design Practices

1. **No unapproved hardcoded HEX colors** or raw Tailwind palette classes (`bg-blue-600`, `text-slate-500`) in `.jsx` files (see Section 39 for approved exceptions).
2. **No arbitrary font sizes** outside `--type-*` tokens, and no text `< 10px`.
3. **No arbitrary spacing** outside `--space-*` and the 5 documented optical exceptions (Section 9.3).
4. **No custom button styling** outside the 4 categories and 5 sizes.
5. **No mixing icon libraries** (strictly `@heroicons/react`) and **no emojis** as UI icons.
6. **No inconsistent border radii** outside `--radius-xs/sm/md/lg/pill`.
7. **No `backdrop-filter: blur()`** on data tables, forms, or KPI cards.
8. **No raw `<input type="date">`** in React pages.
9. **No altering business logic, API calls, or verified keyboard shortcuts** during visual redesign.

---

## 39. Exceptions Policy & Approved Exceptions

### 39.1 Exception Request Process
If a specialized workflow genuinely requires a value outside Theme 1 tokens:
1. Document the exception in a comment at the top of the component (`// DESIGN-EXCEPTION: <reason>`).
2. Record it in the *Approved Exceptions* table below with scope, justification, and owner.
3. Never copy an exception into another module without separate approval.

### 39.2 Approved Exceptions

| Scope | Exception | Justification |
| :--- | :--- | :--- |
| **Print & Thermal Receipt Templates** (`@media print`, `PrintPreviews.jsx`, thermal/A4 invoice PDFs) | Hardcoded `#FFFFFF` paper background and `#000000` ink | Physical thermal/laser printers require pure high-contrast monochrome regardless of UI Dark Mode. |
| **Barcode & QR Code Canvases** (`qrcode`, barcode label generators) | Hardcoded `#000000` bars/modules on `#FFFFFF` quiet zone | Optical barcode/QR scanners require maximum monochrome contrast. |
| **Recharts SVG Attributes** (where an SVG prop rejects `var(--...)`) | Reading resolved CSS custom properties via `getComputedStyle()` | Ensures chart exports/SVG attributes resolve cleanly while still sourcing colors from `--chart-*` tokens. |
| **Third-Party Library Internals** (`filepond`, `react-datepicker` base stylesheet) | Library-owned internal DOM classes | Wrapped and overridden via canonical Theme 1 tokens in `resources/css/app.css`. |

---

## 40. Design System Compliance & Verification Process

### 40.1 Mandatory 12-Step Agent Workflow
For every future UI redesign task, the implementing developer or AI agent **must**:
1. **Read `docs/design.md` completely** before editing any UI file.
2. **Audit existing components** in `resources/js/components/` before creating a new one.
3. **Reuse approved shared primitives** (`<Button>`, `<Card>`, `<ModernDatePicker>`).
4. **Use canonical tokens only** from Section 36.
5. **Preserve all business logic and verified keyboard workflows** (Sections 28 & 34).
6. **Test both Light Mode and Dark Mode**.
7. **Test every interactive state** (default, hover, `:focus-visible`, `:active`, disabled, loading, error).
8. **Verify responsive layouts** across the Section 33 acceptance matrix (`1920×1080`, `1366×768`, `1280×720`, `1024×768`, and `800×600` effective CSS viewports, including Windows WebView2 `100%`–`175%` DPI).
9. **Run project builds and relevant tests** (`npm run build` and any applicable verification checks).
10. **Audit** for hardcoded colors, arbitrary typography, arbitrary spacing, duplicate components, and unauthorized styles.
11. **Report exceptions** explicitly against Section 39 (Approved Exceptions only).
12. **Provide concrete evidence of compliance** (command outputs, audited file list, screenshots/browser/WebView2 checks).

### 40.2 Automated & Code-Review Verification Checks
- **Hardcoded HEX Audit:** `grep -rnE "#[0-9a-fA-F]{3,8}" resources/js/pages/ resources/js/components/` (must return zero matches outside Section 39 Approved Exceptions).
- **Raw Date Input Audit:** `grep -rn 'type="date"' resources/js/` (must return zero matches after migration).
- **Arbitrary Font-Size Audit:** `grep -rnE "text-\[[0-9]+px\]|fontSize:" resources/js/` (must return zero matches outside Section 39).
- **Icon Library Audit:** Verify imports come solely from `@heroicons/react`.
- **Build & Visual Check:** Run `npm run build` and inspect in browser + WebView2 with zero console errors and zero horizontal overflow.

### 40.3 Compliance Gate Checklist
- [ ] Zero unapproved hardcoded HEX colors or raw Tailwind palette overrides in modified `.jsx` files.
- [ ] Only `--type-*` tokens used; `tabular-nums` applied to all financial/quantity numbers.
- [ ] Only `<Button>` (`primary`, `secondary`, `tertiary`, `action`) and sizes (`xs`, `sm`, `md`, `lg`, `pos`) used; max 1 Primary CTA per workflow context.
- [ ] Only `<ModernDatePicker>` used for dates; all popovers portal cleanly above cards.
- [ ] Only `<Card>` and `--radius-xs/sm/md/lg/pill` used.
- [ ] Strictly `@heroicons/react` icons; tooltips on all icon-only buttons; zero emojis as UI icons.
- [ ] Contrast `>= 4.5:1` (text) and `>= 3.0:1` (borders/icons) verified in Light & Dark Mode.
- [ ] Keyboard shortcuts (`F2`, `F3`, `F4`/`Alt+S`, `F8`, `Alt+C`, `Alt+K`, `Alt+P`, `Alt+D`, `Alt+A`, `Alt+G`, `Ctrl+R`/`Cmd+R`, `Escape`) verified intact.
- [ ] Acceptance-tested in Chrome and Windows WebView2 across `100%`–`175%` DPI down to `800×600` effective CSS viewport with zero horizontal clipping.

---

## 41. Future Evolution and Versioning

- **Patch (`1.1.x`):** Token clarifications, typo fixes, contrast corrections, or newly approved exception entries.
- **Minor (`1.x.0`):** New shared component specs or new customizable settings tokens (backward-compatible with Section 36).
- **Major (`2.0.0`):** Creation of a future **Theme 2** preset or breaking token renames; Theme 1 (`apothecary-slate`) remains selectable as a named preset.
