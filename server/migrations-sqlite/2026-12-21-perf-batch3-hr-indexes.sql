-- Perf Batch 3 (audit Q11, 2026-12-20): HR/commission lookups were
-- full scans. employee_advances had no (employee_id, date) index
-- (history/ledger per employee) and no reference_number index
-- (reversal lookup per row); payroll_items had no employee_id index
-- (history/scheduled deductions); sale_invoices had no
-- (salesman_id, date) index (commission attribution).
CREATE INDEX IF NOT EXISTS idx_employee_advances_employee_date ON employee_advances ("employee_id", "date");
CREATE INDEX IF NOT EXISTS idx_employee_advances_reference_number ON employee_advances ("reference_number");
CREATE INDEX IF NOT EXISTS idx_payroll_items_employee_id ON payroll_items ("employee_id");
CREATE INDEX IF NOT EXISTS idx_sale_invoices_salesman_date ON sale_invoices ("salesman_id", "date");
