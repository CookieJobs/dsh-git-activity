-- dsh-git-activity anonymous telemetry schema (Cloudflare D1 / SQLite).
-- Only a random local install id, UTC day, coarse versions/platform and
-- allowlisted event names/counts are stored here.

CREATE TABLE IF NOT EXISTS installs (
  install_id TEXT PRIMARY KEY,
  first_seen_day TEXT NOT NULL,
  last_seen_day TEXT NOT NULL,
  last_plugin_version TEXT NOT NULL,
  last_dsh_version TEXT,
  platform TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_installs_first_seen
  ON installs (first_seen_day);

CREATE TABLE IF NOT EXISTS daily_activity (
  day TEXT NOT NULL,
  install_id TEXT NOT NULL,
  plugin_version TEXT NOT NULL,
  dsh_version TEXT,
  platform TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (day, install_id)
);

CREATE INDEX IF NOT EXISTS idx_daily_activity_day
  ON daily_activity (day);

CREATE INDEX IF NOT EXISTS idx_daily_activity_install
  ON daily_activity (install_id, day);

CREATE TABLE IF NOT EXISTS daily_features (
  day TEXT NOT NULL,
  install_id TEXT NOT NULL,
  feature TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (day, install_id, feature)
);

CREATE INDEX IF NOT EXISTS idx_daily_features_day_feature
  ON daily_features (day, feature);

-- Small key/value settings (currently only admin_email).
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Hashed one-time codes for passwordless dashboard login and email changes.
CREATE TABLE IF NOT EXISTS auth_codes (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  purpose TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_auth_codes_email_purpose
  ON auth_codes (email, purpose, created_at);

-- Hashed admin browser sessions.
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_expires
  ON sessions (expires_at);
