ALTER TABLE settings ADD COLUMN purchase_tax_fields_enabled TINYINT(1) NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN purchase_tax_gst_default TINYINT(1) NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN purchase_tax_further_default TINYINT(1) NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN purchase_tax_adv_default TINYINT(1) NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN purchase_tax_fed_default TINYINT(1) NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN purchase_tax_wht_default TINYINT(1) NOT NULL DEFAULT 1;
