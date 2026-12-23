// Saturated-fill contrast contract (2026-12-17, Malik readable-text iron
// rule). Regression: blue/saturated buttons, chips, badges and icon wells
// rendered black text/icons — unlayered page/theme `color` rules beat
// Tailwind's layered `text-white`, stale black --color-on-primary /
// --color-button-text survived theme switches, and local YIQ helpers put
// white ink on saturated fills below WCAG AA. Every saturated fill token
// now carries its paired AA ink in app.css; this test re-derives the pairs.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const read = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");
const css = read("resources/css/app.css");
const contract = css.slice(css.indexOf("Shared saturated-fill contrast contract"));
assert.ok(contract.length > 1000, "contract present at end of app.css");
// A "bg-*/" sequence inside the header comment once closed it early and
// the minifier silently dropped the whole contract block.
assert.ok(!contract.includes("bg-*/"), "contract comment cannot self-close");

// Tailwind v4 palette (sRGB) for the saturated shades, from theme.css oklch.
const PALETTE = {"slate-400": "#90A1B9", "slate-500": "#62748E", "slate-600": "#45556C", "slate-700": "#314158", "slate-800": "#1D293D", "slate-900": "#0F172B", "slate-950": "#020618", "gray-400": "#99A1AF", "gray-500": "#6A7282", "gray-600": "#4A5565", "gray-700": "#364153", "gray-800": "#1E2939", "gray-900": "#101828", "gray-950": "#030712", "zinc-400": "#9F9FA9", "zinc-500": "#71717B", "zinc-600": "#52525C", "zinc-700": "#3F3F46", "zinc-800": "#27272A", "zinc-900": "#18181B", "zinc-950": "#09090B", "stone-400": "#A6A09B", "stone-500": "#79716B", "stone-600": "#57534D", "stone-700": "#44403B", "stone-800": "#292524", "stone-900": "#1C1917", "stone-950": "#0C0A09", "red-400": "#FF6467", "red-500": "#FB2C36", "red-600": "#E7000B", "red-700": "#C10007", "red-800": "#9F0712", "red-900": "#82181A", "red-950": "#460809", "orange-400": "#FF8904", "orange-500": "#FF6900", "orange-600": "#F54900", "orange-700": "#CA3500", "orange-800": "#9F2D00", "orange-900": "#7E2A0C", "orange-950": "#441306", "amber-400": "#FFB900", "amber-500": "#FE9A00", "amber-600": "#E17100", "amber-700": "#BB4D00", "amber-800": "#973C00", "amber-900": "#7B3306", "amber-950": "#461901", "yellow-400": "#FDC700", "yellow-500": "#F0B100", "yellow-600": "#D08700", "yellow-700": "#A65F00", "yellow-800": "#894B00", "yellow-900": "#733E0A", "yellow-950": "#432004", "lime-400": "#9AE600", "lime-500": "#7CCF00", "lime-600": "#5EA500", "lime-700": "#497D00", "lime-800": "#3C6300", "lime-900": "#35530E", "lime-950": "#192E03", "green-400": "#05DF72", "green-500": "#00C950", "green-600": "#00A63E", "green-700": "#008236", "green-800": "#016630", "green-900": "#0D542B", "green-950": "#032E15", "emerald-400": "#00D492", "emerald-500": "#00BC7D", "emerald-600": "#009966", "emerald-700": "#007A55", "emerald-800": "#006045", "emerald-900": "#004F3B", "emerald-950": "#002C22", "teal-400": "#00D5BE", "teal-500": "#00BBA7", "teal-600": "#009689", "teal-700": "#00786F", "teal-800": "#005F5A", "teal-900": "#0B4F4A", "teal-950": "#022F2E", "cyan-400": "#00D3F2", "cyan-500": "#00B8DB", "cyan-600": "#0092B8", "cyan-700": "#007595", "cyan-800": "#005F78", "cyan-900": "#104E64", "cyan-950": "#053345", "sky-400": "#00BCFF", "sky-500": "#00A6F4", "sky-600": "#0084D1", "sky-700": "#0069A8", "sky-800": "#00598A", "sky-900": "#024A70", "sky-950": "#052F4A", "blue-400": "#51A2FF", "blue-500": "#2B7FFF", "blue-600": "#155DFC", "blue-700": "#1447E6", "blue-800": "#193CB8", "blue-900": "#1C398E", "blue-950": "#162456", "indigo-400": "#7C86FF", "indigo-500": "#615FFF", "indigo-600": "#4F39F6", "indigo-700": "#432DD7", "indigo-800": "#372AAC", "indigo-900": "#312C85", "indigo-950": "#1E1A4D", "violet-400": "#A684FF", "violet-500": "#8E51FF", "violet-600": "#7F22FE", "violet-700": "#7008E7", "violet-800": "#5D0EC0", "violet-900": "#4D179A", "violet-950": "#2F0D68", "purple-400": "#C27AFF", "purple-500": "#AD46FF", "purple-600": "#9810FA", "purple-700": "#8200DB", "purple-800": "#6E11B0", "purple-900": "#59168B", "purple-950": "#3C0366", "fuchsia-400": "#ED6AFF", "fuchsia-500": "#E12AFB", "fuchsia-600": "#C800DE", "fuchsia-700": "#A800B7", "fuchsia-800": "#8A0194", "fuchsia-900": "#721378", "fuchsia-950": "#4B004F", "pink-400": "#FB64B6", "pink-500": "#F6339A", "pink-600": "#E60076", "pink-700": "#C6005C", "pink-800": "#A3004C", "pink-900": "#861043", "pink-950": "#510424", "rose-400": "#FF637E", "rose-500": "#FF2056", "rose-600": "#EC003F", "rose-700": "#C70036", "rose-800": "#A50036", "rose-900": "#8B0836", "rose-950": "#4D0218"};

function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const ratio = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

// Parse contract rules: token -> { ink, bgOverride }
function parseContract() {
  const map = new Map();
  for (const rule of contract.matchAll(/([^{}]+)\{([^{}]+)\}/g)) {
    const [, selector, body] = rule;
    const ink = body.match(/color:\s*(#[0-9A-Fa-f]{6})/)?.[1];
    if (!ink) continue;
    const bg = body.match(/background-color:\s*(#[0-9A-Fa-f]{6})/)?.[1] || null;
    for (const tok of selector.matchAll(/\[class~="([^"]+)"\]/g)) {
      if (/^(dark:|hover:|dark:hover:)?bg-[a-z]+-\d+$/.test(tok[1])) map.set(tok[1], { ink, bg });
    }
  }
  return map;
}

test("every saturated bg token in the contract pairs ink at WCAG AA", () => {
  const map = parseContract();
  assert.ok(map.size >= 500, `contract covers plain/hover/dark/dark-hover tokens (${map.size})`);
  for (const [token, { ink, bg }] of map) {
    const shade = token.replace(/^(dark:|hover:|dark:hover:)?bg-/, "");
    const fill = bg || PALETTE[shade];
    assert.ok(fill, `${token}: palette shade known`);
    assert.ok(ratio(ink, fill) >= 4.5, `${token}: ink ${ink} on ${fill} = ${ratio(ink, fill).toFixed(2)}:1`);
  }
});

test("forecast header icon + A4/Thermal toggle pairs travel together", () => {
  // Header icon well: gradient blue fill, white paired ink, icon inherits.
  assert.match(contract, /\[class~="from-blue-600"\]/);
  assert.match(css, /\.purchase-order-heading :is\(\[class\*="from-"\][^)]*\) svg \{ color: inherit; \}/);
  // Selected print format: primary fill + primary ink, both rules agree.
  const pressed = [...css.matchAll(/purchase-order-print-option\[aria-pressed=true\][^{]*\{([^}]+)\}/g)].map((m) => m[1]);
  assert.ok(pressed.length >= 2, "both print-option rules present");
  for (const body of pressed) {
    assert.match(body, /background: var\(--btn-primary-bg\)/);
    assert.match(body, /color: var\(--btn-primary-ink\)/);
  }
  // Heading button rule must not repaint theme/print buttons.
  assert.match(css, /\.purchase-order-heading button:not\(\[class\*="theme-btn"\]\):not\(\.purchase-order-print-option\)/);
});

test("theme switch cannot leave stale black on-ink behind", () => {
  const ctx = read("resources/js/context/ThemeContext.jsx");
  for (const v of ["--color-button-text", "--color-on-primary", "--color-on-secondary",
    "--color-on-tertiary", "--color-on-success", "--color-on-warning", "--color-on-error"]) {
    assert.ok(ctx.includes(`setProperty('${v}',`), `${v} always (re)set in applyThemeCssVariables`);
  }
  assert.match(ctx, /setProperty\('--color-on-primary', brand\.ink\)/);
});

test("no local YIQ contrast helper remains; WCAG helper is used", () => {
  const root = new URL("../../resources/js/", import.meta.url).pathname;
  const files = [];
  (function walk(dir) {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith(".jsx")) files.push(p);
    }
  })(root);
  let helpers = 0;
  for (const f of files) {
    const src = readFileSync(f, "utf8");
    assert.ok(!src.includes("luminance > 0.5"), `${f}: YIQ helper gone`);
    if (src.includes("WCAG 2.1 relative-luminance ink choice")) helpers += 1;
  }
  assert.ok(helpers >= 30, `WCAG helpers in place (${helpers})`);
});

test("semantic filled buttons use paired on-* ink, not hard-coded white", () => {
  assert.match(css, /--btn-accent-ink: var\(--color-on-secondary/);
  assert.match(css, /--btn-accent-ink: var\(--color-on-error/);
  assert.match(css, /--btn-accent-ink: var\(--color-on-success/);
  assert.ok(!/linear-gradient\(135deg, var\(--color-danger[^}]*color: #fff;/.test(css), "danger gradient ink paired");
  assert.ok(!/linear-gradient\(135deg, var\(--color-success[^}]*color: #fff;/.test(css), "success gradient ink paired");
  // Datepicker selected day + sale type + settings badge: token pair.
  assert.match(css, /react-datepicker__day--selected,[^{]*\{\s*background: var\(--btn-primary-bg\);\s*color: var\(--btn-primary-ink\);/s);
});

test("representative saturated pairs clear AA (photo cases)", () => {
  const pairs = [
    ["#FFFFFF", "#155DFC", "white on blue-600"],
    ["#FFFFFF", "#007A55", "white on deepened emerald-600"],
    ["#111827", "#FE9A00", "dark ink on amber-500"],
    ["#FFFFFF", "#007A63", "white on deepened WhatsApp green"],
    ["#06382B", "#25D366", "dark ink on WhatsApp bright green"],
  ];
  for (const [ink, bg, label] of pairs) assert.ok(ratio(ink, bg) >= 4.5, `${label}: ${ratio(ink, bg).toFixed(2)}:1`);
});

test("windows tint panels never repaint filled descendants (Malik photo 2026-12-23)", () => {
  // Move to Sale Invoice: bg-emerald-800 text-white inside a panel carrying
  // dark:bg-emerald-500/10 rendered dark-green on dark green in Windows light
  // because the alpha-tint descendant rule forced success ink !important.
  const win = read("resources/css/themes/windows.css");
  const tintRules = [...win.matchAll(/:is\(\[class\*="bg-(?:emerald|red|amber|blue)-[^\]]+\][^)]*\) \*([^{]*)\{/g)];
  assert.ok(tintRules.length >= 4, `tint descendant rules present (${tintRules.length})`);
  for (const [, excl] of tintRules) {
    assert.match(excl, /:not\(button, a, \[role="button"\]/, "interactive descendants excluded");
    assert.match(excl, /button \*/, "nested labels/icons excluded");
    assert.match(excl, /\[class\*="bg-"\]/, "filled badges excluded");
  }
  // Filled-ink restore: token-start matching, paired ink, !important.
  assert.match(win, /Filled-ink restore/);
  assert.match(win, /\[class\*=" bg-emerald-800"\]/);
  assert.match(win, /\[class\^="bg-emerald-800"\]/);
  assert.ok(!win.includes('[class*="bg-emerald-800"] { color: #FFFFFF'),
    "restore must not match dark:/hover: fill tokens in light mode");
  // Arbitrary hex fills pair AA ink; disabled stays readable.
  assert.match(css, /bg-\[#FF3B30\][^}]*background-color: #D70015; color: #FFFFFF/);
  assert.match(css, /bg-\[#FF9500\][^}]*color: #111827/);
  assert.match(css, /button:disabled \{[^}]*opacity: 0\.8;/s);
  assert.ok(ratio("#FFFFFF", "#D70015") >= 4.5, "white on deepened iOS red");
  assert.ok(ratio("#111827", "#FF9500") >= 4.5, "dark ink on iOS orange");
  assert.ok(ratio("#FFFFFF", "#6E6E73") >= 4.5, "white on deepened iOS grey");
});
