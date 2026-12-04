ALTER TABLE tp_firm_settings ADD COLUMN IF NOT EXISTS lead_or_manager_decides boolean NOT NULL DEFAULT false;
