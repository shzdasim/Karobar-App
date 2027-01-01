// Karobar-App Phase 1 Node.js backend (Express + MySQL).
// Serves the same /api/* contract as the Laravel backend for the core modules,
// and serves the built React frontend (public/build) for SPA routes.
require('dotenv').config();
const path = require('path');
const fs = require('fs');
const express = require('express');
const cors = require('cors');
const { multipart } = require('./multipart');

const app = express();
const PORT = parseInt(process.env.PORT, 10) || 3001;

// Phase 0.4 CORS: same-origin only, plus loopback origins for local dev
// (Vite). Requests with no Origin (native Booker/field-force clients,
// the WhatsApp sidecar, curl) are not browser CORS and pass untouched —
// they authenticate with their own tokens/keys. A cross-origin browser
// page gets no Access-Control-Allow-Origin, so it cannot read responses.
app.use(cors({
  origin(origin, callback) {
    if (!origin) return callback(null, true);
    let host = '';
    try { host = new URL(origin).hostname; } catch (_) { return callback(null, false); }
    if (host === '127.0.0.1' || host === 'localhost' || host === '::1') return callback(null, true);
    // Same-origin: the Origin host matches the Host this request hit.
    // (Checked per-request below via a wrapper; cors origin fn has no req,
    // so same-origin LAN access is handled by reflecting only loopback
    // here and relying on the fact that same-origin requests need no
    // CORS headers at all — browsers only enforce CORS cross-origin.)
    return callback(null, false);
  },
}));
// Perf Batch 1: gzip JSON/text/JS/CSS responses (built-in zlib).
app.use(require('./compression').compression);
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
// Forms that carry a file (brand logo, product image, imports) submit as
// multipart/form-data, which the json/urlencoded parsers skip. Without this
// the body stayed empty and creates hung forever (see src/multipart.js).
app.use(multipart);

// R15-BUG-01: Laravel-style method spoofing. Several React edit forms still
// submit as POST with `_method=PUT` (query string or FormData field), a
// convention Laravel honoured natively. Express does not, so those requests
// 404'd ("API route not found") and no product/brand/expense/sale-invoice/
// purchase-invoice/purchase-return edit could be saved from the UI. Rewrite
// the method before routing — after the body parsers and the multipart
// parser, so both `?_method=PUT` and a FormData `_method` field are visible.
// Only POST + PUT/PATCH/DELETE are honoured; the spoof field is stripped
// from the body so it never leaks into a handler.
app.use((req, res, next) => {
  if (req.method === 'POST') {
    const spoof = String(req.query._method || (req.body && req.body._method) || '').toUpperCase();
    if (spoof === 'PUT' || spoof === 'PATCH' || spoof === 'DELETE') {
      req.method = spoof;
      if (req.body && typeof req.body === 'object') delete req.body._method;
    }
  }
  next();
});

// API responses must never be heuristically cached: Express emits a weak
// ETag and no Cache-Control, so Chrome reuses stale GETs (proven 2026-12-11
// in the drag-and-drop tests: the confirm modal's agent-status check and
// the inbox's conversations poll both read stale cached responses — the
// modal refused sends with a dead agent's status minutes after the agent
// recovered). no-store on /api; the profile-photo route sets its own
// private max-age below and is unaffected (it sets the header itself).
app.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

// Phase 0.5 financial idempotency: every money-moving mutation accepts an
// idempotency key (header or body); same key + same payload replays the
// original result, same key + different payload 409s, and the record
// commits atomically with the mutation. Covered mutations are also
// serialized through one queue (SQLite single-writer; prevents handlers
// interleaving inside each other's transactions). Mounted after the
// method-spoof rewrite so PUT/DELETE-via-POST match their real operation,
// and before every router. Sale/payment create, PO receive and booker
// orders keep their existing entity-column mechanisms (mutex-only here).
// See server/src/services/idempotency.js for the audit + coverage list.
app.use(require('./services/idempotency').financialIdempotency);
// Gap #4 audit trail: document_histories writer (hash-chained) for key documents.
app.use(require('./services/documentHistory').auditTrail);
// Distribution Module 4 period lock: server-side guard on every dated
// posting path (Off by default; Warn confirm+audit; Enforce blocks).
app.use(require('./services/periodLock').periodLockGuard);

// ---- API routes (Phase 2: invoices, payments, stock, ledgers, drafts) ----
// Mounted BEFORE the /api-wide settings/users/support routers: those
// routers apply authMiddleware to every /api request that reaches them,
// which would 401 the public print pages (sale-invoice / ledgers) that
// Laravel serves outside the auth group. The Phase 2 routers carry their
// own authMiddleware for their protected routes, so order is safe.
// pharmacyClinical BEFORE saleInvoices: its public dosage-labels print page
// must be reachable without a bearer <redacted> saleInvoices' global
// authMiddleware (line 81) would 401 it if it fell through to that router.
app.use('/api/sale-invoices', require('./routes/pharmacyClinical'));
app.use('/api/sale-invoices', require('./routes/saleInvoiceMakeRegular'));
app.use('/api/sale-invoices', require('./routes/saleInvoiceHomeUse'));
app.use('/api/sale-invoices', require('./routes/saleInvoices'));
app.use('/api/purchase-invoices', require('./routes/purchaseInvoices'));
// Purchase-invoice OCR: own auth+permission, setting-gated (default OFF).
app.use('/api/purchase-ocr', require('./routes/purchaseOcr'));
// Distribution Module 1 Scan-with-Phone document capture: mounted
// early like purchase-OCR so its token-gated phone routes are not
// 401'd by the /api-wide auth routers below; its desktop session
// routes carry their own auth + permission.
app.use('/api', require('./routes/documentCapture'));
// Phone Upload hub: mounted early like capture so its device-token
// phone routes are not 401'd by the /api-wide auth routers; desktop
// routes carry their own login + permission checks.
app.use('/api/phone-upload', require('./routes/phoneUpload'));
// partyCredits BEFORE payments: payments.js has GET /:id which would swallow
// /party-credits and /party-due-details as a payment id and 404.
app.use('/api/payments', require('./routes/partyCredits'));
app.use('/api/payments', require('./routes/payments'));
app.use('/api/stock-adjustments', require('./routes/stockAdjustments'));
app.use('/api/invoice-drafts', require('./routes/invoiceDrafts'));
app.use('/api/customer-ledger', require('./routes/customerLedger'));
app.use('/api/supplier-ledger', require('./routes/supplierLedger'));

// ---- API routes (Phase 1) ----
// Routers that define resource-relative paths (/, /:id, /search) are mounted
// at their resource prefix; routers with full /api paths mount at /api.
// Order Booker (Stage 1) — mounted BEFORE every app.use('/api', ...)
// router below. Those routers apply the web authMiddleware to every /api
// request that reaches them, and the web middleware rejects booker device
// tokens (plan §8) — so a booker call would 401 there before ever reaching
// bookerAuth. Mounted here, /api/booker/* hits this router first; a device
// token calling any other /api/* path still falls through to the web
// routers and is rejected there.
app.use('/api/booker', require('./routes/booker'));
app.use('/api/field-force', require('./routes/fieldForce'));
// WhatsApp CRM Phase 1 — same reason as /api/booker: the sidecar events
// endpoint (/api/whatsapp/agent/events) carries its OWN authentication (the
// per-boot sidecar key) and must never reach the web authMiddleware, which
// would 401 it. The web routes in that router apply authMiddleware
// themselves, after the events route.
app.use('/api/whatsapp', require('./routes/whatsapp'));

// Pairing + server identity (multi-terminal Phase 1B) — same reason as
// booker/whatsapp: counter-facing join/claim are unauthenticated by
// design (code + approval + pairing secret, TLS/loopback only) and
// must never reach the web authMiddleware. Admin routes inside carry
// their own auth + permissions.
app.use('/api', require('./routes/pairing'));

app.use('/api', require('./routes/auth'));
// App Update (Phase C): mounted immediately after auth and BEFORE the
// Phase 3 routers — those apply global authMiddleware, which would 401 the
// public GET /api/system/version route.
app.use('/api', require('./routes/appUpdate'));

// ---- API routes (Phase 3: accounting, HR, reports, operations) ----
// Full-path routers mount at /api; resource-relative routers at their prefix.
// Mounted AFTER auth (so public /login, /forgot-password etc. are not
// 401'd by these routers' router.use(authMiddleware)) and BEFORE the
// Phase 1 prefix routers (so /customers/:id/whole-sale-prices and
// */import/* match here first).
app.use('/api/accounts', require('./routes/accounts'));
app.use('/api/purchase-orders', require('./routes/purchaseOrders'));
app.use('/api', require('./routes/accounting'));
app.use('/api', require('./routes/expenses'));
app.use('/api', require('./routes/hr'));
app.use('/api', require('./routes/returns'));
app.use('/api', require('./routes/reports'));
app.use('/api', require('./routes/cashDrawer'));
app.use('/api', require('./routes/cashDrawerReconcile'));
app.use('/api', require('./routes/fbr'));
app.use('/api', require('./routes/narcoticsReport'));
app.use('/api', require('./routes/prescriptionsReport'));
app.use('/api', require('./routes/stocktake'));
app.use('/api', require('./routes/stockDisposals'));
app.use('/api', require('./routes/barcodes'));
app.use('/api', require('./routes/backups'));
app.use('/api', require('./routes/imports'));
app.use('/api', require('./routes/misc'));

app.use('/api/dashboard', require('./routes/dashboard'));
app.use('/api/products', require('./routes/products'));
app.use('/api/brands', require('./routes/brands'));
app.use('/api/categories', require('./routes/categories'));
// Distribution Module 1: context + masters + customer documents.
// Mounted BEFORE customers so /customers/:id/documents wins over CRUD.
app.use('/api', require('./routes/distributionModule5'));
app.use('/api', require('./routes/distribution'));
// Distribution Module 2: claims / recovery / group reports / books /
// dead stock / widgets (own auth + permissions inside).
app.use('/api', require('./routes/distributionModule2'));
// Missing-features Module 1: Company Ledger + Purchase-to-Principal.
app.use('/api', require('./routes/distributionCompanyLedger'));
// Missing-features Module 2: Block & Zone Routes.
app.use('/api', require('./routes/distributionRoutes'));
// Missing-features Module 3: Med Rep / Doctor / SPO orders.
app.use('/api', require('./routes/distributionMedRep'));
// Distribution Module 3: gatepass/supply + schemes & rates.
app.use('/api', require('./routes/distributionModule3'));
// Distribution Module 4: period close/lock + principal Excel pack +
// Urdu print data (own auth + permissions inside).
app.use('/api', require('./routes/distributionModule4'));
// Missing-features Modules 4-7: Sales Matrix, Bonus & Hidden Discount
// true cost, Period Comparison, Retail vs Wholesale (read-only).
app.use('/api', require('./routes/distributionReports47'));
// Missing-features Modules 8-14: Urdu Reports, Company Excel
// Formats, Warranty Splitting, Cheque Register, Samples Register,
// Shift Sales, Invoice Book Serials.
app.use('/api', require('./routes/distributionModules814'));
app.use('/api/customers', require('./routes/customers'));
app.use('/api/suppliers', require('./routes/suppliers'));
app.use('/api/trade-schemes', require('./routes/tradeSchemes'));
app.use('/api/doctors', require('./routes/doctors'));
app.use('/api/operator-pins', require('./routes/operatorPins'));
// License (Phase C) BEFORE settings: its real endpoints replace the
// dev-mode stubs that used to live in settings.js.
app.use('/api', require('./routes/license'));
// Custom print templates CRUD (/api/print-templates), auth mirrors Settings.
app.use('/api', require('./routes/printTemplates'));
// Loyalty points (/api/loyalty/*): balance/ledger, liability report, adjust.
app.use('/api', require('./routes/loyalty'));
// Insurance / TPA gap #7 (/api/insurance/*): payers, policies, claims,
// insurer payments, receivable ledger, aging report.
app.use('/api', require('./routes/insurance'));
// Refill automation gap #10 (/api/refills/*): detection, queue,
// staff-triggered WhatsApp, reorder drafts, report. No auto-send.
app.use('/api', require('./routes/refill'));
// Advance income tax u/s 236H (/api/advance-tax/*): summary, ledger,
// FBR deposits, CPR, certificate, quarterly/annual exports.
app.use('/api', require('./routes/advanceTax'));
// Zakat snapshot (/api/zakat/*): capture/finalise/revision, paid
// tracking, statement print/PDF, year comparison. Default OFF.
app.use('/api', require('./routes/zakat'));
// AI image finder (/api/image-finder/*): pending candidates only,
// human approve applies; never auto-applies. Default OFF / no provider.
app.use('/api', require('./routes/imageFinder'));
// Home / Personal Use issue HU- (/api/home-issues/*): stock out at
// cost to drawings/welfare/salary/promotion/consumables, categories
// user-configurable, monthly report, home-customer migration.
app.use('/api/home-issues', require('./routes/homeIssues'));
// Clinical checks (gap #6): /api/clinical/interaction-rules CRUD.
app.use('/api', require('./routes/clinical'));
// City Pharmacy customer app (/api/customer-app/*): settings (Slice A);
// publisher/desk routes join this router in later Phase 1 slices.
app.use('/api', require('./routes/customerApp'));
app.use('/api', require('./routes/customerAppOrders'));
app.use('/api', require('./routes/settings'));
app.use('/api', require('./routes/users'));
app.use('/api', require('./routes/support'));
app.use('/api', require('./routes/userManual'));
app.use('/api', require('./routes/serverDashboard'));
// Terminal registry + seats + server mode (multi-terminal Phase 1A).
app.use('/api', require('./routes/terminals'));
// Live billing window (multi-terminal Phase 1E): recent/totals API.
app.use('/api', require('./routes/liveBilling'));
app.use('/api', require('./routes/sqliteImport'));

// Print template previews (Phase C; Phase 0.4: signed-URL/Bearer only).
// Mounted BEFORE the SPA fallback below, or app.get('*') would swallow /print/*.
app.use('/print', require('./routes/printPreviews'));

// API 404 for unmatched /api routes
app.use('/api', (req, res) => {
  res.status(404).json({ message: 'API route not found', path: req.path });
});

// ---- Frontend: serve the built React app ----
const publicDir = process.env.KAROBAR_PUBLIC_DIR || path.join(__dirname, '..', '..', 'public');
const buildDir = path.join(publicDir, 'build');
const manifestPath = path.join(buildDir, 'manifest.json');
const hasBuild = fs.existsSync(manifestPath);

// Build the SPA shell HTML from the Vite manifest (asset hashes stay correct
// across rebuilds). Mirrors resources/views/index.blade.php's @vite output.
// Perf Batch 1: cache the rendered shell keyed by manifest mtime+size
// (was: sync read + parse of the ~140 KB manifest on EVERY SPA
// navigation), and modulepreload the entry's static imports so vendor/
// react download in parallel instead of a serial waterfall.
let spaHtmlCache = { key: null, html: null };
function spaHtml() {
  let cacheKey = 'none';
  try {
    const st = fs.statSync(manifestPath);
    cacheKey = `${st.mtimeMs}:${st.size}`;
  } catch (_) { /* no build yet */ }
  if (spaHtmlCache.key === cacheKey && spaHtmlCache.html) return spaHtmlCache.html;
  let cssFile = null;
  let jsFile = null;
  let preloadFiles = [];
  let entryCss = [];
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const cssEntry = manifest['resources/css/app.css'];
    const jsEntry = manifest['resources/js/app.jsx'];
    if (cssEntry) cssFile = cssEntry.file;
    if (jsEntry) {
      jsFile = jsEntry.file;
      preloadFiles = (jsEntry.imports || [])
        .map((k) => manifest[k] && manifest[k].file)
        .filter(Boolean);
      entryCss = jsEntry.css || [];
    }
  } catch (e) {
    console.error('[spa] could not read manifest:', e.message);
  }
  const cssTag = cssFile ? `    <link rel="stylesheet" href="/build/${cssFile}">\n` : '';
  const entryCssTags = entryCss
    .filter((f) => f !== cssFile)
    .map((f) => `    <link rel="stylesheet" href="/build/${f}">\n`)
    .join('');
  const preloadTags = preloadFiles
    .map((f) => `    <link rel="modulepreload" href="/build/${f}">\n`)
    .join('');
  const jsTag = jsFile ? `    <script type="module" src="/build/${jsFile}"></script>\n` : '';
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
    <title>Karobar App</title>
    <link rel="icon" href="/favicon.ico">
    <script>
      try {
        var m = localStorage.getItem('theme_mode'); if (m === 'dark' || (m !== 'light' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)) {
          document.documentElement.classList.add('dark');
        }
      } catch (_) {}
    </script>
    <style>
      html, body { touch-action: manipulation; -webkit-tap-highlight-color: transparent; }
      body { margin: 0; background-color: #EEF1F3; color: #161D21; font-family: system-ui, -apple-system, sans-serif; }
      html.dark body { background-color: #0E1316; color: #E9EFF2; }
      #app { min-height: 100dvh; display: flex; align-items: center; justify-content: center; }
      .boot-loading { color: #64748b; font-size: 15px; }
    </style>
${cssTag}${entryCssTags}${preloadTags}</head>
<body>
    <div id="app"><div class="boot-loading">Loading Karobar App&hellip;</div></div>
${jsTag}</body>
</html>`;
  spaHtmlCache = { key: cacheKey, html };
  return html;
}

// Vite assets live under public/build/assets
app.use('/build', express.static(buildDir, { maxAge: '1y', immutable: true }));
// Phase 0.4: /storage is authenticated (Bearer or signed URL) — never a
// public static mount. Mounted before express.static(publicDir) so the
// dev-mode public/storage tree cannot leak through the static handler.
app.use('/storage', require('./routes/storageFiles'));
app.use(express.static(publicDir, { maxAge: '1d' }));

if (hasBuild) {
  // SPA fallback: serve the generated shell for any non-API route.
  app.get('*', (req, res) => {
    if (req.path.startsWith('/api')) return res.status(404).json({ message: 'API route not found' });
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.type('html').send(spaHtml());
  });
} else {
  app.get('/', (req, res) => res.send('Karobar-App Node.js backend (Phase 1). Frontend build not found at public/build.'));
}

// ---- Error handler ----
app.use((err, req, res, next) => {
  console.error('[error]', req.method, req.path, err);
  const status = err.status || 500;
  res.status(status).json({ message: err.message || 'Server error' });
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`Karobar-App Node.js backend listening on http://0.0.0.0:${PORT}`);
  console.log(`Frontend build: ${hasBuild ? 'found' : 'NOT FOUND'} at ${buildDir}`);
  // Order Booker: Firebase mailbox watcher (pairing claims). Env-gated and
  // non-fatal — the server boots without it when no service-account key is
  // configured (BOOKER_FIREBASE_KEY_PATH / Bookers-page setup).
  require('./services/bookerWatcher').startBookerWatcher().catch((e) => {
    console.error('[booker] watcher failed to start:', e.message);
  });
  // City Pharmacy customer app: Firebase relay order watcher. Starts
  // when the relay mode resolves to Firebase (CUSTOMER_APP_RELAY=
  // firebase, or unset with the shop Firebase project configured —
  // like the Booker watcher); file-relay shops boot exactly as
  // Phase 1. Non-fatal on failure.
  const customerAppWatcher = require('./services/customerAppWatcher');
  customerAppWatcher.ensureCustomerAppWatcher({}, 'boot').catch((e) => {
    console.error('[customer-app] relay watcher failed to start:', e.message);
  });
  // Self-heal: config saved after boot / a failed first start must
  // not strand pending orders until someone restarts Karobar.
  customerAppWatcher.startCustomerAppWatcherSupervisor();
  // Multi-terminal Phase 1B: TLS listener + mDNS discovery follow the
  // server-mode flag (on => both up, off => standalone, nothing extra
  // listening). Non-fatal on failure; status shows in Server Dashboard.
  require('./services/lanTransport').syncLanTransport(app).catch((e) => {
    console.error('[lan-transport] failed to start:', e.message);
  });
  // Perf Batch 5 (Lane 3): warm the FTS5 product-search index off
  // the request path (first eligible search would otherwise pay the
  // one-time build), and schedule periodic PRAGMA optimize. Both
  // are best-effort and degrade to today's behaviour on failure.
  const { pool } = require('./db');
  require('./services/productSearchFts').ensureProductFts(pool).catch(() => {});
  require('./services/dbMaintenance').startDbMaintenance(pool);
});

require('./services/fieldForceWs').attachFieldForceWs(server);
// Live billing (Phase 1E): WS stream + transactional-outbox publisher.
// Publisher start drains anything a previous process committed but
// never published (crash recovery), then wakes post-commit per sale.
require('./services/liveBillingWs').attachLiveBillingWs(server);
require('./services/liveBilling').startLiveBillingPublisher();

// WhatsApp CRM Phase 1: sidecar supervisor — the first pass runs now and
// auto-starts the sidecar when whatsapp_enabled is 1 in settings (the
// Start button persists that flag, so a set-up shop's WhatsApp is ready
// with nobody pressing anything; fresh installs have enabled=0, so
// nothing starts). The supervisor keeps it alive and recovers stale
// sidecars; see server/src/services/whatsappAgent.js for the full rule.
const whatsappAgent = require('./services/whatsappAgent');
whatsappAgent.startSupervisor();
// Product-inquiry automation worker: always running, fail-safe OFF —
// the engine re-checks whatsapp_automation_enabled fresh per job and
// again before sending, so with the default OFF it only drains jobs
// to skipped/automation_disabled and never sends.
require('./services/whatsappAutomationQueue')
  .startAutomationWorker(require('./db').pool);

// Backup scheduler (fix #1): fires the configured automated schedule,
// catches up a missed slot on boot, prunes retention. See backupService.
require('./services/backupService').startBackupScheduler(require('./db').pool);

// Graceful shutdown (there were no SIGTERM/SIGINT handlers before): stop the
// WhatsApp supervisor + sidecar, then close the HTTP server.
let shuttingDownServer = false;
function gracefulShutdown(signal) {
  if (shuttingDownServer) return;
  shuttingDownServer = true;
  console.log(`[server] ${signal} received — shutting down`);
  require('./services/liveBilling').stopLiveBillingPublisher();
  require('./services/whatsappAutomationQueue').stopAutomationWorker();
  require('./services/backupService').stopBackupScheduler();
  // Perf Batch 5: stop the report worker + maintenance timers, and
  // run PRAGMA optimize once on the way out (SQLite recommendation;
  // bounded by analysis_limit, best-effort).
  require('./services/reportWorker').shutdownReportWorker().catch(() => {});
  require('./services/dbMaintenance').stopDbMaintenance();
  require('./services/dbMaintenance').runOptimize(require('./db').pool, 'shutdown').catch(() => {});
  require('./services/discovery').stopDiscovery().catch(() => {});
  require('./services/serverIdentity').stopTlsListener().catch(() => {});
  whatsappAgent.shutdownAgent().catch(() => {}).finally(() => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

module.exports = { app, server };
