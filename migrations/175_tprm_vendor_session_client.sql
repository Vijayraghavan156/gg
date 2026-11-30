ALTER TABLE tp_vendor_sessions ADD COLUMN IF NOT EXISTS workspace_id bigint REFERENCES workspaces(id) ON DELETE CASCADE;
ALTER TABLE tp_vendor_codes ADD COLUMN IF NOT EXISTS workspace_id bigint REFERENCES workspaces(id) ON DELETE SET NULL;
