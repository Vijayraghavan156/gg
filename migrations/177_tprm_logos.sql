CREATE TABLE IF NOT EXISTS client_logos (
  workspace_id bigint PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  logo bytea NOT NULL,
  logo_mime text NOT NULL CHECK (logo_mime IN ('image/png', 'image/jpeg', 'image/svg+xml')),
  logo_sha256 text NOT NULL CHECK (logo_sha256 ~ '^[0-9a-f]{64}$'),
  logo_size integer NOT NULL CHECK (logo_size BETWEEN 1 AND 1048576),
  logo_name text NOT NULL CHECK (length(logo_name) BETWEEN 1 AND 255),
  updated_by bigint,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT client_logos_size CHECK (octet_length(logo) = logo_size)
);

ALTER TABLE tp_letterheads ADD COLUMN IF NOT EXISTS logo_dark bytea;
ALTER TABLE tp_letterheads ADD COLUMN IF NOT EXISTS logo_dark_mime text;
ALTER TABLE tp_letterheads ADD COLUMN IF NOT EXISTS logo_dark_sha256 text;
ALTER TABLE tp_letterheads ADD COLUMN IF NOT EXISTS logo_dark_size integer;
ALTER TABLE tp_letterheads ADD COLUMN IF NOT EXISTS logo_dark_name text;
ALTER TABLE tp_letterheads DROP CONSTRAINT IF EXISTS tp_letterheads_logo_dark_shape;
ALTER TABLE tp_letterheads ADD CONSTRAINT tp_letterheads_logo_dark_shape CHECK (
  (logo_dark IS NULL AND logo_dark_mime IS NULL AND logo_dark_sha256 IS NULL AND logo_dark_size IS NULL AND logo_dark_name IS NULL)
  OR (logo_dark IS NOT NULL AND logo_dark_mime IN ('image/png', 'image/jpeg') AND logo_dark_sha256 ~ '^[0-9a-f]{64}$'
      AND logo_dark_size BETWEEN 1 AND 1048576 AND length(logo_dark_name) BETWEEN 1 AND 255 AND octet_length(logo_dark) = logo_dark_size));
