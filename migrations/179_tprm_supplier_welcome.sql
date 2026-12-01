ALTER TABLE tp_firm_settings ADD COLUMN IF NOT EXISTS supplier_welcome text
  CHECK (supplier_welcome IS NULL OR length(supplier_welcome) BETWEEN 1 AND 2000);
ALTER TABLE tp_firm_settings ADD COLUMN IF NOT EXISTS supplier_welcome_by bigint;
ALTER TABLE tp_firm_settings ADD COLUMN IF NOT EXISTS supplier_welcome_at timestamptz;
ALTER TABLE tp_firm_settings ADD COLUMN IF NOT EXISTS supplier_welcome_version integer NOT NULL DEFAULT 1 CHECK (supplier_welcome_version >= 1);

ALTER TABLE tp_client_settings ADD COLUMN IF NOT EXISTS supplier_welcome text
  CHECK (supplier_welcome IS NULL OR length(supplier_welcome) BETWEEN 1 AND 2000);
ALTER TABLE tp_client_settings ADD COLUMN IF NOT EXISTS supplier_welcome_by bigint;
ALTER TABLE tp_client_settings ADD COLUMN IF NOT EXISTS supplier_welcome_at timestamptz;
ALTER TABLE tp_client_settings ADD COLUMN IF NOT EXISTS supplier_welcome_version integer NOT NULL DEFAULT 1 CHECK (supplier_welcome_version >= 1);
