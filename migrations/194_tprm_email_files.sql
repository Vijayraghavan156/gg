CREATE TABLE IF NOT EXISTS tp_email_files (
  id bigserial PRIMARY KEY,
  firm_id bigint NOT NULL REFERENCES firms(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind ~ '^[a-z0-9_]{1,64}$'),
  original_name text NOT NULL CHECK (length(original_name) BETWEEN 1 AND 200),
  stored_path text NOT NULL,
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  mime_type text NOT NULL,
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  uploaded_by bigint REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tp_email_files_firm_kind ON tp_email_files (firm_id, kind);

CREATE TABLE IF NOT EXISTS tp_email_file_links (
  id bigserial PRIMARY KEY,
  file_id bigint NOT NULL REFERENCES tp_email_files(id) ON DELETE CASCADE,
  firm_id bigint NOT NULL REFERENCES firms(id) ON DELETE CASCADE,
  workspace_id bigint REFERENCES workspaces(id) ON DELETE CASCADE,
  recipient_email text NOT NULL,
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tp_email_file_links_file ON tp_email_file_links (file_id);

CREATE TABLE IF NOT EXISTS tp_email_file_downloads (
  id bigserial PRIMARY KEY,
  link_id bigint NOT NULL REFERENCES tp_email_file_links(id) ON DELETE CASCADE,
  downloaded_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tp_email_file_downloads_link ON tp_email_file_downloads (link_id);
