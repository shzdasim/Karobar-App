-- City Pharmacy customer app (2026-12-21, Malik): the single
-- prescription-reference field becomes two fields — doctor name and
-- patient name — asked at checkout whenever a prescription is
-- relevant (narcotic in cart / prescription upload). Typed names (or
-- a legacy typed reference in prescription_refs) NEVER lift the
-- narcotic hold; only pharmacist view + accept does.
-- Idempotent: duplicate column error (1060) is ignored by migrate.js.
ALTER TABLE order_requests ADD COLUMN prescription_doctor_name VARCHAR(255) NULL;
ALTER TABLE order_requests ADD COLUMN prescription_patient_name VARCHAR(255) NULL;
