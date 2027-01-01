// Synthetic catalogue for WhatsApp matcher/pricing/stock suites.
//
// These suites were written against a copy of the real shop DB
// (karobar-real.sqlite). When that copy exists it is used exactly as
// before. When it does not (fresh checkout / CI), build a scratch DB
// from migrate+seed and insert ONLY the catalogue rows the suites
// assert on, with the same ids/prices/quantities the real rows had.
// Test data only — never shipped, never sample data in the product.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

// [id, name, code, barcode, pack_size, quantity, unit_sale, pack_sale]
const PRODUCTS = [
  [3116, 'PANADOL TABLET 500MG', 'PRD-03116', 'PD00003116', 200, 6773, 3.8146, 762.92],
  [3117, 'PANADOL TABLET CF', 'PRD-03117', 'PD00003117', 100, 0, 5, 500],
  [3118, 'PANADOL EXTRA TABLET', 'PRD-03118', 'PD00003118', 100, 100, 6, 600],
  [3119, 'PANADOL SYRUP 120ML', 'PRD-03119', 'PD00003119', 1, 50, 120, 120],
  [6788, 'BRUFEN 200MG TAB', 'PRD-06788', 'PD00006788', 100, 229, 10, 1000],
  // Double space in the stored name, exactly like the real row.
  [6787, 'BRUFEN  400MG TAB', 'PRD-06787', 'PD00006787', 250, 0, 0, 0],
  [8766, 'CHOCBAR', 'PRD-08766', 'PD00008766', 1, 10, 50, 50],
  [8767, 'CHOCBAR', 'PRD-08767', 'PD00008767', 1, 10, 50, 50],
  // Novidat suspensions: catalogue spelling SUSPENTION; name order
  // (ORDER BY name) gives matcher order 11564,11565,20184,11566,67,68.
  [11564, 'NOVIDAT SUSPENTION 100ML', 'PRD-11564', 'PD00011564', 1, 10, 100, 100],
  [11565, 'NOVIDAT SUSPENTION 120ML', 'PRD-11565', 'PD00011565', 1, 10, 110, 110],
  [20184, 'NOVIDAT SUSPENTION 150ML', 'PRD-20184', 'PD00020184', 1, 10, 130, 130],
  [11566, 'NOVIDAT SUSPENTION 200ML', 'PRD-11566', 'PD00011566', 1, 10, 160, 160],
  [11567, 'NOVIDAT SUSPENTION 60ML', 'PRD-11567', 'PD00011567', 1, 10, 70, 70],
  [11568, 'NOVIDAT SUSPENTION 90ML', 'PRD-11568', 'PD00011568', 1, 10, 90, 90],
  [307, 'GETFORMIN TABLET 1MG/500MG', 'PRD-00307', 'PD00000307', 30, 100, 15, 450],
  [308, 'GETFORMIN TABLET 2MG/500MG', 'PRD-00308', 'PD00000308', 30, 100, 23, 690],
  [17217, 'SERADEP TABLET 5MG', 'PRD-17217', 'PD00017217', 14, 18, 10, 140],
  [10259, 'FUDIC CREAM H 15GM', 'PRD-10259', 'PD00010259', 1, 1, 100, 100],
];
// [id, product_id, batch_number, expiry, quantity]
const BATCHES = [
  [1721701, 17217, 'SERADEP-EXP', '2020-01-01', 8],
  [1025901, 10259, 'FUDIC-EXP', '2020-01-01', 1],
];

// Copy the real test DB when present; otherwise build synthetic.
// Returns { synthetic: boolean } so catalogue-wide tests (Roman Urdu
// collision audit) can skip clearly instead of faking a catalogue.
export function prepareCatalogueDb({ sourceDb, sqlitePath, scratchDir }) {
  if (sourceDb && fs.existsSync(sourceDb)) {
    fs.copyFileSync(sourceDb, sqlitePath);
    return { synthetic: false };
  }
  const env = {
    ...process.env,
    DB_DRIVER: 'sqlite',
    SQLITE_PATH: sqlitePath,
    KAROBAR_STORAGE_DIR: path.join(scratchDir, 'storage'),
    KAROBAR_BACKUP_DIR: path.join(scratchDir, 'backups'),
  };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const db = new DatabaseSync(sqlitePath);
  try {
    db.exec('BEGIN');
    db.prepare("INSERT OR IGNORE INTO categories (id, name) VALUES (1, 'WATEST CAT')").run();
    db.prepare("INSERT OR IGNORE INTO brands (id, name) VALUES (279, 'WATEST BRAND')").run();
    db.prepare("INSERT OR IGNORE INTO customers (id, name, phone) VALUES (20, 'WATEST CUSTOMER 20', '03000000020')").run();
    const insP = db.prepare(
      `INSERT OR REPLACE INTO products
         (id, name, product_code, barcode, category_id, brand_id, pack_size,
          quantity, unit_sale_price, pack_sale_price)
       VALUES (?, ?, ?, ?, 1, 279, ?, ?, ?, ?)`);
    for (const p of PRODUCTS) insP.run(...p);
    const insB = db.prepare(
      `INSERT OR REPLACE INTO batches
         (id, product_id, batch_number, expiry_date, quantity)
       VALUES (?, ?, ?, ?, ?)`);
    for (const b of BATCHES) insB.run(...b);
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  } finally {
    db.close();
  }
  return { synthetic: true };
}
