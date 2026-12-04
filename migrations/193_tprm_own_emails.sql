CREATE TABLE IF NOT EXISTS tp_own_emails (
  id bigserial PRIMARY KEY,
  firm_id bigint NOT NULL REFERENCES firms(id) ON DELETE CASCADE,
  starts_on date,
  created_by bigint REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  archived_by bigint REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS tp_own_emails_firm ON tp_own_emails (firm_id) WHERE archived_at IS NULL;
