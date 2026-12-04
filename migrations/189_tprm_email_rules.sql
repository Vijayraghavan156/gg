ALTER TABLE tp_email_templates ADD COLUMN IF NOT EXISTS config jsonb;
ALTER TABLE tp_email_template_versions ADD COLUMN IF NOT EXISTS config jsonb;
ALTER TABLE tp_email_template_versions ADD COLUMN IF NOT EXISTS summary text;
DO $do$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tp_email_templates_config_object') THEN
    ALTER TABLE tp_email_templates ADD CONSTRAINT tp_email_templates_config_object CHECK (config IS NULL OR (jsonb_typeof(config) = 'object' AND pg_column_size(config) <= 200000));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tp_email_template_versions_config_object') THEN
    ALTER TABLE tp_email_template_versions ADD CONSTRAINT tp_email_template_versions_config_object CHECK (config IS NULL OR jsonb_typeof(config) = 'object');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tp_email_template_versions_summary_len') THEN
    ALTER TABLE tp_email_template_versions ADD CONSTRAINT tp_email_template_versions_summary_len CHECK (summary IS NULL OR length(summary) <= 4000);
  END IF;
END $do$;
INSERT INTO tp_email_template_versions (firm_id, kind, subject, headline, opening, closing, format, is_standard, saved_by, saved_at)
SELECT t.firm_id, t.kind, t.subject, t.headline, t.opening, t.closing, t.format, false, t.updated_by, t.updated_at
FROM tp_email_templates t
WHERE t.kind LIKE 'consultant\_%'
  AND NOT EXISTS (SELECT 1 FROM tp_email_template_versions v WHERE v.firm_id = t.firm_id AND v.kind = t.kind);
