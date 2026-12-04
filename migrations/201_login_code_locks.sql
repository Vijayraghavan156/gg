CREATE TABLE IF NOT EXISTS user_login_code_locks (
  user_id bigint PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  locked_until timestamptz NOT NULL
);
