// Writer-coordination endpoint inventory (multi-terminal Phase 1D,
// ChatGPT gate before counter operations).
//
// Every mutating /api route must be classified exactly once:
//   - covered: in idempotency OPERATIONS — serialized through the
//     financial queue, idempotency-key dedup/tombstone, mandatory key
//     + authorized terminal identity in server mode (browser POS
//     mutations refused server-side);
//   - excluded: listed here with a category + reason — back-office
//     master data, auth/session, messaging, admin whole-DB operations,
//     or endpoints with their own idempotency mechanism whose money
//     effect passes through a covered endpoint.
//
// The phase1d inventory test enumerates routes from source (index.js
// mounts + router declarations + makeCrud mounts + template-literal
// routes) and fails if any mutating route is unclassified or doubly
// classified. Adding a route without classifying it breaks the build —
// that is the point.
const fs = require('fs');
const path = require('path');

const ID = '\\d+';
const rx = (s) => new RegExp(s);

// Excluded writers: [method|null(any), pattern, category, reason]
const EXCLUDED = [
  // Auth / session — no money, own throttling.
  [null, rx('^/api/(login|logout|logout-everywhere|session/extend|verify-password|auth/confirm-password|forgot-password|reset-password|profile)$'), 'auth', 'session/credential management'],
  [null, rx(`^/api/users/${ID}/logout-everywhere$`), 'auth', 'session revocation'],
  [null, rx('^/api/operator-pins/(assign|verify)$'), 'auth', 'operator PIN management'],
  // Pairing / terminal admin — identity plane, own rate limits + approval.
  [null, rx('^/api/(pairing|terminals|server-mode|server-identity)(/.*)?$'), 'identity-admin', 'pairing/registry/server-mode admin; credential delivery own single-use mechanism'],
  [null, rx('^/api/server/(sessions|users)(/.*)?$'), 'identity-admin', 'session admin'],
  // WhatsApp messaging — no money; sidecar server-only; send is a
  // staff action with confirmation UI, not a financial writer.
  [null, rx('^/api/whatsapp(/.*)?$'), 'messaging', 'WhatsApp inbox/agent; no money movement'],
  [null, rx('^/api/share/(email|whatsapp)$'), 'messaging', 'document sharing'],
  [null, rx('^/api/settings/(test-whatsapp|whatsapp-agent)(/.*)?$'), 'messaging', 'WhatsApp agent control'],
  [null, rx('^/api/customers(/.*)?/(send-refill-reminder|advance-refill-cycle)$'), 'messaging', 'refill reminders (staff-triggered)'],
  [null, rx('^/api/customers/send-bulk-refill-reminders$'), 'messaging', 'refill reminders (staff-triggered)'],
  // Booker / field force — own idempotency (order UUID + payload hash);
  // money moves only via convert-to-invoice inner sale create, which
  // is covered and identity-gated with the forwarded desk credential.
  [null, rx('^/api/booker(/.*)?$'), 'own-mechanism', 'Booker order UUID idempotency; convert inner sale covered+gated'],
  [null, rx('^/api/field-force(/.*)?$'), 'master-data', 'territories/assignments/shop locations'],
  [null, rx(`^/api/customer-app/(settings|publish|watcher/restart|(deals|coupons|feedback)(/${ID})?|blocklist(/${ID})?|orders/import|orders/${ID}/(prescription-(view|accept|reject|refs)|lines/${ID}|confirm-call|refuse-cod|stage|under-review|accept|reject|packing|dispatched|delivered|cancel|convert-to-invoice|invoice-prefill))$`), 'own-mechanism', 'Customer-app order UUID idempotency; convert inner sale covered+gated; desk workflow/settings move no money'],
  // Back-office master data — absolute-value writes, replay-safe,
  // browser back-office must keep working in server mode.
  [null, rx('^/api/(brands|categories|doctors)(/.*)?$'), 'master-data', 'reference data CRUD'],
  ['POST', rx('^/api/(customers|suppliers)$'), 'master-data', 'party create, no opening balance'],
  ['PUT', rx(`^/api/(customers|suppliers)/${ID}$`), 'master-data', 'party absolute update'],
  ['DELETE', rx(`^/api/(customers|suppliers)/${ID}$`), 'master-data', 'party delete, ledger/invoice guarded'],
  ['PUT', rx(`^/api/products/${ID}$`), 'master-data', 'product absolute update incl. price (back-office)'],
  ['PATCH', rx('^/api/products/bulk-update-meta$'), 'master-data', 'product metadata bulk update'],
  [null, rx(`^/api/products/${ID}/suppliers(/${ID})?$`), 'master-data', 'product-supplier links'],
  [null, rx(`^/api/customers/${ID}/whole-sale-prices(/${ID})?$`), 'master-data', 'wholesale price master data'],
  [null, rx('^/api/trade-schemes(/.*)?$'), 'master-data', 'scheme definitions; applied at covered sale create'],
  [null, rx('^/api/expense-categories(/.*)?$'), 'master-data', 'expense categories'],
  [null, rx('^/api/accounting/(chart-of-accounts|tax-rates)(/.*)?$'), 'master-data', 'chart/tax definitions; journal entries covered'],
  [null, rx('^/api/hr/employees(/.*)?$'), 'master-data', 'employee records; payroll money covered'],
  [null, rx('^/api/hr/attendance(/bulk)?$'), 'master-data', 'attendance input; payroll money covered'],
  [null, rx('^/api/barcodes(/.*)?$'), 'master-data', 'barcode templates'],
  [null, rx('^/api/(storage-locations|formulations)(/.*)?$'), 'master-data', 'reference data'],
  [null, rx('^/api/batch-expiry(/.*)?$'), 'master-data', 'expiry warning settings'],
  // Clinical / metadata on invoices — no money/stock change.
  [null, rx(`^/api/sale-invoices/${ID}/(dosages|prescription|meta|make-regular-customer)$`), 'metadata', 'clinical/doctor-patient metadata, regular-customer link'],
  [null, rx(`^/api/sale-invoices/(prescriptions/(stage|staged/${ID})|${ID}/prescriptions(/attach|/${ID})?)$`), 'metadata', 'prescription attachments; no money/stock change'],
  [null, rx(`^/api/print-templates(/${ID})?$`), 'metadata', 'print template definitions; no money/stock change'],
  // Drafts — no money until post (covered).
  ['POST', rx('^/api/invoice-drafts$'), 'draft', 'draft create; post covered'],
  ['PUT', rx(`^/api/invoice-drafts/${ID}$`), 'draft', 'draft absolute update; post covered'],
  ['DELETE', rx(`^/api/invoice-drafts/${ID}$`), 'draft', 'draft delete'],
  // Purchase orders — no stock/money until receive (covered).
  ['POST', rx('^/api/purchase-orders$'), 'draft', 'PO create; receive covered'],
  ['PUT', rx(`^/api/purchase-orders/${ID}$`), 'draft', 'PO absolute update; receive covered'],
  ['DELETE', rx(`^/api/purchase-orders/${ID}$`), 'draft', 'PO delete'],
  ['POST', rx(`^/api/purchase-orders/${ID}/cancel$`), 'draft', 'PO cancel; no stock/money moved'],
  // Stocktake counting — stock moves only at finalize (covered).
  ['POST', rx('^/api/stocktake-sessions$'), 'draft', 'counting workflow; finalize covered'],
  ['DELETE', rx(`^/api/stocktake-sessions/${ID}$`), 'draft', 'counting workflow; finalize covered'],
  ['PATCH', rx(`^/api/stocktake-sessions/${ID}/(start|submit-review|cancel)$`), 'draft', 'counting workflow; finalize covered'],
  ['POST', rx(`^/api/stocktake-sessions/${ID}/items$`), 'draft', 'counting workflow; finalize covered'],
  ['PATCH', rx(`^/api/stocktake-items/${ID}$`), 'draft', 'counting workflow; finalize covered'],
  // Ledger rebuild — derived rows, idempotent by construction.
  ['POST', rx('^/api/(customer|supplier)-ledger/rebuild$'), 'derived', 'recompute derived ledger rows'],
  // FBR connection test only (sync/retry are covered).
  ['POST', rx('^/api/fbr/test-connection$'), 'admin', 'connection test, no submission'],
  ['POST', rx(`^/api/fbr/sale-invoices/${ID}/validate$`), 'admin', 'FBR DI validate, no submission'],
  ['POST', rx(`^/api/fbr/sale-returns/${ID}/validate$`), 'admin', 'FBR DI validate, no submission'],
  ['POST', rx(`^/api/fbr/sale-invoices/${ID}/cancel$`), 'admin', 'FBR cancel guidance only, no write'], 
  // Whole-DB admin — restore/import replaces everything; identity
  // gate would lock out recovery. Admin permission + confirm flows.
  [null, rx('^/api/backups(/.*)?$'), 'whole-db-admin', 'backup/restore admin'],
  [null, rx('^/api/settings/sqlite-import(/.*)?$'), 'whole-db-admin', 'SQLite import admin (D4 protected tables)'],
  [null, rx('^/api/server/(export-database|import-database)$'), 'whole-db-admin', 'database export/import admin'],
  [null, rx('^/api/(customers|suppliers|products|brands|categories)/import/validate$'), 'admin', 'import validation, no writes'],
  ['POST', rx('^/api/(brands|categories)/import/commit$'), 'master-data', 'reference-data import; opening-balance/stock imports covered'],
  // Settings / users / license / theme — admin plane.
  [null, rx('^/api/(settings|setup|theme-settings|users|roles|permissions|license)(/.*)?$'), 'admin', 'settings/users/license admin'],
  // Cube AI staff copilot — name-only entity updates + demands,
  // confirmation-gated, deletes blocked; no money/stock writers.
  [null, rx('^/api/cube(/.*)?$'), 'admin', 'staff copilot, confirmation-gated, no money writers'],
  // Advance tax 236H back-office: CPR metadata; FBR deposit is
  // payable-capped in its own transaction (over-deposit rejected).
  [null, rx('^/api/advance-tax(/.*)?$'), 'admin', 'advance-tax ledger admin; deposit payable-capped'],
  // Post-1D features (loyalty/insurance/refill/zakat/clinical, Dec 14):
  // back-office writers with their own guards; none is a counter POS
  // writer, so browser back-office keeps working in server mode.
  ['PUT', rx(`^/api/customers/${ID}/channel-prices$`), 'master-data', 'wholesale channel price memory, absolute values'],
  ['PUT', rx(`^/api/customers/${ID}/allergies$`), 'metadata', 'customer allergy list, clinical metadata'],
  [null, rx(`^/api/insurance/(payers(/${ID})?|customers/${ID}/policies|policies/${ID})$`), 'master-data', 'payer/policy definitions; split applied at covered sale create'],
  ['POST', rx('^/api/insurance/preview$'), 'admin', 'co-pay split preview, no writes'],
  ['POST', rx(`^/api/insurance/claims/${ID}/payments$`), 'own-mechanism', 'insurer payment: idempotency-key column + outstanding cap, deposit in same tx'],
  ['POST', rx('^/api/refills/sync$'), 'derived', 'refill detection sync from sale history'],
  [null, rx(`^/api/refills/plans(/${ID}(/action)?)?$`), 'metadata', 'refill plan workflow (pause/snooze/remind); no money/stock'],
  ['POST', rx(`^/api/refills/plans/${ID}/reorder$`), 'draft', 'creates held invoice draft; post covered'],
  [null, rx('^/api/zakat(/.*)?$'), 'admin', 'zakat snapshot/payment recording; no account movement'],
  [null, rx(`^/api/home-issues/categories(/${ID})?$`), 'master-data', 'home-use category definitions; issue/reverse/migration covered'],
  [null, rx(`^/api/clinical/interaction-rules(/${ID})?$`), 'master-data', 'interaction rule definitions; checked at sale time'],
  [null, rx('^/api/image-finder(/.*)?$'), 'metadata', 'product/brand image finder: human-approved image metadata, no money/stock change'],
  // Notifications / preferences / demands.
  [null, rx('^/api/(notifications|preferences|user-demands)(/.*)?$'), 'metadata', 'UI state/demands'],
  // Distribution Module 1 master data + customer documents.
  [null, rx(`^/api/distribution/(towns|areas|salesmen|companies)(/${ID})?$`), 'master-data', 'distribution reference data CRUD; no money/stock'],
  [null, rx(`^/api/customers/${ID}/documents(/${ID})?$`), 'metadata', 'customer licence/NTN document slots; no money/stock'],
  // Distribution Module 2: claims are drafts until settle/apply/cancel
  // (covered); saved reports + claim documents are metadata; dead-stock
  // actions create drafts/exports only.
  [null, rx('^/api/distribution/claims(/expiry-generate)?$'), 'draft', 'claim draft create/generate; money posts at covered settle'],
  ['PUT', rx(`^/api/distribution/claims/${ID}$`), 'draft', 'claim draft absolute update; money posts at covered settle'],
  [null, rx(`^/api/distribution/claims/${ID}/(send|internal-approve|approve|reject)$`), 'draft', 'claim workflow transitions; no ledger/money movement'],
  [null, rx(`^/api/distribution/claims/${ID}/documents(/${ID})?$`), 'metadata', 'claim document attachments; no money/stock'],
  [null, rx(`^/api/distribution/reports/saved(/${ID})?$`), 'metadata', 'saved report definitions'],
  ['POST', rx('^/api/distribution/dead-stock/action$'), 'draft', 'dead-stock drafts/export; money/stock only via later covered posts'],
  // Distribution Module 3: gatepass pack/out + backorder cancel move
  // no stock (deducted on invoice) and no money; create/freight/issue/
  // close/cancel can post freight/collection/returns and are covered.
  [null, rx(`^/api/distribution/gatepasses/${ID}/(pack|out)$`), 'draft', 'gatepass packing/dispatch workflow; stock deducted on invoice, never here'],
  ['POST', rx(`^/api/distribution/backorders/${ID}/cancel$`), 'draft', 'backorder workflow cancel; no money/stock'],
  [null, rx(`^/api/distribution/schemes(/${ID})?$`), 'master-data', 'scheme declarations; applied at covered sale create'],
  [null, rx(`^/api/distribution/schemes/${ID}/(approve|reject)$`), 'master-data', 'scheme declaration workflow; applied at covered sale create'],
  ['POST', rx('^/api/distribution/schemes/report/raise-claim$'), 'draft', 'raises a draft company claim; money posts at covered settle'],
  ['POST', rx(`^/api/distribution/late-discounts/${ID}/reject$`), 'draft', 'late-discount reject; no credit posted'],
  ['POST', rx(`^/api/distribution/late-discounts/${ID}/raise-claim$`), 'draft', 'raises a draft company claim; customer credit already posted once'],
  // Distribution Module 4: period/year close+unlock are admin locks
  // (permission/PIN guarded, audited); excel pack is generate/share.
  [null, rx('^/api/distribution/(periods/[^/]+/(close|unlock)|years/\\d+/close)$'), 'admin', 'period/year lock admin; no money movement itself'],
  [null, rx('^/api/distribution/excel-pack/(preview|download)$'), 'admin', 'principal excel pack generate; log row only'],
  [null, rx('^/api/distribution/excel-pack/share/(email|whatsapp)$'), 'messaging', 'principal excel pack sharing'],
  // Distribution Module 5: trial/setup are licence admin.
  [null, rx('^/api/distribution/module5/(trial/start|setup)$'), 'admin', 'distribution add-on trial/setup admin'],
  // Phone Upload hub: pairing is identity plane (QR + 6-digit code +
  // desktop approve, manager-only, audited); uploads land in the
  // inbox and move no money — invoice approval opens OCR review,
  // documents fill slots; the purchase invoice post itself is covered.
  [null, rx('^/api/phone-upload/phone/pair$'), 'identity-admin', 'phone pairing request; code + desktop approve, rate-limited'],
  [null, rx(`^/api/phone-upload/(pairing/(new-qr|${ID}/(approve|reject))|phones/${ID})$`), 'identity-admin', 'phone pairing admin; manager-only, audited'],
  [null, rx(`^/api/phone-upload/phone/uploads(/${ID}/(files|finish))?$`), 'own-mechanism', 'paired-phone upload to inbox; approval-gated, no money'],
  ['POST', rx('^/api/phone-upload/intent$'), 'metadata', 'phone section pre-fill shortcut'],
  [null, rx(`^/api/phone-upload/inbox/${ID}/(approve|reject)$`), 'own-mechanism', 'inbox approve opens OCR review / fills document slot; invoice post covered'],
  // Document capture (customer licence/NTN QR sessions): token-gated
  // upload + desktop approve into a document slot; no money/stock.
  [null, rx('^/api/document-capture/[^/]+/(upload|finish)$'), 'own-mechanism', 'token-gated document capture upload'],
  [null, rx(`^/api/customers/${ID}/documents/capture-session(/${ID}/approve)?$`), 'own-mechanism', 'document capture session + desktop approve into slot'],
  ['DELETE', rx(`^/api/customers/${ID}/documents/capture-session/${ID}$`), 'own-mechanism', 'document capture session cancel'],
  // Purchase OCR: scan/capture produce a review draft only — money
  // and stock move at the covered purchase-invoice post. Alias/learn
  // are supplier-name metadata; model download/warmup/setup are admin.
  [null, rx('^/api/purchase-ocr/(capture/[^/]+/(upload|finish)|capture-session|scan|scan-jobs|prefill)$'), 'draft', 'OCR scan/capture review draft; purchase post covered'],
  [null, rx(`^/api/purchase-ocr/(capture-session/${ID}/approve|scan-jobs/${ID}/(pages|start))$`), 'draft', 'OCR capture approve / scan-job workflow; purchase post covered'],
  [null, rx(`^/api/purchase-ocr/(capture-session|scan-jobs)/${ID}$`), 'draft', 'OCR session/job cancel'],
  [null, rx('^/api/purchase-ocr/(alias|learn)$'), 'metadata', 'supplier alias/template learning; no money/stock'],
  [null, rx('^/api/purchase-ocr/(smart-download|smart-model|capture-setup-info|warmup)$'), 'admin', 'OCR model/setup admin; no money/stock'],
];

function classifyRoute(method, concretePath) {
  const { OPERATIONS } = require('./idempotency');
  const covered = OPERATIONS.find((op) => op.method === method && op.pattern.test(concretePath));
  const excluded = EXCLUDED.find(([m, pattern]) => (m === null || m === method) && pattern.test(concretePath));
  if (covered && excluded) return { kind: 'double', covered: covered.name, excluded: excluded[2] };
  if (covered) return { kind: 'covered', operation: covered.name, record: covered.record !== false };
  if (excluded) return { kind: 'excluded', category: excluded[2], reason: excluded[3] };
  return { kind: 'unclassified' };
}

// Enumerate mutating routes from source: index.js mounts, router
// declarations (string + template literal), makeCrud mounts
// (POST /, PUT /:id, DELETE /:id), imports template routes.
function enumerateRoutes(rootDir = path.join(__dirname, '..', '..', '..')) {
  const indexSrc = fs.readFileSync(path.join(rootDir, 'server/src/index.js'), 'utf8');
  const mounts = [];
  for (const m of indexSrc.matchAll(/app\.use\('([^']+)',\s*require\('\.\/routes\/([A-Za-z0-9]+)'\)\)/g)) {
    mounts.push({ prefix: m[1], file: m[2] });
  }
  const routes = [];
  const push = (method, p, file) => {
    let full = (p.startsWith('/api') ? p : `/api${p.startsWith('/') ? '' : '/'}${p}`);
    if (full.length > 1 && full.endsWith('/')) full = full.slice(0, -1);
    routes.push({ method, path: full, file });
  };
  for (const { prefix, file } of mounts) {
    const src = fs.readFileSync(path.join(rootDir, `server/src/routes/${file}.js`), 'utf8');
    const join = (p) => (prefix === '/api' && p.startsWith('/api') ? p : `${prefix}${p === '/' ? '' : p}`);
    for (const m of src.matchAll(/router\.(post|put|delete|patch)\(\s*'([^']+)'/g)) push(m[1].toUpperCase(), join(m[2]), file);
    for (const m of src.matchAll(/router\.(post|put|delete|patch)\(\s*"([^"]+)"/g)) push(m[1].toUpperCase(), join(m[2]), file);
    // Template-literal routes: imports `${base}/commit`, terminals
    // `/terminals/:id/${action}` — expand known shapes.
    if (file === 'imports') {
      for (const base of ['/api/customers/import', '/api/suppliers/import', '/api/products/import', '/api/brands/import', '/api/categories/import']) {
        push('POST', `${base}/validate`, file);
        push('POST', `${base}/commit`, file);
      }
    }
    if (file === 'terminals') {
      for (const action of ['authorize', 'block', 'unblock', 'revoke']) {
        push('POST', `/api/terminals/:id/${action}`, file);
      }
    }
    if (file === 'distributionModule2') {
      // Template-literal loop routes: claims send/internal-approve/approve/reject.
      for (const action of ['send', 'internal-approve', 'approve', 'reject']) {
        push('POST', `/api/distribution/claims/:id/${action}`, file);
      }
    }
    if (file === 'distributionModule3') {
      // Template-literal loop routes: schemes approve/reject.
      for (const action of ['approve', 'reject']) {
        push('POST', `/api/distribution/schemes/:id/${action}`, file);
      }
    }
    if (file === 'imageFinder') {
      // Template-literal loop routes: candidates/:id/reject|skip.
      for (const verb of ['reject', 'skip']) {
        push('POST', `/api/image-finder/candidates/:id/${verb}`, file);
      }
    }
    if (/makeCrud\(/.test(src) && /router\.use\(crud\)/.test(src)) {
      push('POST', prefix, file);
      push('PUT', `${prefix}/:id`, file);
      push('DELETE', `${prefix}/:id`, file);
    }
  }
  // Dedupe identical method+path (multiple mounts of same router file
  // e.g. sale-invoices clinical/make-regular/main are distinct files;
  // exact dupes collapse).
  const seen = new Set();
  return routes.filter((r) => {
    const k = `${r.method} ${r.path}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function concretePath(p) {
  return p.replace(/:[A-Za-z_]+/g, '123');
}

function writerInventorySummary(rootDir) {
  const routes = enumerateRoutes(rootDir);
  const counts = { total: routes.length, covered: 0, excluded: 0, unclassified: 0, double: 0 };
  const byCategory = {};
  for (const r of routes) {
    const c = classifyRoute(r.method, concretePath(r.path));
    counts[c.kind] = (counts[c.kind] || 0) + 1;
    if (c.kind === 'excluded') byCategory[c.category] = (byCategory[c.category] || 0) + 1;
  }
  const { OPERATIONS } = require('./idempotency');
  return { ...counts, operations: OPERATIONS.length, by_category: byCategory };
}

module.exports = { EXCLUDED, classifyRoute, enumerateRoutes, concretePath, writerInventorySummary };
