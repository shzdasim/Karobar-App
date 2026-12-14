// Clinical checks (gap #6, 2026-12-14): server-side allergy, drug
// interaction, duplicate-therapy, pregnancy and age checks on every sale
// create/update path (retail, wholesale, Barcode POS, API, held-draft
// convert — they all share POST/PUT /api/sale-invoices).
//
// Mode is the shop's choice (settings.clinical_check_mode, default 'off'
// = old behaviour, no check at all):
//   warn    sale proceeds, response carries clinical_warning + findings.
//   enforce findings block 422 {requires_clinical_override:true,
//           clinical_findings, message} unless a manager override is
//           supplied: clinical_override + clinical_override_reason
//           (>= 3 chars) authorised by an Admin /
//           'sale-invoice.clinical-override' user via their own login,
//           supervisor_password, or a manager operator PIN
//           (clinical_override_pin). The caller audits a used override as
//           a critical actor event in the sale transaction. A cashier
//           alone gets 403 — there is no silent bypass.
//
// HONEST LIMITS: this is a small local safety net, not a clinical
// database. Ingredients are parsed from products.formulation (free text)
// plus the optional products.drug_class; classes are inferred from a
// built-in ingredient map; interactions come only from the editable
// drug_interaction_rules table, seeded with a short list of common major
// pairs. No finding does NOT mean the combination is safe — product data
// (formulation / drug_class / pregnancy_warning / age limits), customer
// allergies / DOB / pregnancy_status, and the rule list must be kept
// current by the shop. The seed note is returned by the rules API.
const bcrypt = require('bcryptjs');
const { pool } = require('../db');
const { fail, resolveAuthorizingUser, loadUserAccess, isAdminUser, canUser } = require('./invoiceCalc');

const isSqlite = (process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql';
const CLINICAL_PERMISSION = 'sale-invoice.clinical-override';
const CLINICAL_MODES = ['off', 'warn', 'enforce'];
const SEVERITIES = ['contraindicated', 'major', 'moderate', 'minor'];
const SEED_NOTE = 'Limited local seed of common major interaction pairs only — '
  + 'not a complete clinical database. Absence of a warning does not mean a '
  + 'combination is safe. Review and extend these rules for your formulary.';

function canOverrideClinical(user) {
  if (!user) return false;
  return isAdminUser(user) || canUser(user, CLINICAL_PERMISSION);
}

// ---------------------------------------------------------------- schema
// Column definitions shared by the runtime ensure below, both schema
// files and both migration dialects.
const SETTINGS_COLUMNS = [
  ['clinical_check_mode', "VARCHAR(16) NOT NULL DEFAULT 'off'"],
];
const CUSTOMER_COLUMNS = [
  ['date_of_birth', 'DATE NULL'],
  ['pregnancy_status', "VARCHAR(32) NULL DEFAULT 'unknown'"],
];
const PRODUCT_COLUMNS = [
  ['drug_class', 'VARCHAR(255) NULL'],
  ['pregnancy_warning', 'VARCHAR(255) NULL'],
  ['min_age_years', 'DECIMAL(5,2) NULL'],
  ['max_age_years', 'DECIMAL(5,2) NULL'],
];

// Seeded common major pairs. drug_a/drug_b are canonical (sorted by
// type+name) so the unique key dedupes; types are 'drug' (ingredient) or
// 'class'. Keep this list short and well-established — see SEED_NOTE.
const SEED_RULES = [
  // [a, aType, b, bType, severity, message, recommendation]
  ['aspirin', 'drug', 'warfarin', 'drug', 'major',
    'Warfarin + aspirin greatly increases bleeding risk.',
    'Avoid unless specifically prescribed for dual therapy; monitor INR and bleeding.'],
  ['nsaid', 'class', 'warfarin', 'drug', 'major',
    'Warfarin + NSAID greatly increases bleeding risk.',
    'Use paracetamol instead where possible; if unavoidable, monitor INR and bleeding closely.'],
  ['metronidazole', 'drug', 'warfarin', 'drug', 'major',
    'Metronidazole increases warfarin effect and bleeding risk.',
    'Monitor INR closely during and after the course; dose adjustment may be needed.'],
  ['ciprofloxacin', 'drug', 'warfarin', 'drug', 'major',
    'Ciprofloxacin can increase warfarin effect and bleeding risk.',
    'Monitor INR closely during and after the course.'],
  ['clarithromycin', 'drug', 'simvastatin', 'drug', 'contraindicated',
    'Clarithromycin greatly raises simvastatin levels (rhabdomyolysis risk).',
    'Withhold simvastatin during clarithromycin treatment or choose another antibiotic.'],
  ['clarithromycin', 'drug', 'colchicine', 'drug', 'major',
    'Clarithromycin raises colchicine levels; fatal toxicity has occurred.',
    'Avoid the combination, especially in renal/hepatic impairment.'],
  ['clopidogrel', 'drug', 'omeprazole', 'drug', 'major',
    'Omeprazole reduces clopidogrel activation (reduced antiplatelet effect).',
    'Prefer pantoprazole if a PPI is needed with clopidogrel.'],
  ['methotrexate', 'drug', 'trimethoprim', 'drug', 'contraindicated',
    'Trimethoprim + methotrexate can cause severe bone-marrow suppression.',
    'Avoid the combination; choose another antibiotic.'],
  ['methotrexate', 'drug', 'nsaid', 'class', 'major',
    'NSAIDs reduce methotrexate clearance and increase toxicity.',
    'Avoid NSAIDs with methotrexate, especially high-dose; monitor blood counts.'],
  ['ace inhibitor', 'class', 'arb', 'class', 'major',
    'ACE inhibitor + ARB increases hyperkalaemia, hypotension and renal failure risk.',
    'Dual RAAS blockade is generally avoided; confirm this is intentional and monitored.'],
  ['ace inhibitor', 'class', 'spironolactone', 'drug', 'major',
    'ACE inhibitor + spironolactone can cause dangerous hyperkalaemia.',
    'Check potassium and renal function; confirm monitoring is in place.'],
  ['arb', 'class', 'spironolactone', 'drug', 'major',
    'ARB + spironolactone can cause dangerous hyperkalaemia.',
    'Check potassium and renal function; confirm monitoring is in place.'],
  ['maoi', 'class', 'ssri', 'class', 'contraindicated',
    'SSRI + MAOI can cause potentially fatal serotonin syndrome.',
    'Do not dispense together; a washout period is required between them.'],
  ['ssri', 'class', 'tramadol', 'drug', 'major',
    'SSRI + tramadol increases serotonin syndrome and seizure risk.',
    'Prefer another analgesic; if used, counsel on serotonin syndrome symptoms.'],
  ['benzodiazepine', 'class', 'opioid', 'class', 'major',
    'Benzodiazepine + opioid increases sedation and respiratory depression risk.',
    'Confirm the combination is intentional; use lowest doses and counsel the patient.'],
  ['gabapentinoid', 'class', 'opioid', 'class', 'major',
    'Gabapentinoid + opioid increases sedation and respiratory depression risk.',
    'Confirm the combination is intentional; use lowest doses and counsel the patient.'],
  ['amiodarone', 'drug', 'digoxin', 'drug', 'major',
    'Amiodarone raises digoxin levels (digoxin toxicity risk).',
    'Digoxin dose usually needs halving; monitor levels and pulse.'],
  ['digoxin', 'drug', 'verapamil', 'drug', 'major',
    'Verapamil raises digoxin levels and slows heart rate.',
    'Monitor digoxin level, pulse and ECG; dose reduction may be needed.'],
  ['lithium', 'drug', 'nsaid', 'class', 'major',
    'NSAIDs raise lithium levels (lithium toxicity risk).',
    'Use paracetamol instead where possible; monitor lithium level if combined.'],
  ['lithium', 'drug', 'thiazide diuretic', 'class', 'major',
    'Thiazide diuretics raise lithium levels (lithium toxicity risk).',
    'Monitor lithium level closely if combined.'],
  ['ciprofloxacin', 'drug', 'theophylline', 'drug', 'major',
    'Ciprofloxacin raises theophylline levels (toxicity, seizures).',
    'Avoid or reduce theophylline dose and monitor levels.'],
  ['nitrate', 'class', 'pde5 inhibitor', 'class', 'contraindicated',
    'PDE5 inhibitor + nitrate can cause severe, potentially fatal hypotension.',
    'Do not dispense together.'],
  ['ketoconazole', 'drug', 'simvastatin', 'drug', 'contraindicated',
    'Ketoconazole greatly raises simvastatin levels (rhabdomyolysis risk).',
    'Withhold simvastatin during treatment or choose another antifungal.'],
  ['allopurinol', 'drug', 'azathioprine', 'drug', 'major',
    'Allopurinol greatly increases azathioprine toxicity (bone-marrow suppression).',
    'Azathioprine dose must be reduced substantially; specialist supervision required.'],
  ['carbamazepine', 'drug', 'clarithromycin', 'drug', 'major',
    'Clarithromycin raises carbamazepine levels (toxicity).',
    'Choose another antibiotic or monitor carbamazepine levels closely.'],
];

let schemaReady = null;
// Runtime ensure for DBs the migrator has not touched yet (same pattern as
// loyalty/prescriptions). MUST run outside a transaction: MySQL DDL
// implicit-commits. Callers invoke it before opening their sale tx.
// Seed rules are inserted only when the rules table is newly created here
// (or by the migration on upgrade), so rules an admin deleted stay deleted.
function ensureClinicalSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      const addColumns = async (table, cols) => {
        const [existing] = await pool.query(`SHOW COLUMNS FROM ${table}`);
        const have = new Set(existing.map((c) => c.Field));
        for (const [col, def] of cols) {
          if (!have.has(col)) {
            try { await pool.query(`ALTER TABLE ${table} ADD COLUMN \`${col}\` ${def}`); }
            catch (_) { /* concurrent ensure / restricted ALTER: migrator is the backstop */ }
          }
        }
      };
      await addColumns('settings', SETTINGS_COLUMNS);
      await addColumns('customers', CUSTOMER_COLUMNS);
      await addColumns('products', PRODUCT_COLUMNS);

      let rulesExisted = true;
      try {
        const [t] = await pool.query(
          `SELECT COUNT(*) AS n FROM information_schema.TABLES
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'drug_interaction_rules'`);
        rulesExisted = Number(t[0]?.n || 0) > 0;
      } catch { rulesExisted = true; }

      if (isSqlite) {
        await pool.query(`CREATE TABLE IF NOT EXISTS customer_allergies (
          id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
          customer_id INTEGER NOT NULL,
          allergen VARCHAR(255) NOT NULL,
          allergen_type VARCHAR(32) NOT NULL DEFAULT 'drug',
          severity VARCHAR(32) NOT NULL DEFAULT 'moderate',
          reaction TEXT NULL,
          notes TEXT NULL,
          created_by INTEGER NULL,
          created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT customer_allergies_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
          CONSTRAINT customer_allergies_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        )`);
        await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS customer_allergies_unique ON customer_allergies (customer_id, allergen, allergen_type)');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_customer_allergies_customer ON customer_allergies (customer_id)');
        await pool.query(`CREATE TABLE IF NOT EXISTS drug_interaction_rules (
          id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
          drug_a VARCHAR(255) NOT NULL,
          drug_a_type VARCHAR(16) NOT NULL DEFAULT 'drug',
          drug_b VARCHAR(255) NOT NULL,
          drug_b_type VARCHAR(16) NOT NULL DEFAULT 'drug',
          severity VARCHAR(32) NOT NULL DEFAULT 'major',
          message TEXT NULL,
          recommendation TEXT NULL,
          is_active INTEGER NOT NULL DEFAULT 1,
          source VARCHAR(16) NOT NULL DEFAULT 'custom',
          created_by INTEGER NULL,
          created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT drug_interaction_rules_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        )`);
        await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS drug_interaction_rules_unique ON drug_interaction_rules (drug_a, drug_a_type, drug_b, drug_b_type)');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_drug_interaction_rules_active ON drug_interaction_rules (is_active)');
      } else {
        await pool.query(`CREATE TABLE IF NOT EXISTS customer_allergies (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          customer_id BIGINT UNSIGNED NOT NULL,
          allergen VARCHAR(255) NOT NULL,
          allergen_type VARCHAR(32) NOT NULL DEFAULT 'drug',
          severity VARCHAR(32) NOT NULL DEFAULT 'moderate',
          reaction TEXT NULL,
          notes TEXT NULL,
          created_by BIGINT UNSIGNED NULL,
          created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY customer_allergies_unique (customer_id, allergen, allergen_type),
          KEY idx_customer_allergies_customer (customer_id),
          CONSTRAINT customer_allergies_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
          CONSTRAINT customer_allergies_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
        await pool.query(`CREATE TABLE IF NOT EXISTS drug_interaction_rules (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          drug_a VARCHAR(255) NOT NULL,
          drug_a_type VARCHAR(16) NOT NULL DEFAULT 'drug',
          drug_b VARCHAR(255) NOT NULL,
          drug_b_type VARCHAR(16) NOT NULL DEFAULT 'drug',
          severity VARCHAR(32) NOT NULL DEFAULT 'major',
          message TEXT NULL,
          recommendation TEXT NULL,
          is_active TINYINT(1) NOT NULL DEFAULT 1,
          source VARCHAR(16) NOT NULL DEFAULT 'custom',
          created_by BIGINT UNSIGNED NULL,
          created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY drug_interaction_rules_unique (drug_a, drug_a_type, drug_b, drug_b_type),
          KEY idx_drug_interaction_rules_active (is_active),
          CONSTRAINT drug_interaction_rules_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      }
      if (!rulesExisted) {
        for (const [a, at, b, bt, sev, msg, rec] of SEED_RULES) {
          // eslint-disable-next-line no-await-in-loop
          await pool.query(
            `INSERT IGNORE INTO drug_interaction_rules
               (drug_a, drug_a_type, drug_b, drug_b_type, severity, message, recommendation, is_active, source)
             VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'seed')`,
            [a, at, b, bt, sev, msg, rec]).catch(() => {});
        }
      }
      // Permission + Admin assignment for DBs seeded before gap #6
      // (seed.js is the primary path; this is the runtime backstop).
      try {
        await pool.query(
          "INSERT IGNORE INTO permissions (name, guard_name) VALUES (?, 'sanctum')",
          [CLINICAL_PERMISSION]);
        await pool.query(
          `INSERT IGNORE INTO role_has_permissions (permission_id, role_id)
           SELECT p.id, r.id FROM permissions p, roles r
            WHERE p.name = ? AND p.guard_name = 'sanctum'
              AND r.name = 'Admin' AND r.guard_name = 'sanctum'`,
          [CLINICAL_PERMISSION]);
      } catch { /* permissions tables absent: Admin bypass still applies */ }
    })().catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

// ------------------------------------------------------- normalization
const SYNONYMS = {
  acetaminophen: 'paracetamol',
  adrenaline: 'epinephrine',
  albuterol: 'salbutamol',
  frusemide: 'furosemide',
  lignocaine: 'lidocaine',
  'co-amoxiclav': 'amoxicillin + clavulanate',
  'co amoxiclav': 'amoxicillin + clavulanate',
  'co-trimoxazole': 'trimethoprim + sulfamethoxazole',
  'co trimoxazole': 'trimethoprim + sulfamethoxazole',
  'co-codamol': 'paracetamol + codeine',
  'co-dydramol': 'paracetamol + dihydrocodeine',
  clavulanic: 'clavulanate',
  'clavulanic acid': 'clavulanate',
  'ascorbic acid': 'vitamin c',
  'ferrous sulfate': 'iron',
  'ferrous sulphate': 'iron',
  'ferrous fumarate': 'iron',
  'ferrous gluconate': 'iron',
  'sodium valproate': 'valproate',
  'potassium clavulanate': 'clavulanate',
  'sodium fusidate': 'fusidic acid',
};
const SALT_WORDS = new Set([
  'sodium', 'potassium', 'hydrochloride', 'hcl', 'sulfate', 'sulphate',
  'phosphate', 'mesylate', 'maleate', 'fumarate', 'tartrate', 'besylate',
  'hydrate', 'dihydrate', 'monohydrate', 'trihydrate', 'hemihydrate',
  'succinate', 'acetate', 'valerate', 'propionate', 'butyrate', 'nitrate',
  'bromide', 'chloride', 'lactate', 'gluconate', 'citrate', 'pamoate',
  'disodium', 'dipotassium', 'calcium', 'magnesium', 'zinc', 'acid',
  'carbonate', 'bicarbonate', 'oxide', 'hydroxide', 'stearate', 'benzoate',
  'tosylate', 'decanoate', 'enanthate', 'undecanoate', 'dipropionate',
  'furoate', 'xinafoate', 'orotate', 'aspartate', 'pantothenate',
  'thiosulfate', 'sulfite', 'bisulfite', 'oleate', 'palmitate',
  'anhydrous', 'base', 'er', 'sr', 'xl', 'mr', 'cr', 'la', 'retard',
]);
const FORM_WORDS = new Set([
  'tablet', 'tablets', 'capsule', 'capsules', 'syrup', 'suspension',
  'injection', 'cream', 'ointment', 'drops', 'inhaler', 'solution',
  'powder', 'sachet', 'sachets', 'gel', 'lotion', 'spray', 'patch',
  'suppository', 'pessary', 'lozenge', 'lozenges', 'effervescent',
  'dispersible', 'chewable', 'film', 'coated', 'modified', 'release',
  'extended', 'prolonged', 'sustained', 'controlled', 'enteric', 'oral',
  'topical', 'eye', 'ear', 'nasal', 'vaginal', 'rectal', 'forte', 'plus',
  'extra', 'ds', 'tab', 'cap', 'inj', 'syp', 'susp',
]);

function normalizeTerm(raw) {
  let s = String(raw || '').toLowerCase().trim();
  s = s.replace(/[_-]+/g, ' ').replace(/[^a-z0-9+/%.\s]/g, ' ');
  // Doses: 500mg, 5 mg, 10ml, 0.5%, 100iu, bare strengths, ratios.
  s = s.replace(/\b\d+(?:\.\d+)?\s*(?:mg|mcg|g|ml|l|iu|units?|%)\b/g, ' ');
  s = s.replace(/\b\d+(?:\.\d+)?\b/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  if (SYNONYMS[s]) return SYNONYMS[s];
  const words = s.split(' ').filter(Boolean);
  while (words.length > 1 && (SALT_WORDS.has(words[words.length - 1])
    || FORM_WORDS.has(words[words.length - 1]))) words.pop();
  while (words.length > 1 && FORM_WORDS.has(words[0])) words.shift();
  s = words.join(' ');
  return SYNONYMS[s] || s;
}

// Split a formulation string into normalized ingredient names.
// "Paracetamol 500mg + Caffeine 65mg" -> ['paracetamol', 'caffeine']
// "Amoxicillin/Clavulanate 625mg"     -> ['amoxicillin', 'clavulanate']
function parseIngredients(formulation) {
  const raw = String(formulation || '').trim();
  if (!raw) return [];
  const out = [];
  for (const part of raw.split(/[+,;/&]|\band\b/i)) {
    const norm = normalizeTerm(part);
    if (!norm) continue;
    // Synonym expansion may itself be a combination ("a + b").
    for (const piece of norm.split('+')) {
      const p = piece.trim();
      if (p && !out.includes(p)) out.push(p);
    }
  }
  return out;
}

const CLASS_ALIASES = {
  'ace-inhibitor': 'ace inhibitor', acei: 'ace inhibitor',
  'angiotensin converting enzyme inhibitor': 'ace inhibitor',
  'angiotensin receptor blocker': 'arb',
  'angiotensin ii receptor blocker': 'arb',
  nsaids: 'nsaid', 'non steroidal anti inflammatory': 'nsaid',
  'nonsteroidal anti inflammatory': 'nsaid',
  ssris: 'ssri', 'selective serotonin reuptake inhibitor': 'ssri',
  snris: 'snri', 'serotonin norepinephrine reuptake inhibitor': 'snri',
  maois: 'maoi', 'monoamine oxidase inhibitor': 'maoi',
  tcas: 'tca', 'tricyclic antidepressant': 'tca',
  ppis: 'ppi', 'proton pump inhibitor': 'ppi',
  'beta-blocker': 'beta blocker', 'beta blockers': 'beta blocker',
  'calcium channel blockers': 'calcium channel blocker',
  penicillins: 'penicillin', cephalosporins: 'cephalosporin',
  carbapenems: 'carbapenem', macrolides: 'macrolide',
  fluoroquinolones: 'fluoroquinolone', quinolone: 'fluoroquinolone',
  quinolones: 'fluoroquinolone', tetracyclines: 'tetracycline',
  aminoglycosides: 'aminoglycoside', sulfonamides: 'sulfonamide',
  sulphonamide: 'sulfonamide', opioids: 'opioid',
  benzodiazepines: 'benzodiazepine', statins: 'statin',
  anticoagulants: 'anticoagulant', antiplatelets: 'antiplatelet',
  corticosteroids: 'corticosteroid', steroids: 'corticosteroid',
  antihistamines: 'antihistamine', diuretics: 'diuretic',
  nitrates: 'nitrate', 'pde5 inhibitors': 'pde5 inhibitor',
  'phosphodiesterase 5 inhibitor': 'pde5 inhibitor',
  gabapentinoids: 'gabapentinoid', antiepileptics: 'antiepileptic',
  anticonvulsant: 'antiepileptic', antipsychotics: 'antipsychotic',
  bisphosphonates: 'bisphosphonate', sulfonylureas: 'sulfonylurea',
  'h2 blocker': 'h2 receptor antagonist',
  'h2 receptor blockers': 'h2 receptor antagonist',
};
function normalizeClass(raw) {
  let s = String(raw || '').toLowerCase().trim()
    .replace(/[_]+/g, ' ').replace(/\s+/g, ' ');
  if (CLASS_ALIASES[s]) return CLASS_ALIASES[s];
  s = s.replace(/-/g, ' ').replace(/\s+/g, ' ').trim();
  if (CLASS_ALIASES[s]) return CLASS_ALIASES[s];
  if (s.endsWith('s') && CLASS_ALIASES[s.slice(0, -1)]) return CLASS_ALIASES[s.slice(0, -1)];
  return s;
}
function parseDrugClasses(drugClass) {
  const raw = String(drugClass || '').trim();
  if (!raw) return [];
  const out = [];
  for (const part of raw.split(/[,;/+]|\band\b/i)) {
    const c = normalizeClass(part);
    if (c && !out.includes(c)) out.push(c);
  }
  return out;
}

// Ingredient -> classes. Explicit lists for common generics plus suffix
// rules below; deliberately finite (see header honest-limits note).
const INGREDIENT_CLASSES = {
  amoxicillin: ['penicillin'], ampicillin: ['penicillin'],
  benzylpenicillin: ['penicillin'], phenoxymethylpenicillin: ['penicillin'],
  flucloxacillin: ['penicillin'], cloxacillin: ['penicillin'],
  piperacillin: ['penicillin'], penicillin: ['penicillin'],
  cefalexin: ['cephalosporin'], cefuroxime: ['cephalosporin'],
  cefixime: ['cephalosporin'], ceftriaxone: ['cephalosporin'],
  cefotaxime: ['cephalosporin'], cefpodoxime: ['cephalosporin'],
  cefdinir: ['cephalosporin'], cefadroxil: ['cephalosporin'],
  cefaclor: ['cephalosporin'], ceftazidime: ['cephalosporin'],
  cefepime: ['cephalosporin'], cefazolin: ['cephalosporin'],
  meropenem: ['carbapenem'], imipenem: ['carbapenem'],
  ertapenem: ['carbapenem'], doripenem: ['carbapenem'],
  azithromycin: ['macrolide'], clarithromycin: ['macrolide'],
  erythromycin: ['macrolide'], roxithromycin: ['macrolide'],
  ciprofloxacin: ['fluoroquinolone'], levofloxacin: ['fluoroquinolone'],
  moxifloxacin: ['fluoroquinolone'], ofloxacin: ['fluoroquinolone'],
  norfloxacin: ['fluoroquinolone'], gatifloxacin: ['fluoroquinolone'],
  doxycycline: ['tetracycline'], tetracycline: ['tetracycline'],
  minocycline: ['tetracycline'], tigecycline: ['tetracycline'],
  gentamicin: ['aminoglycoside'], amikacin: ['aminoglycoside'],
  tobramycin: ['aminoglycoside'], streptomycin: ['aminoglycoside'],
  sulfamethoxazole: ['sulfonamide'], sulfadiazine: ['sulfonamide'],
  ibuprofen: ['nsaid'], diclofenac: ['nsaid'], naproxen: ['nsaid'],
  ketorolac: ['nsaid'], meloxicam: ['nsaid'], piroxicam: ['nsaid'],
  celecoxib: ['nsaid'], etoricoxib: ['nsaid'], indomethacin: ['nsaid'],
  ketoprofen: ['nsaid'], aceclofenac: ['nsaid'], mefenamic: ['nsaid'],
  'mefenamic acid': ['nsaid'], aspirin: ['nsaid', 'antiplatelet'],
  morphine: ['opioid'], codeine: ['opioid'], tramadol: ['opioid'],
  oxycodone: ['opioid'], hydrocodone: ['opioid'], fentanyl: ['opioid'],
  pethidine: ['opioid'], dihydrocodeine: ['opioid'], methadone: ['opioid'],
  buprenorphine: ['opioid'], pentazocine: ['opioid'], nalbuphine: ['opioid'],
  diazepam: ['benzodiazepine'], alprazolam: ['benzodiazepine'],
  clonazepam: ['benzodiazepine'], lorazepam: ['benzodiazepine'],
  bromazepam: ['benzodiazepine'], midazolam: ['benzodiazepine'],
  chlordiazepoxide: ['benzodiazepine'], nitrazepam: ['benzodiazepine'],
  fluoxetine: ['ssri'], sertraline: ['ssri'], paroxetine: ['ssri'],
  citalopram: ['ssri'], escitalopram: ['ssri'], fluvoxamine: ['ssri'],
  venlafaxine: ['snri'], duloxetine: ['snri'], desvenlafaxine: ['snri'],
  amitriptyline: ['tca'], imipramine: ['tca'], clomipramine: ['tca'],
  nortriptyline: ['tca'], dosulepin: ['tca'],
  phenelzine: ['maoi'], tranylcypromine: ['maoi'], moclobemide: ['maoi'],
  selegiline: ['maoi'],
  atorvastatin: ['statin'], simvastatin: ['statin'],
  rosuvastatin: ['statin'], pravastatin: ['statin'], lovastatin: ['statin'],
  enalapril: ['ace inhibitor'], lisinopril: ['ace inhibitor'],
  ramipril: ['ace inhibitor'], captopril: ['ace inhibitor'],
  perindopril: ['ace inhibitor'], benazepril: ['ace inhibitor'],
  fosinopril: ['ace inhibitor'], quinapril: ['ace inhibitor'],
  losartan: ['arb'], valsartan: ['arb'], irbesartan: ['arb'],
  candesartan: ['arb'], olmesartan: ['arb'], telmisartan: ['arb'],
  atenolol: ['beta blocker'], metoprolol: ['beta blocker'],
  bisoprolol: ['beta blocker'], propranolol: ['beta blocker'],
  carvedilol: ['beta blocker'], nebivolol: ['beta blocker'],
  labetalol: ['beta blocker'], sotalol: ['beta blocker'],
  amlodipine: ['calcium channel blocker'],
  nifedipine: ['calcium channel blocker'],
  verapamil: ['calcium channel blocker'],
  diltiazem: ['calcium channel blocker'],
  felodipine: ['calcium channel blocker'],
  lercanidipine: ['calcium channel blocker'],
  hydrochlorothiazide: ['thiazide diuretic', 'diuretic'],
  chlorthalidone: ['thiazide diuretic', 'diuretic'],
  indapamide: ['thiazide diuretic', 'diuretic'],
  bendroflumethiazide: ['thiazide diuretic', 'diuretic'],
  furosemide: ['loop diuretic', 'diuretic'],
  bumetanide: ['loop diuretic', 'diuretic'],
  torsemide: ['loop diuretic', 'diuretic'],
  spironolactone: ['potassium sparing diuretic', 'diuretic'],
  eplerenone: ['potassium sparing diuretic', 'diuretic'],
  amiloride: ['potassium sparing diuretic', 'diuretic'],
  warfarin: ['anticoagulant'], apixaban: ['anticoagulant'],
  rivaroxaban: ['anticoagulant'], dabigatran: ['anticoagulant'],
  edoxaban: ['anticoagulant'], heparin: ['anticoagulant'],
  enoxaparin: ['anticoagulant'],
  clopidogrel: ['antiplatelet'], ticagrelor: ['antiplatelet'],
  prasugrel: ['antiplatelet'], dipyridamole: ['antiplatelet'],
  omeprazole: ['ppi'], esomeprazole: ['ppi'], pantoprazole: ['ppi'],
  lansoprazole: ['ppi'], rabeprazole: ['ppi'], dexlansoprazole: ['ppi'],
  famotidine: ['h2 receptor antagonist'],
  ranitidine: ['h2 receptor antagonist'],
  cimetidine: ['h2 receptor antagonist'],
  glyceryl: ['nitrate'], 'glyceryl trinitrate': ['nitrate'],
  nitroglycerin: ['nitrate'], isosorbide: ['nitrate'],
  sildenafil: ['pde5 inhibitor'], tadalafil: ['pde5 inhibitor'],
  vardenafil: ['pde5 inhibitor'],
  gabapentin: ['gabapentinoid'], pregabalin: ['gabapentinoid'],
  valproate: ['antiepileptic'],
  carbamazepine: ['antiepileptic'], phenytoin: ['antiepileptic'],
  levetiracetam: ['antiepileptic'], lamotrigine: ['antiepileptic'],
  topiramate: ['antiepileptic'],
  prednisolone: ['corticosteroid'], prednisone: ['corticosteroid'],
  dexamethasone: ['corticosteroid'], hydrocortisone: ['corticosteroid'],
  methylprednisolone: ['corticosteroid'], betamethasone: ['corticosteroid'],
  triamcinolone: ['corticosteroid'], deflazacort: ['corticosteroid'],
  cetirizine: ['antihistamine'], levocetirizine: ['antihistamine'],
  loratadine: ['antihistamine'], desloratadine: ['antihistamine'],
  fexofenadine: ['antihistamine'], chlorphenamine: ['antihistamine'],
  promethazine: ['antihistamine'], diphenhydramine: ['antihistamine'],
  hydroxyzine: ['antihistamine'],
  glibenclamide: ['sulfonylurea'], gliclazide: ['sulfonylurea'],
  glimepiride: ['sulfonylurea'], glipizide: ['sulfonylurea'],
  alendronate: ['bisphosphonate'], risedronate: ['bisphosphonate'],
  zoledronate: ['bisphosphonate'], ibandronate: ['bisphosphonate'],
  haloperidol: ['antipsychotic'], risperidone: ['antipsychotic'],
  olanzapine: ['antipsychotic'], quetiapine: ['antipsychotic'],
  chlorpromazine: ['antipsychotic'], aripiprazole: ['antipsychotic'],
  clozapine: ['antipsychotic'],
  ketoconazole: ['azole antifungal'], fluconazole: ['azole antifungal'],
  itraconazole: ['azole antifungal'], voriconazole: ['azole antifungal'],
  clotrimazole: ['azole antifungal'], miconazole: ['azole antifungal'],
};
const CLASS_SUFFIX_RULES = [
  [/cillin$/, 'penicillin'], [/^cef/, 'cephalosporin'],
  [/penem$/, 'carbapenem'], [/floxacin$/, 'fluoroquinolone'],
  [/cycline$/, 'tetracycline'], [/prazole$/, 'ppi'],
  [/sartan$/, 'arb'], [/pril$/, 'ace inhibitor'],
  [/statin$/, 'statin'], [/olol$/, 'beta blocker'],
  [/dipine$/, 'calcium channel blocker'], [/azepam$/, 'benzodiazepine'],
  [/azolam$/, 'benzodiazepine'], [/triptyline$/, 'tca'],
  [/dronate$/, 'bisphosphonate'],
];
// Umbrella classes added on top of specific ones (cross-reactivity).
const CLASS_UMBRELLAS = {
  penicillin: ['beta lactam'], cephalosporin: ['beta lactam'],
  carbapenem: ['beta lactam'],
  'thiazide diuretic': ['diuretic'], 'loop diuretic': ['diuretic'],
  'potassium sparing diuretic': ['diuretic'],
};
function classesForIngredient(ingredient) {
  const out = new Set(INGREDIENT_CLASSES[ingredient] || []);
  for (const [re, cls] of CLASS_SUFFIX_RULES) {
    if (re.test(ingredient)) out.add(cls);
  }
  for (const cls of [...out]) {
    for (const umb of CLASS_UMBRELLAS[cls] || []) out.add(umb);
  }
  return [...out];
}
// Cross-reactivity groups: allergy to one member warns on the others.
const CROSS_REACTIVITY = [
  { group: 'beta lactam', members: ['penicillin', 'cephalosporin', 'carbapenem'] },
  { group: 'nsaid', members: ['nsaid'] },
];
function crossGroupOf(cls) {
  return CROSS_REACTIVITY.find((g) => g.members.includes(cls)) || null;
}

// Known ingredients scanned in the product NAME when formulation is blank
// (many shop products carry the generic only in the name).
const KNOWN_INGREDIENTS = Object.keys(INGREDIENT_CLASSES)
  .filter((k) => !/\d$/.test(k))
  .concat(['paracetamol', 'metformin', 'methotrexate', 'digoxin', 'lithium',
    'theophylline', 'amiodarone', 'allopurinol', 'azathioprine', 'colchicine',
    'isotretinoin', 'thalidomide', 'misoprostol', 'trimethoprim',
    'metronidazole', 'salbutamol', 'montelukast', 'domperidone',
    'metoclopramide', 'ondansetron', 'loperamide', 'hyoscine', 'drotaverine']);

function productProfile(product) {
  let ingredients = parseIngredients(product.formulation);
  if (!ingredients.length) {
    const nameNorm = ` ${normalizeTerm(product.name)} `;
    ingredients = KNOWN_INGREDIENTS.filter((ing) => nameNorm.includes(` ${ing} `)
      || nameNorm.includes(` ${ing}+`) || nameNorm.startsWith(` ${ing} `));
  }
  const classes = new Set(parseDrugClasses(product.drug_class));
  for (const ing of ingredients) {
    for (const cls of classesForIngredient(ing)) classes.add(cls);
  }
  for (const cls of [...classes]) {
    for (const umb of CLASS_UMBRELLAS[cls] || []) classes.add(umb);
  }
  return {
    id: Number(product.id),
    name: product.name,
    ingredients,
    classes: [...classes],
    pregnancy_warning: product.pregnancy_warning ?? null,
    min_age_years: product.min_age_years ?? null,
    max_age_years: product.max_age_years ?? null,
  };
}

// ------------------------------------------------------------- findings
const SEVERITY_RANK = { contraindicated: 0, major: 1, moderate: 2, minor: 3 };
function finding(type, severity, message, recommendation, products, extra = {}) {
  return {
    type,
    severity: SEVERITIES.includes(severity) ? severity : 'moderate',
    message,
    recommendation: recommendation || 'Confirm with the prescriber/pharmacist before dispensing.',
    products: products.map((p) => ({ id: p.id, name: p.name })),
    ...extra,
  };
}

function allergyFindings(profiles, allergies) {
  const out = [];
  for (const allergy of allergies) {
    const type = String(allergy.allergen_type || 'drug').toLowerCase();
    const rawAllergen = String(allergy.allergen || '').trim();
    if (!rawAllergen) continue;
    const mild = String(allergy.severity || '').toLowerCase() === 'mild';
    const directSeverity = mild ? 'major' : 'contraindicated';
    const reaction = allergy.reaction ? ` Recorded reaction: ${allergy.reaction}.` : '';
    for (const p of profiles) {
      if (type === 'class') {
        const cls = normalizeClass(rawAllergen);
        if (p.classes.includes(cls)) {
          out.push(finding('allergy', directSeverity,
            `${p.name} is a ${cls} — the customer has a recorded ${rawAllergen} allergy.${reaction}`,
            'Do not dispense unless the allergy record is wrong; choose an alternative class.',
            [p], { allergen: rawAllergen, allergen_type: type }));
        } else {
          const group = crossGroupOf(cls);
          const hit = group && p.classes.find((c) => group.members.includes(c));
          if (hit) {
            out.push(finding('allergy_cross_reactivity', 'major',
              `${p.name} (${hit}) may cross-react with the customer's recorded ${rawAllergen} allergy (${group.group} group).${reaction}`,
              'Check the allergy history carefully; cross-reactivity is uncommon but can be severe.',
              [p], { allergen: rawAllergen, allergen_type: type }));
          }
        }
      } else if (type === 'other') {
        const term = normalizeTerm(rawAllergen);
        if (term && (p.ingredients.includes(term)
          || normalizeTerm(p.name).split(' ').includes(term))) {
          out.push(finding('allergy', 'major',
            `${p.name} may contain ${rawAllergen} — the customer has a recorded allergy.${reaction}`,
            'Check the full excipient list before dispensing.',
            [p], { allergen: rawAllergen, allergen_type: type }));
        }
      } else { // drug (ingredient)
        const ing = normalizeTerm(rawAllergen);
        if (!ing) continue;
        if (p.ingredients.includes(ing)) {
          out.push(finding('allergy', directSeverity,
            `${p.name} contains ${ing} — the customer has a recorded ${rawAllergen} allergy.${reaction}`,
            'Do not dispense unless the allergy record is wrong; choose an alternative.',
            [p], { allergen: rawAllergen, allergen_type: type }));
          continue;
        }
        const allergenClasses = classesForIngredient(ing);
        const sameClass = allergenClasses.find((c) => c !== 'beta lactam' && p.classes.includes(c));
        if (sameClass) {
          out.push(finding('allergy', directSeverity,
            `${p.name} is a ${sameClass} like ${rawAllergen} — the customer has a recorded ${rawAllergen} allergy.${reaction}`,
            'Do not dispense unless the allergy record is wrong; choose an alternative class.',
            [p], { allergen: rawAllergen, allergen_type: type }));
          continue;
        }
        const group = allergenClasses.map(crossGroupOf).find(Boolean);
        const hit = group && p.classes.find((c) => group.members.includes(c));
        if (hit) {
          out.push(finding('allergy_cross_reactivity', 'major',
            `${p.name} (${hit}) may cross-react with the customer's recorded ${rawAllergen} allergy (${group.group} group).${reaction}`,
            'Check the allergy history carefully; cross-reactivity is uncommon but can be severe.',
            [p], { allergen: rawAllergen, allergen_type: type }));
        }
      }
    }
  }
  return out;
}

function ruleSideMatches(profile, term, type) {
  if (type === 'class') return profile.classes.includes(normalizeClass(term));
  return profile.ingredients.includes(normalizeTerm(term));
}
function interactionFindings(profiles, rules) {
  const out = [];
  const seen = new Set();
  const ordered = [...rules].sort(
    (x, y) => (SEVERITY_RANK[x.severity] ?? 2) - (SEVERITY_RANK[y.severity] ?? 2));
  for (const rule of ordered) {
    if (Number(rule.is_active ?? 1) !== 1) continue;
    const aType = String(rule.drug_a_type || 'drug').toLowerCase();
    const bType = String(rule.drug_b_type || 'drug').toLowerCase();
    const push = (prods) => {
      // One interaction finding per product pair: overlapping rules
      // (warfarin+aspirin and warfarin+NSAID) must not double-report.
      const key = prods.map((p) => p.id).sort().join('-');
      if (seen.has(key)) return;
      seen.add(key);
      out.push(finding('interaction', rule.severity,
        rule.message || `${rule.drug_a} + ${rule.drug_b} interaction.`,
        rule.recommendation || 'Confirm the combination is intentional and monitored.',
        prods, { rule_id: Number(rule.id), drug_a: rule.drug_a, drug_b: rule.drug_b }));
    };
    for (let i = 0; i < profiles.length; i++) {
      for (let j = 0; j < profiles.length; j++) {
        if (i === j) continue;
        if (ruleSideMatches(profiles[i], rule.drug_a, aType)
          && ruleSideMatches(profiles[j], rule.drug_b, bType)) {
          push([profiles[i], profiles[j]]);
        }
      }
      // Within one combination product (drug + drug only).
      const p = profiles[i];
      if (aType === 'drug' && bType === 'drug'
        && normalizeTerm(rule.drug_a) !== normalizeTerm(rule.drug_b)
        && ruleSideMatches(p, rule.drug_a, aType)
        && ruleSideMatches(p, rule.drug_b, bType)) {
        push([p]);
      }
    }
  }
  return out;
}

const DUPLICATE_CLASSES = new Set([
  'nsaid', 'opioid', 'benzodiazepine', 'ssri', 'snri', 'tca', 'statin',
  'ace inhibitor', 'arb', 'beta blocker', 'calcium channel blocker', 'ppi',
  'macrolide', 'fluoroquinolone', 'tetracycline', 'penicillin',
  'cephalosporin', 'carbapenem', 'aminoglycoside', 'anticoagulant',
  'antiplatelet', 'gabapentinoid', 'corticosteroid', 'antihistamine',
  'sulfonylurea', 'bisphosphonate', 'antipsychotic', 'antiepileptic',
  'azole antifungal', 'nitrate', 'pde5 inhibitor', 'thiazide diuretic',
  'loop diuretic',
]);
function duplicateFindings(profiles) {
  const out = [];
  for (let i = 0; i < profiles.length; i++) {
    for (let j = i + 1; j < profiles.length; j++) {
      const a = profiles[i]; const b = profiles[j];
      const sharedIng = a.ingredients.filter((x) => b.ingredients.includes(x));
      if (sharedIng.length) {
        out.push(finding('duplicate_therapy', 'major',
          `${a.name} and ${b.name} both contain ${sharedIng.join(', ')} — duplicate therapy / overdose risk.`,
          'Dispense only one product containing this ingredient, or confirm the total daily dose is safe.',
          [a, b], { ingredients: sharedIng }));
        continue;
      }
      const sharedCls = a.classes.filter((c) => DUPLICATE_CLASSES.has(c) && b.classes.includes(c));
      if (sharedCls.length) {
        out.push(finding('duplicate_therapy', 'moderate',
          `${a.name} and ${b.name} are both ${sharedCls[0]} medicines — possible duplicate therapy.`,
          'Confirm both are intended; duplicate class therapy is rarely needed.',
          [a, b], { drug_class: sharedCls[0] }));
      }
    }
  }
  return out;
}

// Inferred pregnancy risk by ingredient/class (field on the product wins
// when stricter). Finite list — see header honest-limits note.
const PREGNANCY_RISK = [
  { severity: 'contraindicated', classes: ['ace inhibitor', 'arb', 'statin'],
    ingredients: ['warfarin', 'methotrexate', 'valproate', 'isotretinoin',
      'thalidomide', 'misoprostol', 'carbamazepine', 'phenytoin'],
    note: 'known to harm the unborn baby' },
  { severity: 'major', classes: ['tetracycline', 'fluoroquinolone', 'nsaid', 'sulfonamide'],
    ingredients: ['trimethoprim', 'fluconazole', 'ketoconazole'],
    note: 'generally avoided in pregnancy' },
  { severity: 'moderate', classes: ['benzodiazepine', 'opioid', 'ssri', 'snri'],
    ingredients: ['codeine', 'tramadol'],
    note: 'use in pregnancy needs prescriber review' },
];
function pregnancyFindings(profiles, pregnant, breastfeeding) {
  if (!pregnant && !breastfeeding) return [];
  const out = [];
  for (const p of profiles) {
    let severity = null;
    let note = null;
    const field = String(p.pregnancy_warning ?? '').trim().toLowerCase();
    if (field && !['none', 'no', 'safe', '0', 'false'].includes(field)) {
      if (['contraindicated', 'avoid', 'do not use', 'teratogenic'].includes(field)) {
        severity = 'contraindicated'; note = 'marked contraindicated in pregnancy on the product record';
      } else if (['caution', 'warning', 'warn', 'major', '1', 'true', 'yes'].includes(field)) {
        severity = 'major'; note = 'carries a pregnancy warning on the product record';
      } else {
        severity = 'major'; note = `pregnancy warning on product record: ${p.pregnancy_warning}`;
      }
    }
    for (const risk of PREGNANCY_RISK) {
      const hit = risk.ingredients.some((i) => p.ingredients.includes(i))
        || risk.classes.some((c) => p.classes.includes(c));
      if (hit && (!severity || SEVERITY_RANK[risk.severity] < SEVERITY_RANK[severity])) {
        severity = risk.severity; note = risk.note;
      }
    }
    if (!severity) continue;
    if (pregnant) {
      out.push(finding('pregnancy', severity,
        `${p.name} — ${note}, and the patient is recorded as pregnant.`,
        'Confirm with the prescriber before dispensing; choose a pregnancy-safe alternative where possible.',
        [p]));
    } else if (severity === 'contraindicated' || severity === 'major') {
      out.push(finding('breastfeeding', 'moderate',
        `${p.name} — ${note}, and the patient is recorded as breastfeeding.`,
        'Check compatibility with breastfeeding before dispensing.',
        [p]));
    }
  }
  return out;
}

const AGE_RISK = [
  { ingredients: ['aspirin'], minAge: 16, severity: 'major',
    note: 'aspirin is avoided under 16 years (Reye syndrome risk)' },
  { ingredients: ['codeine', 'tramadol'], minAge: 12, severity: 'contraindicated',
    note: 'codeine/tramadol are contraindicated under 12 years' },
  { ingredients: ['tetracycline', 'minocycline', 'tigecycline'], minAge: 8, severity: 'major',
    note: 'tetracyclines are generally avoided under 8 years (teeth/bone effects)' },
  { ingredients: ['promethazine'], minAge: 2, severity: 'major',
    note: 'promethazine is avoided under 2 years' },
  { classes: ['fluoroquinolone'], minAge: 18, severity: 'moderate',
    note: 'fluoroquinolones are generally avoided under 18 years' },
];
function ageFindings(profiles, ageYears) {
  if (ageYears === null || ageYears === undefined || !Number.isFinite(ageYears)) return [];
  const ageLabel = ageYears < 2
    ? `${Math.round(ageYears * 12)} months` : `${Math.floor(ageYears)} years`;
  const out = [];
  for (const p of profiles) {
    let best = null;
    const consider = (severity, message, recommendation) => {
      if (!best || SEVERITY_RANK[severity] < SEVERITY_RANK[best.severity]) {
        best = finding('age_contraindication', severity, message, recommendation, [p],
          { patient_age_years: Math.round(ageYears * 100) / 100 });
      }
    };
    const min = p.min_age_years === null || p.min_age_years === '' ? null : Number(p.min_age_years);
    const max = p.max_age_years === null || p.max_age_years === '' ? null : Number(p.max_age_years);
    if (min !== null && Number.isFinite(min) && ageYears < min) {
      consider('major',
        `${p.name} is not recommended below ${min} years — patient age is ${ageLabel}.`,
        'Confirm the prescriber intends this for the patient\'s age, or choose an age-appropriate alternative.');
    }
    if (max !== null && Number.isFinite(max) && ageYears > max) {
      consider('moderate',
        `${p.name} is not recommended above ${max} years — patient age is ${ageLabel}.`,
        'Confirm the prescriber intends this for the patient\'s age.');
    }
    for (const risk of AGE_RISK) {
      const hit = (risk.ingredients || []).some((i) => p.ingredients.includes(i))
        || (risk.classes || []).some((c) => p.classes.includes(c));
      if (hit && ageYears < risk.minAge) {
        consider(risk.severity,
          `${p.name}: ${risk.note} — patient age is ${ageLabel}.`,
          'Confirm with the prescriber before dispensing to a child of this age.');
      }
    }
    if (best) out.push(best);
  }
  return out;
}

function computeFindings({ profiles, allergies = [], rules = [], pregnant = false, breastfeeding = false, ageYears = null }) {
  const findings = [
    ...allergyFindings(profiles, allergies),
    ...interactionFindings(profiles, rules),
    ...duplicateFindings(profiles),
    ...pregnancyFindings(profiles, pregnant, breastfeeding),
    ...ageFindings(profiles, ageYears),
  ];
  findings.sort((x, y) => SEVERITY_RANK[x.severity] - SEVERITY_RANK[y.severity]);
  return findings;
}

// ---------------------------------------------------------- sale check
const truthy = (v) => v === true || v === 'true' || v === 1 || v === '1';
const hasValue = (v) => v !== undefined && v !== null && String(v).trim() !== '';

function ageFromDob(dob, onDate) {
  const d = String(dob || '').slice(0, 10);
  const m = d.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const birth = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const on = onDate ? Date.parse(`${String(onDate).slice(0, 10)}T00:00:00Z`) : Date.now();
  if (!Number.isFinite(on) || on < birth) return null;
  return (on - birth) / (365.2425 * 24 * 3600 * 1000);
}

// Manager PIN: operator_pins row (module sale_invoice / all) owned by a
// user who is Admin or holds the clinical-override permission. Mirrors
// rxValidation.resolvePinAuthorizer.
async function resolvePinAuthorizer(conn, pin) {
  const value = String(pin || '').trim();
  if (!/^\d{4}$/.test(value)) return null;
  let rows;
  try {
    [rows] = await conn.query(
      `SELECT owner_type, owner_id, pin_hash FROM operator_pins
        WHERE module IN ('sale_invoice', 'all')`);
  } catch { return null; }
  for (const row of rows) {
    // eslint-disable-next-line no-await-in-loop
    if (!(await bcrypt.compare(value, row.pin_hash))) continue;
    let userId = null;
    if (row.owner_type === 'user') userId = Number(row.owner_id);
    else if (row.owner_type === 'employee') {
      const [emp] = await conn.query('SELECT user_id FROM employees WHERE id = ? LIMIT 1', [row.owner_id]);
      userId = emp[0]?.user_id ? Number(emp[0].user_id) : null;
    }
    if (!userId) continue;
    const [urows] = await conn.query(
      'SELECT id, name, email, status FROM users WHERE id = ? LIMIT 1', [userId]);
    const u = urows[0];
    if (!u || (u.status || 'active') !== 'active') continue;
    const full = await loadUserAccess(u.id, u);
    if (canOverrideClinical(full)) return full;
  }
  return null;
}

// Validate one sale payload. Returns null (off / no findings), or
// { warning:true, mode, message, findings, via } in warn mode, or
// { override:true, authorizingUser, reason, findings, via } when a
// manager override was used (caller MUST audit it in-tx).
// Throws fail(422/403) in enforce mode otherwise. Product/customer data
// always comes from the DB, never the client; only patient_age_years /
// is_pregnant may come from the payload (counter-entered patient facts
// for walk-ins), falling back to the customer's DOB / pregnancy_status.
async function validateClinicalChecks(conn, { data, user, via = 'sale' }) {
  const [setRows] = await conn.query(
    'SELECT clinical_check_mode FROM settings WHERE id = 1 LIMIT 1').catch(() => [[]]);
  const mode = CLINICAL_MODES.includes(String(setRows[0]?.clinical_check_mode || 'off').toLowerCase())
    ? String(setRows[0]?.clinical_check_mode || 'off').toLowerCase() : 'off';
  if (mode === 'off') return null;

  const items = Array.isArray(data.items) ? data.items : [];
  const productIds = [...new Set(items.map((i) => Number(i?.product_id)).filter(Boolean))];
  if (!productIds.length) return null;
  const [prodRows] = await conn.query(
    `SELECT id, name, formulation, drug_class, pregnancy_warning, min_age_years, max_age_years
       FROM products WHERE id IN (${productIds.map(() => '?').join(',')})`, productIds);
  if (!prodRows.length) return null;
  const byId = new Map(prodRows.map((p) => [Number(p.id), p]));
  const profiles = productIds.filter((id) => byId.has(id)).map((id) => productProfile(byId.get(id)));

  let customer = null;
  if (data.customer_id) {
    const [rows] = await conn.query(
      'SELECT id, name, date_of_birth, pregnancy_status FROM customers WHERE id = ? LIMIT 1',
      [data.customer_id]).catch(() => [[]]);
    customer = rows[0] || null;
  }
  let allergies = [];
  if (customer) {
    const [rows] = await conn.query(
      'SELECT * FROM customer_allergies WHERE customer_id = ? ORDER BY id', [customer.id]);
    allergies = rows;
  }
  const [rules] = await conn.query(
    'SELECT * FROM drug_interaction_rules WHERE is_active = 1 ORDER BY id');

  let ageYears = null;
  if (hasValue(data.patient_age_years)) {
    const n = Number(data.patient_age_years);
    if (!Number.isFinite(n) || n < 0 || n > 150) {
      fail(422, {
        message: 'The patient_age_years must be a number between 0 and 150.',
        errors: { patient_age_years: ['The patient_age_years must be a number between 0 and 150.'] },
      });
    }
    ageYears = n;
  } else if (customer?.date_of_birth) {
    ageYears = ageFromDob(customer.date_of_birth, data.date);
  }
  let pregnant;
  let breastfeeding = false;
  if (data.is_pregnant !== undefined && data.is_pregnant !== null && data.is_pregnant !== '') {
    pregnant = truthy(data.is_pregnant)
      || ['pregnant', 'yes'].includes(String(data.is_pregnant).toLowerCase());
  } else {
    const status = String(customer?.pregnancy_status || '').toLowerCase();
    pregnant = status === 'pregnant';
    breastfeeding = status === 'breastfeeding';
  }

  const findings = computeFindings({
    profiles, allergies, rules, pregnant, breastfeeding, ageYears,
  });
  if (!findings.length) return null;

  const worst = findings[0].severity;
  const message = `Clinical check: ${findings.length} finding${findings.length === 1 ? '' : 's'} `
    + `(most severe: ${worst}). ${findings[0].message}`;
  if (mode === 'warn') {
    return { warning: true, mode, message, findings, via };
  }

  const body = {
    message,
    requires_clinical_override: true,
    clinical_findings: findings,
    errors: { clinical: [message] },
  };
  if (!truthy(data.clinical_override)) fail(422, body);

  const reason = String(data.clinical_override_reason || '').trim();
  if (reason.length < 3) {
    fail(422, {
      ...body,
      message: `${message} A manager override reason is required.`,
      errors: { clinical_override_reason: ['An override reason (at least 3 characters) is required.'] },
    });
  }
  let authorizingUser = await resolvePinAuthorizer(
    conn, data.clinical_override_pin || data.operator_pin);
  if (!authorizingUser) {
    authorizingUser = await resolveAuthorizingUser(user, data, CLINICAL_PERMISSION);
  }
  if (!canOverrideClinical(authorizingUser)) {
    fail(403, {
      message: 'You do not have permission to override clinical checks. '
        + 'A manager PIN or supervisor password is required.',
      requires_clinical_override: true,
      clinical_findings: findings,
      errors: { clinical_override: ['User does not have permission to authorize clinical overrides.'] },
    });
  }
  return {
    override: true,
    authorizingUser: { id: authorizingUser.id, name: authorizingUser.name || null },
    reason,
    findings,
    via,
  };
}

module.exports = {
  ensureClinicalSchema,
  validateClinicalChecks,
  computeFindings,
  productProfile,
  parseIngredients,
  parseDrugClasses,
  normalizeTerm,
  normalizeClass,
  classesForIngredient,
  canOverrideClinical,
  CLINICAL_PERMISSION,
  CLINICAL_MODES,
  SEVERITIES,
  SEED_RULES,
  SEED_NOTE,
};
