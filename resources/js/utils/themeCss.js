// Perf Batch 5: theme stylesheets (neumorphism ~29 kB, glass ~71 kB,
// windows ~113 kB source) used to be @import-ed into app.css, so every
// startup parsed all themes (~977 kB CSS) whichever one was active.
// Every rule in those files is gated on html[data-theme="..."] (except
// @keyframes), so each sheet is now a lazy CSS chunk loaded only when
// its theme becomes active. The default Apothecary Slate theme needs
// no extra sheet. Once loaded a sheet stays loaded (its rules stay
// inert under other data-theme values), so switching back is instant.
const loaders = {
  neumorphism: () => import("../../css/themes/neumorphism.css"),
  windows: () => import("../../css/themes/windows.css"),
  glass: () => import("../../css/themes/glass.css"),
};

const started = new Set();

export function loadThemeCss(themeKey) {
  const load = loaders[themeKey];
  if (!load || started.has(themeKey)) return;
  started.add(themeKey);
  load().catch(() => {
    // Stale-build chunk failure: allow a retry on the next apply.
    started.delete(themeKey);
  });
}
