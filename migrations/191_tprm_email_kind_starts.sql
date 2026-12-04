CREATE TABLE IF NOT EXISTS tp_email_kind_starts (
  kind text PRIMARY KEY CHECK (kind ~ '^[a-z][a-z0-9_]{0,79}$'),
  starts_on date NOT NULL DEFAULT CURRENT_DATE,
  created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO tp_email_kind_starts (kind) VALUES
  ('vendor_condition_due'), ('vendor_condition_overdue'), ('client_condition_overdue'), ('consultant_condition_overdue'), ('consultant_document_expiring')
ON CONFLICT (kind) DO NOTHING;
