CREATE TABLE IF NOT EXISTS tp_user_signatures (
  user_id bigint PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  display_name text CHECK (display_name IS NULL OR (length(display_name) BETWEEN 1 AND 80 AND display_name !~ '[\r\n]')),
  job_title text CHECK (job_title IS NULL OR (length(job_title) BETWEEN 1 AND 100 AND job_title !~ '[\r\n]')),
  phone text CHECK (phone IS NULL OR (length(phone) BETWEEN 1 AND 40 AND phone !~ '[\r\n]')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tp_user_signatures_not_empty CHECK (display_name IS NOT NULL OR job_title IS NOT NULL OR phone IS NOT NULL)
);
