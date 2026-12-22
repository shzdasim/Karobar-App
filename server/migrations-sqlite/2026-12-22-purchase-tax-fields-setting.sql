ALTER TABLE settings ADD COLUMN purchase_tax_fields_enabled INTEGER NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN purchase_tax_gst_default INTEGER NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN purchase_tax_further_default INTEGER NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN purchase_tax_adv_default INTEGER NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN purchase_tax_fed_default INTEGER NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN purchase_tax_wht_default INTEGER NOT NULL DEFAULT 1;
