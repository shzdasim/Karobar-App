// Refill automation (gap #10, 2026-12-14): detect when a chronic
// patient's medicine runs out, queue it for staff, one-tap WhatsApp
// (staff-triggered only — nothing auto-sends), one-tap reorder draft.
// Detection: days-supply from quantity / parsed daily dosage when the
// dosage is known; otherwise the median repeat-purchase interval;
// otherwise the shop default cycle for regular customers only.
const { pool } = require('../db');
const { r2 } = require('./invoiceCalc');

const isSqlite = (process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql';

const SETTINGS_COLUMNS = [
  ['refill_enabled', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['refill_exclude_controlled', 'TINYINT(1) NOT NULL DEFAULT 1'],
  ['refill_exclude_antibiotics', 'TINYINT(1) NOT NULL DEFAULT 1'],
  ['refill_default_cycle_days', 'INT NOT NULL DEFAULT 30'],
  ['refill_reminder_lead_days', 'INT NOT NULL DEFAULT 3'],
  ['refill_whatsapp_template', 'TEXT NULL'],
];
const DEFAULT_TEMPLATE = 'Assalam-o-Alaikum {customer_name}, your {product_name} refill is due on {due_date} at {store_name}. Reply to this message and we will keep it ready for you.';
const PLAN_STATUSES = ['active', 'paused', 'opted_out'];
const EVENT_ACTIONS = ['reminded', 'whatsapp_failed', 'called', 'snoozed',
  'refilled_elsewhere', 'reordered', 'converted', 'opted_out', 'paused', 'resumed', 'plan_created'];

const truthy = (v) => v === true || v === 1 || v === '1' || String(v).toLowerCase() === 'true';
const nowStr = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const dateOnly = (v) => (v ? String(v).slice(0, 10) : null);
function addDays(iso, days) {
  const d = new Date(`${dateOnly(iso)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + Number(days));
  return d.toISOString().slice(0, 10);
}
function diffDays(a, b) { // b - a in whole days
  return Math.round((new Date(`${dateOnly(b)}T00:00:00Z`) - new Date(`${dateOnly(a)}T00:00:00Z`)) / 86400000);
}
const todayIso = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

// ---- dosage parsing: units per day, or null when unknown ----
function parseDailyDosage(text) {
  if (!text) return null;
  const s = String(text).toLowerCase().trim();
  if (!s) return null;
  // 1-0-1 / 1-1-1 / 2-0-2 / 1-0-0-1 patterns (morning-noon-night[-bed])
  const pattern = s.match(/(?:^|\s)(\d+(?:\.\d+)?)\s*[-+]\s*(\d+(?:\.\d+)?)\s*[-+]\s*(\d+(?:\.\d+)?)(?:\s*[-+]\s*(\d+(?:\.\d+)?))?(?:\s|$)/);
  if (pattern) {
    const total = [pattern[1], pattern[2], pattern[3], pattern[4]]
      .reduce((sum, v) => sum + (v ? Number(v) : 0), 0);
    if (total > 0) return total;
  }
  // "2 tablets twice daily", "1 cap 3 times a day", "half tablet daily"
  const times = s.match(/(\d+(?:\.\d+)?|half|one|two|three|four)\s*(?:tab(?:let)?s?|cap(?:sule)?s?|ml|drops?|puffs?)?\s*(?:x|×)?\s*(\d+|once|twice|thrice|one|two|three|four)\s*(?:times?\s*)?(?:daily|a day|per day|\/day)/);
  if (times) {
    const words = { half: 0.5, one: 1, two: 2, three: 3, four: 4, once: 1, twice: 2, thrice: 3 };
    const per = words[times[1]] ?? Number(times[1]);
    const freq = words[times[2]] ?? Number(times[2]);
    if (per > 0 && freq > 0) return per * freq;
  }
  const words = { half: 0.5, one: 1, two: 2, three: 3, four: 4 };
  const perDose = (m) => (m && m[1] ? (words[m[1]] ?? Number(m[1])) : 1);
  // "1 tablet every 8 hours", "2 caps every 6 hours"
  const hourly = s.match(/(?:(\d+(?:\.\d+)?|half|one|two)\s*(?:tab(?:let)?s?|cap(?:sule)?s?|ml|drops?|puffs?)?\s*)?every\s+(\d+(?:\.\d+)?)\s*hours?/);
  if (hourly && Number(hourly[2]) > 0) return perDose(hourly) * (24 / Number(hourly[2]));
  // "1 tablet alternate day" / "every other day"
  const alternate = s.match(/(?:(\d+(?:\.\d+)?|half|one|two)\s*(?:tab(?:let)?s?|cap(?:sule)?s?)?\s*)?(?:alternate\s+day|every\s+other\s+day)/);
  if (alternate) return perDose(alternate) / 2;
  // "2 tablets weekly"
  const weekly = s.match(/(?:(\d+(?:\.\d+)?|half|one|two)\s*(?:tab(?:let)?s?|cap(?:sule)?s?)?\s*)?(?:weekly|once\s+a\s+week)/);
  if (weekly) return perDose(weekly) / 7;
  // Abbreviations with optional per-dose count: "2 tablets BD", "2 puffs TDS"
  const abbrev = s.match(/(?:(\d+(?:\.\d+)?|half|one|two|three|four)\s*(?:tab(?:let)?s?|cap(?:sule)?s?|ml|drops?|puffs?)?\s*)?\b(qid|qds|tds|tid|bd|bid|od|hs)\b/);
  if (abbrev) {
    const freq = { qid: 4, qds: 4, tds: 3, tid: 3, bd: 2, bid: 2, od: 1, hs: 1 }[abbrev[2]];
    return perDose(abbrev) * freq;
  }
  if (/\b(four times|4 times)\b/.test(s)) return 4;
  if (/\b(thrice|three times|3 times)\b/.test(s)) return 3;
  if (/\b(twice|two times|2 times)\b/.test(s)) return 2;
  if (/\b(once daily|once a day|at bedtime|every morning|every night|daily)\b/.test(s)) return 1;
  return null;
}

function median(nums) {
  if (!nums.length) return null;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
const clampCycle = (d) => Math.min(180, Math.max(3, Math.round(d)));

const ANTIBIOTIC_HINTS = ['antibiotic', 'penicillin', 'cephalosporin', 'macrolide',
  'fluoroquinolone', 'aminoglycoside', 'tetracycline', 'sulfonamide', 'carbapenem',
  'amoxicillin', 'ampicillin', 'azithromycin', 'clarithromycin', 'ciprofloxacin',
  'levofloxacin', 'moxifloxacin', 'metronidazole', 'doxycycline', 'cephalexin',
  'cefuroxime', 'ceftriaxone', 'cefixime', 'co-amoxiclav', 'augmentin', 'erythromycin',
  'clindamycin', 'nitrofurantoin', 'trimethoprim', 'sulfamethoxazole'];
function isAntibiotic(product) {
  const hay = [product.category_name, product.drug_class, product.formulation, product.name]
    .filter(Boolean).join(' ').toLowerCase();
  if (ANTIBIOTIC_HINTS.some((h) => hay.includes(h))) return true;
  return /\b\w*(cillin|cycline|floxacin)\b/.test(hay) || /\bcef\w+/.test(hay);
}
function isControlled(product) {
  if (truthy(product.narcotic) || String(product.narcotic).toLowerCase() === 'yes') return true;
  return ['schedule_h', 'schedule h', 'narcotic', 'controlled', 'schedule_x']
    .includes(String(product.drug_schedule || '').toLowerCase());
}
const isWalkIn = (name) => /walk[-\s]?in|counter sale/i.test(String(name || ''));

let schemaReady = null;
function ensureRefillSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      const [existing] = await pool.query('SHOW COLUMNS FROM settings');
      const have = new Set(existing.map((c) => c.Field));
      for (const [col, def] of SETTINGS_COLUMNS) {
        if (!have.has(col)) {
          const sqlDef = isSqlite ? def.replace('TINYINT(1)', 'INTEGER') : def;
          try { await pool.query(`ALTER TABLE settings ADD COLUMN \`${col}\` ${sqlDef}`); } catch (_) {}
        }
      }
      const idCol = isSqlite ? 'INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL' : 'BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY';
      const ts = isSqlite ? 'TEXT NULL DEFAULT CURRENT_TIMESTAMP' : 'TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP';
      const engine = isSqlite ? '' : ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4';
      await pool.query(`CREATE TABLE IF NOT EXISTS refill_plans (
        id ${idCol},
        customer_id BIGINT NOT NULL,
        product_id BIGINT NOT NULL,
        cycle_days INT NOT NULL DEFAULT 30,
        reminder_lead_days INT NOT NULL DEFAULT 3,
        status VARCHAR(32) NOT NULL DEFAULT 'active',
        source VARCHAR(32) NOT NULL DEFAULT 'detected',
        manual_cycle TINYINT NOT NULL DEFAULT 0,
        last_purchase_date DATE NULL,
        last_sale_invoice_id BIGINT NULL,
        next_due_date DATE NULL,
        snoozed_until DATE NULL,
        last_reminded_at DATETIME NULL,
        notes TEXT NULL,
        created_by BIGINT NULL,
        created_at ${ts},
        updated_at ${ts},
        UNIQUE (customer_id, product_id)
      )${engine}`);
      await pool.query(`CREATE TABLE IF NOT EXISTS refill_events (
        id ${idCol},
        plan_id BIGINT NULL,
        customer_id BIGINT NOT NULL,
        product_id BIGINT NULL,
        action VARCHAR(48) NOT NULL,
        channel VARCHAR(32) NULL,
        message TEXT NULL,
        sale_invoice_id BIGINT NULL,
        revenue DECIMAL(15,2) NOT NULL DEFAULT 0,
        detail TEXT NULL,
        actor_id BIGINT NULL,
        created_at ${ts}
      )${engine}`);
      for (const sql of [
        'CREATE INDEX idx_refill_plans_due ON refill_plans (status, next_due_date)',
        'CREATE INDEX idx_refill_plans_customer ON refill_plans (customer_id)',
        'CREATE INDEX idx_refill_events_plan ON refill_events (plan_id, created_at)',
        'CREATE INDEX idx_refill_events_action ON refill_events (action, created_at)',
      ]) {
        try { await pool.query(isSqlite ? sql.replace('CREATE INDEX', 'CREATE INDEX IF NOT EXISTS') : sql); } catch (_) {}
      }
    })();
  }
  return schemaReady;
}

async function loadRefillSettings(conn = pool) {
  await ensureRefillSchema();
  const [rows] = await conn.query('SELECT * FROM settings WHERE id = 1 LIMIT 1');
  const s = rows[0] || {};
  return {
    refill_enabled: truthy(s.refill_enabled ?? 0) ? 1 : 0,
    refill_exclude_controlled: truthy(s.refill_exclude_controlled ?? 1) ? 1 : 0,
    refill_exclude_antibiotics: truthy(s.refill_exclude_antibiotics ?? 1) ? 1 : 0,
    refill_default_cycle_days: Math.min(180, Math.max(3, Number(s.refill_default_cycle_days) || 30)),
    refill_reminder_lead_days: Math.min(30, Math.max(0, Number(s.refill_reminder_lead_days ?? 3) || 0)),
    refill_whatsapp_template: s.refill_whatsapp_template || DEFAULT_TEMPLATE,
    store_name: s.store_name || 'Karobar App',
  };
}

// Units dispensed on one sale line: explicit unit_quantity wins, then
// packs x pack size, then the raw quantity column.
function lineUnits(item) {
  const unit = Number(item.unit_quantity || 0);
  const packQty = Number(item.pack_quantity || 0);
  const packSize = Math.max(1, Number(item.pack_size || 1));
  if (unit > 0 || packQty > 0) return unit + packQty * packSize;
  return Number(item.quantity || 0);
}

// Pure detection over one customer+product purchase history (sorted asc).
// Returns {cycle_days, method, next_due_date} or null (not enough signal).
function detectCycle(purchases, { defaultCycleDays = 30, isRegular = false } = {}) {
  if (!purchases.length) return null;
  const last = purchases[purchases.length - 1];
  const daily = parseDailyDosage(last.dosage_instruction) || parseDailyDosage(last.default_dosage);
  const units = lineUnits(last);
  if (daily && units > 0) {
    const cycle = clampCycle(units / daily);
    return { cycle_days: cycle, method: 'days_supply', next_due_date: addDays(last.date, cycle) };
  }
  const dates = [...new Set(purchases.map((p) => dateOnly(p.date)))].sort();
  if (dates.length >= 2) {
    const intervals = [];
    for (let i = 1; i < dates.length; i++) {
      const gap = diffDays(dates[i - 1], dates[i]);
      if (gap >= 3 && gap <= 180) intervals.push(gap);
    }
    const med = median(intervals);
    if (med) {
      const cycle = clampCycle(med);
      return { cycle_days: cycle, method: 'repeat_interval', next_due_date: addDays(last.date, cycle) };
    }
  }
  if (isRegular) {
    return { cycle_days: defaultCycleDays, method: 'default_cycle', next_due_date: addDays(last.date, defaultCycleDays) };
  }
  return null;
}

// Rebuild/refresh detected plans from sale history. Manual plans and
// paused/opted-out plans are never overwritten; a purchase after a
// reminder is recorded once as a conversion with its revenue.
async function syncDetectedPlans(conn = pool) {
  const settings = await loadRefillSettings(conn);
  const [rows] = await conn.query(
    `SELECT si.customer_id, si.id AS sale_invoice_id, si.date, si.created_at AS invoice_created_at, sii.product_id,
            sii.quantity, sii.unit_quantity, sii.pack_quantity, sii.pack_size,
            sii.dosage_instruction, sii.sub_total,
            p.name AS product_name, p.formulation, p.default_dosage, p.narcotic,
            p.drug_schedule, p.drug_class, c.name AS category_name,
            cu.name AS customer_name, cu.is_regular
       FROM sale_invoice_items sii
       JOIN sale_invoices si ON si.id = sii.sale_invoice_id
       JOIN products p ON p.id = sii.product_id
       JOIN customers cu ON cu.id = si.customer_id
       LEFT JOIN categories c ON c.id = p.category_id
      WHERE si.status = 'posted' AND si.reversed_at IS NULL
        AND si.invoice_type = 'debit'
      ORDER BY si.customer_id, sii.product_id, si.date ASC, si.id ASC`);
  const groups = new Map();
  for (const row of rows) {
    if (isWalkIn(row.customer_name)) continue;
    if (settings.refill_exclude_controlled && isControlled(row)) continue;
    if (settings.refill_exclude_antibiotics && isAntibiotic(row)) continue;
    const key = `${row.customer_id}:${row.product_id}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const [plans] = await conn.query('SELECT * FROM refill_plans');
  const planByKey = new Map(plans.map((p) => [`${p.customer_id}:${p.product_id}`, p]));
  let created = 0; let updated = 0; let converted = 0;
  for (const [key, purchases] of groups) {
    const last = purchases[purchases.length - 1];
    const detected = detectCycle(purchases, {
      defaultCycleDays: settings.refill_default_cycle_days,
      isRegular: truthy(last.is_regular),
    });
    if (!detected) continue;
    const plan = planByKey.get(key);
    if (!plan) {
      await conn.query(
        `INSERT INTO refill_plans (customer_id, product_id, cycle_days, reminder_lead_days,
           status, source, last_purchase_date, last_sale_invoice_id, next_due_date)
         VALUES (?, ?, ?, ?, 'active', 'detected', ?, ?, ?)`,
        [last.customer_id, last.product_id, detected.cycle_days,
         settings.refill_reminder_lead_days, dateOnly(last.date),
         last.sale_invoice_id, detected.next_due_date]);
      created += 1;
      continue;
    }
    // Conversion: reminded, then bought again (new invoice) since.
    // Compare timestamps when available so a same-day purchase made
    // BEFORE the reminder is not counted as converted by it.
    const boughtAfterReminder = plan.last_reminded_at && (
      last.invoice_created_at
        ? String(last.invoice_created_at) > String(plan.last_reminded_at)
        : dateOnly(last.date) >= dateOnly(plan.last_reminded_at));
    if (boughtAfterReminder && Number(plan.last_sale_invoice_id || 0) !== Number(last.sale_invoice_id)) {
      const [dup] = await conn.query(
        "SELECT id FROM refill_events WHERE plan_id = ? AND action = 'converted' AND sale_invoice_id = ? LIMIT 1",
        [plan.id, last.sale_invoice_id]);
      if (!dup.length) {
        await conn.query(
          `INSERT INTO refill_events (plan_id, customer_id, product_id, action, sale_invoice_id, revenue)
           VALUES (?, ?, ?, 'converted', ?, ?)`,
          [plan.id, last.customer_id, last.product_id, last.sale_invoice_id, r2(Number(last.sub_total || 0))]);
        converted += 1;
      }
    }
    if (plan.status !== 'active') continue; // paused / opted out: hands off
    const cycle = truthy(plan.manual_cycle) ? Number(plan.cycle_days) : detected.cycle_days;
    const due = truthy(plan.manual_cycle)
      ? addDays(last.date, cycle) : detected.next_due_date;
    // A snooze / refilled-elsewhere pushed the due date past the
    // detected one: keep the later date until a newer purchase lands.
    const keepDue = plan.next_due_date && dateOnly(plan.next_due_date) > due
      && Number(plan.last_sale_invoice_id || 0) === Number(last.sale_invoice_id)
      ? dateOnly(plan.next_due_date) : due;
    // Skip the write when nothing changed — sync runs on every queue
    // load and must not rewrite every plan each time.
    const unchanged = Number(plan.cycle_days) === cycle
      && dateOnly(plan.last_purchase_date) === dateOnly(last.date)
      && Number(plan.last_sale_invoice_id || 0) === Number(last.sale_invoice_id)
      && dateOnly(plan.next_due_date) === keepDue;
    if (!unchanged) {
      await conn.query(
        `UPDATE refill_plans SET cycle_days = ?, last_purchase_date = ?,
           last_sale_invoice_id = ?, next_due_date = ?, updated_at = ? WHERE id = ?`,
        [cycle, dateOnly(last.date), last.sale_invoice_id, keepDue, nowStr(), plan.id]);
      updated += 1;
    }
  }
  return { created, updated, converted, groups: groups.size };
}

function renderTemplate(template, vars) {
  return String(template || DEFAULT_TEMPLATE).replace(/\{(\w+)\}/g,
    (m, k) => (vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : m));
}

module.exports = {
  ensureRefillSchema, loadRefillSettings, syncDetectedPlans, detectCycle,
  parseDailyDosage, lineUnits, isAntibiotic, isControlled, isWalkIn,
  renderTemplate, addDays, diffDays, todayIso, dateOnly, nowStr, truthy,
  DEFAULT_TEMPLATE, PLAN_STATUSES, EVENT_ACTIONS,
};
