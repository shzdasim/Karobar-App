-- Clinical checks (gap #6, 2026-12-14): settings.clinical_check_mode
-- (off default / warn / enforce), customer DOB + pregnancy_status,
-- product drug_class / pregnancy_warning / min-max age, customer
-- allergies, and editable drug interaction rules seeded with a LIMITED
-- list of common major pairs (not a complete clinical database; absence
-- of a warning does not mean a combination is safe).
-- Idempotent: duplicate-column/table/key errors are ignored by migrate.js.
ALTER TABLE settings ADD COLUMN clinical_check_mode VARCHAR(16) NOT NULL DEFAULT 'off';
ALTER TABLE customers ADD COLUMN date_of_birth DATE NULL;
ALTER TABLE customers ADD COLUMN pregnancy_status VARCHAR(32) NULL DEFAULT 'unknown';
ALTER TABLE products ADD COLUMN drug_class VARCHAR(255) NULL;
ALTER TABLE products ADD COLUMN pregnancy_warning VARCHAR(255) NULL;
ALTER TABLE products ADD COLUMN min_age_years DECIMAL(5,2) NULL;
ALTER TABLE products ADD COLUMN max_age_years DECIMAL(5,2) NULL;
CREATE TABLE IF NOT EXISTS customer_allergies (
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS drug_interaction_rules (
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
INSERT IGNORE INTO drug_interaction_rules (drug_a, drug_a_type, drug_b, drug_b_type, severity, message, recommendation, is_active, source) VALUES ('aspirin', 'drug', 'warfarin', 'drug', 'major', 'Warfarin + aspirin greatly increases bleeding risk.', 'Avoid unless specifically prescribed for dual therapy; monitor INR and bleeding.', 1, 'seed');
INSERT IGNORE INTO drug_interaction_rules (drug_a, drug_a_type, drug_b, drug_b_type, severity, message, recommendation, is_active, source) VALUES ('nsaid', 'class', 'warfarin', 'drug', 'major', 'Warfarin + NSAID greatly increases bleeding risk.', 'Use paracetamol instead where possible; if unavoidable, monitor INR and bleeding closely.', 1, 'seed');
INSERT IGNORE INTO drug_interaction_rules (drug_a, drug_a_type, drug_b, drug_b_type, severity, message, recommendation, is_active, source) VALUES ('metronidazole', 'drug', 'warfarin', 'drug', 'major', 'Metronidazole increases warfarin effect and bleeding risk.', 'Monitor INR closely during and after the course; dose adjustment may be needed.', 1, 'seed');
INSERT IGNORE INTO drug_interaction_rules (drug_a, drug_a_type, drug_b, drug_b_type, severity, message, recommendation, is_active, source) VALUES ('ciprofloxacin', 'drug', 'warfarin', 'drug', 'major', 'Ciprofloxacin can increase warfarin effect and bleeding risk.', 'Monitor INR closely during and after the course.', 1, 'seed');
INSERT IGNORE INTO drug_interaction_rules (drug_a, drug_a_type, drug_b, drug_b_type, severity, message, recommendation, is_active, source) VALUES ('clarithromycin', 'drug', 'simvastatin', 'drug', 'contraindicated', 'Clarithromycin greatly raises simvastatin levels (rhabdomyolysis risk).', 'Withhold simvastatin during clarithromycin treatment or choose another antibiotic.', 1, 'seed');
INSERT IGNORE INTO drug_interaction_rules (drug_a, drug_a_type, drug_b, drug_b_type, severity, message, recommendation, is_active, source) VALUES ('clarithromycin', 'drug', 'colchicine', 'drug', 'major', 'Clarithromycin raises colchicine levels; fatal toxicity has occurred.', 'Avoid the combination, especially in renal/hepatic impairment.', 1, 'seed');
INSERT IGNORE INTO drug_interaction_rules (drug_a, drug_a_type, drug_b, drug_b_type, severity, message, recommendation, is_active, source) VALUES ('clopidogrel', 'drug', 'omeprazole', 'drug', 'major', 'Omeprazole reduces clopidogrel activation (reduced antiplatelet effect).', 'Prefer pantoprazole if a PPI is needed with clopidogrel.', 1, 'seed');
INSERT IGNORE INTO drug_interaction_rules (drug_a, drug_a_type, drug_b, drug_b_type, severity, message, recommendation, is_active, source) VALUES ('methotrexate', 'drug', 'trimethoprim', 'drug', 'contraindicated', 'Trimethoprim + methotrexate can cause severe bone-marrow suppression.', 'Avoid the combination; choose another antibiotic.', 1, 'seed');
INSERT IGNORE INTO drug_interaction_rules (drug_a, drug_a_type, drug_b, drug_b_type, severity, message, recommendation, is_active, source) VALUES ('methotrexate', 'drug', 'nsaid', 'class', 'major', 'NSAIDs reduce methotrexate clearance and increase toxicity.', 'Avoid NSAIDs with methotrexate, especially high-dose; monitor blood counts.', 1, 'seed');
INSERT IGNORE INTO drug_interaction_rules (drug_a, drug_a_type, drug_b, drug_b_type, severity, message, recommendation, is_active, source) VALUES ('ace inhibitor', 'class', 'arb', 'class', 'major', 'ACE inhibitor + ARB increases hyperkalaemia, hypotension and renal failure risk.', 'Dual RAAS blockade is generally avoided; confirm this is intentional and monitored.', 1, 'seed');
INSERT IGNORE INTO drug_interaction_rules (drug_a, drug_a_type, drug_b, drug_b_type, severity, message, recommendation, is_active, source) VALUES ('ace inhibitor', 'class', 'spironolactone', 'drug', 'major', 'ACE inhibitor + spironolactone can cause dangerous hyperkalaemia.', 'Check potassium and renal function; confirm monitoring is in place.', 1, 'seed');
INSERT IGNORE INTO drug_interaction_rules (drug_a, drug_a_type, drug_b, drug_b_type, severity, message, recommendation, is_active, source) VALUES ('arb', 'class', 'spironolactone', 'drug', 'major', 'ARB + spironolactone can cause dangerous hyperkalaemia.', 'Check potassium and renal function; confirm monitoring is in place.', 1, 'seed');
INSERT IGNORE INTO drug_interaction_rules (drug_a, drug_a_type, drug_b, drug_b_type, severity, message, recommendation, is_active, source) VALUES ('maoi', 'class', 'ssri', 'class', 'contraindicated', 'SSRI + MAOI can cause potentially fatal serotonin syndrome.', 'Do not dispense together; a washout period is required between them.', 1, 'seed');
INSERT IGNORE INTO drug_interaction_rules (drug_a, drug_a_type, drug_b, drug_b_type, severity, message, recommendation, is_active, source) VALUES ('ssri', 'class', 'tramadol', 'drug', 'major', 'SSRI + tramadol increases serotonin syndrome and seizure risk.', 'Prefer another analgesic; if used, counsel on serotonin syndrome symptoms.', 1, 'seed');
INSERT IGNORE INTO drug_interaction_rules (drug_a, drug_a_type, drug_b, drug_b_type, severity, message, recommendation, is_active, source) VALUES ('benzodiazepine', 'class', 'opioid', 'class', 'major', 'Benzodiazepine + opioid increases sedation and respiratory depression risk.', 'Confirm the combination is intentional; use lowest doses and counsel the patient.', 1, 'seed');
INSERT IGNORE INTO drug_interaction_rules (drug_a, drug_a_type, drug_b, drug_b_type, severity, message, recommendation, is_active, source) VALUES ('gabapentinoid', 'class', 'opioid', 'class', 'major', 'Gabapentinoid + opioid increases sedation and respiratory depression risk.', 'Confirm the combination is intentional; use lowest doses and counsel the patient.', 1, 'seed');
INSERT IGNORE INTO drug_interaction_rules (drug_a, drug_a_type, drug_b, drug_b_type, severity, message, recommendation, is_active, source) VALUES ('amiodarone', 'drug', 'digoxin', 'drug', 'major', 'Amiodarone raises digoxin levels (digoxin toxicity risk).', 'Digoxin dose usually needs halving; monitor levels and pulse.', 1, 'seed');
INSERT IGNORE INTO drug_interaction_rules (drug_a, drug_a_type, drug_b, drug_b_type, severity, message, recommendation, is_active, source) VALUES ('digoxin', 'drug', 'verapamil', 'drug', 'major', 'Verapamil raises digoxin levels and slows heart rate.', 'Monitor digoxin level, pulse and ECG; dose reduction may be needed.', 1, 'seed');
INSERT IGNORE INTO drug_interaction_rules (drug_a, drug_a_type, drug_b, drug_b_type, severity, message, recommendation, is_active, source) VALUES ('lithium', 'drug', 'nsaid', 'class', 'major', 'NSAIDs raise lithium levels (lithium toxicity risk).', 'Use paracetamol instead where possible; monitor lithium level if combined.', 1, 'seed');
INSERT IGNORE INTO drug_interaction_rules (drug_a, drug_a_type, drug_b, drug_b_type, severity, message, recommendation, is_active, source) VALUES ('lithium', 'drug', 'thiazide diuretic', 'class', 'major', 'Thiazide diuretics raise lithium levels (lithium toxicity risk).', 'Monitor lithium level closely if combined.', 1, 'seed');
INSERT IGNORE INTO drug_interaction_rules (drug_a, drug_a_type, drug_b, drug_b_type, severity, message, recommendation, is_active, source) VALUES ('ciprofloxacin', 'drug', 'theophylline', 'drug', 'major', 'Ciprofloxacin raises theophylline levels (toxicity, seizures).', 'Avoid or reduce theophylline dose and monitor levels.', 1, 'seed');
INSERT IGNORE INTO drug_interaction_rules (drug_a, drug_a_type, drug_b, drug_b_type, severity, message, recommendation, is_active, source) VALUES ('nitrate', 'class', 'pde5 inhibitor', 'class', 'contraindicated', 'PDE5 inhibitor + nitrate can cause severe, potentially fatal hypotension.', 'Do not dispense together.', 1, 'seed');
INSERT IGNORE INTO drug_interaction_rules (drug_a, drug_a_type, drug_b, drug_b_type, severity, message, recommendation, is_active, source) VALUES ('ketoconazole', 'drug', 'simvastatin', 'drug', 'contraindicated', 'Ketoconazole greatly raises simvastatin levels (rhabdomyolysis risk).', 'Withhold simvastatin during treatment or choose another antifungal.', 1, 'seed');
INSERT IGNORE INTO drug_interaction_rules (drug_a, drug_a_type, drug_b, drug_b_type, severity, message, recommendation, is_active, source) VALUES ('allopurinol', 'drug', 'azathioprine', 'drug', 'major', 'Allopurinol greatly increases azathioprine toxicity (bone-marrow suppression).', 'Azathioprine dose must be reduced substantially; specialist supervision required.', 1, 'seed');
INSERT IGNORE INTO drug_interaction_rules (drug_a, drug_a_type, drug_b, drug_b_type, severity, message, recommendation, is_active, source) VALUES ('carbamazepine', 'drug', 'clarithromycin', 'drug', 'major', 'Clarithromycin raises carbamazepine levels (toxicity).', 'Choose another antibiotic or monitor carbamazepine levels closely.', 1, 'seed');
INSERT IGNORE INTO permissions (name, guard_name) VALUES ('sale-invoice.clinical-override', 'sanctum');
INSERT IGNORE INTO role_has_permissions (permission_id, role_id)
  SELECT p.id, r.id FROM permissions p, roles r
   WHERE p.name = 'sale-invoice.clinical-override' AND p.guard_name = 'sanctum'
     AND r.name = 'Admin' AND r.guard_name = 'sanctum';
