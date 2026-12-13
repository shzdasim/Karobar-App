-- Backup scheduler (fix #1): persisted next run + optional offsite copy folder.
ALTER TABLE backup_schedules ADD COLUMN next_run_at DATETIME NULL;
ALTER TABLE backup_schedules ADD COLUMN offsite_path VARCHAR(500) NULL;
