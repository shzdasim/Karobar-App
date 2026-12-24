// Graphite Signal single-theme contract (Malik 2026-12-24).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, readdirSync } from "node:fs";
const read = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");
const exists = (rel) => existsSync(new URL(`../../${rel}`, import.meta.url));

test("only Graphite Signal theme exists", () => {
  for (const f of ["resources/css/themes/glass.css","resources/css/themes/neumorphism.css","resources/css/themes/windows.css",
    "resources/js/components/GlassBottomDock.jsx","resources/js/utils/glassWorkspaces.js",
    "resources/js/utils/glassDockCustomization.js","resources/js/utils/themeCss.js"]) {
    assert.ok(!exists(f), `${f} removed`);
  }
  const ctx = read("resources/js/context/ThemeContext.jsx");
  assert.match(ctx, /graphite-signal/);
  assert.doesNotMatch(ctx, /GLASS_WORKSPACES|NEUMORPHISM_LIGHT|WINDOWS_LIGHT|APOTHECARY/);
  const css = read("resources/css/app.css");
  assert.match(css, /--color-brand-primary: #0E7490/);
  assert.doesNotMatch(css, /data-theme="(glass|windows|neumorphism)"/);
});

test("Appearance is Light / Dark / System only", () => {
  const s = read("resources/js/components/settings/ThemeSetting.jsx");
  for (const label of ["Light", "Dark", "System"]) assert.ok(s.includes(label), label);
  assert.doesNotMatch(s, /gem|workspace|button style|sidebar template/i);
});

test("single icon pack: Tabler only, no Heroicons", () => {
  const pkg = JSON.parse(read("package.json"));
  assert.ok(pkg.dependencies["@tabler/icons-react"], "tabler installed");
  assert.ok(!pkg.dependencies["@heroicons/react"], "heroicons removed");
  const walk = (dir) => readdirSync(new URL(`../../${dir}`, import.meta.url), { withFileTypes: true })
    .flatMap((e) => e.isDirectory() ? walk(`${dir}/${e.name}`) : [`${dir}/${e.name}`]);
  for (const f of walk("resources/js").filter((f) => f.endsWith(".jsx"))) {
    assert.doesNotMatch(read(f), /@heroicons/, `${f} no heroicons`);
  }
});

test("product search function markers preserved (design-only change)", () => {
  const modal = read("resources/js/components/ProductSearchModal.jsx");
  assert.match(modal, /@tabler\/icons-react/);
  assert.doesNotMatch(modal, /anchored/i);
});
