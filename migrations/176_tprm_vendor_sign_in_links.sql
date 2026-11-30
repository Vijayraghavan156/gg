CREATE TABLE IF NOT EXISTS tp_vendor_sign_in_links (
  id bigserial PRIMARY KEY,
  email text NOT NULL CHECK (email = lower(email) AND length(email) <= 200),
  workspace_id bigint NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE CHECK (length(token_hash) = 64),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tp_vendor_sign_in_links_email ON tp_vendor_sign_in_links (email, created_at DESC);
