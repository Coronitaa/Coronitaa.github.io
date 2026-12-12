-- Everything the BLU server remembers. No names, emails, addresses, IPs or payment data.
-- code_hash = HMAC-SHA256(CODE_KEY, code), hex. The code itself is never stored.
CREATE TABLE IF NOT EXISTS licences (
  code_hash TEXT PRIMARY KEY,
  expires   INTEGER NOT NULL,             -- unix seconds, end of the membership
  created   INTEGER NOT NULL,
  revoked   INTEGER NOT NULL DEFAULT 0,
  source    TEXT NOT NULL,                -- paypal | mercadopago | manual
  note      TEXT,
  code_tail TEXT                          -- last 4 chars of BLU-XXXX-XXXX-XXXX-XXXX for admin identification
);
CREATE TABLE IF NOT EXISTS devices (
  code_hash  TEXT NOT NULL,
  device     TEXT NOT NULL,
  first_seen INTEGER NOT NULL,
  last_seen  INTEGER NOT NULL,
  PRIMARY KEY (code_hash, device)
);
-- One row per captured PayPal order: makes /claim idempotent.
CREATE TABLE IF NOT EXISTS orders (
  order_id         TEXT PRIMARY KEY,
  code_hash        TEXT NOT NULL,
  amount_cents     INTEGER NOT NULL,
  created          INTEGER NOT NULL,
  capture_id       TEXT,                  -- PayPal capture / MercadoPago payment id (order_id "mp:<id>"), to revoke on refund
  amount_ars_cents INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS orders_capture ON orders (capture_id);
-- MercadoPago preferences waiting for payment (ref = external_reference). Rows older than 30 days are purged on each new preference.
-- Live D1 migration: run this statement alone with
--   npx wrangler d1 execute refix-blu --remote --command "CREATE TABLE IF NOT EXISTS mp_pending (ref TEXT PRIMARY KEY, renew_hash TEXT, amount INTEGER NOT NULL, created INTEGER NOT NULL)"
CREATE TABLE IF NOT EXISTS mp_pending (
  ref        TEXT PRIMARY KEY,            -- random 128 bit hex
  renew_hash TEXT,                        -- code_hash to renew, NULL = new membership
  amount     INTEGER NOT NULL,            -- ARS cents
  created    INTEGER NOT NULL
);

-- Community compatibility reports & auto-created GitHub issues.
CREATE TABLE IF NOT EXISTS community_reports (
  id                    TEXT PRIMARY KEY,
  app_id                INTEGER NOT NULL,
  game_name             TEXT NOT NULL,
  created               INTEGER NOT NULL,
  source                TEXT NOT NULL,     -- own | bluestar_explore | bluestar_import
  platform              TEXT,
  emulator              TEXT NOT NULL,     -- refix_mixed | refix_lan | refix_legacy | other
  emulator_other        TEXT,
  refix_version         TEXT,
  refix_outcome         TEXT,              -- perfect | issues | broken
  refix_details_json    TEXT,
  bluestar_version      TEXT,
  bluestar_outcome      TEXT,              -- perfect | issues
  bluestar_details_json TEXT,
  preset_id             TEXT,              -- curated BlueStar preset id when reported
  preset_name           TEXT,
  rating                INTEGER,           -- 1..5
  suggestion            TEXT,
  contact_github        TEXT,
  contact_email         TEXT,
  refix_issue_url       TEXT,
  bluestar_issue_url    TEXT,
  review_status         TEXT NOT NULL DEFAULT 'pending' -- pending | approved | dismissed
);
CREATE INDEX IF NOT EXISTS community_reports_app_created ON community_reports (app_id, created);
CREATE INDEX IF NOT EXISTS community_reports_created ON community_reports (created);

-- Pre-aggregated per-game summary (1 row per reported app_id) so GET /community/summary stays O(games) instead of O(reports).
CREATE TABLE IF NOT EXISTS community_game_stats (
  app_id        INTEGER PRIMARY KEY,
  game_name     TEXT NOT NULL,
  last_reported INTEGER NOT NULL,
  total_reports INTEGER NOT NULL,
  summary_json  TEXT NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS community_game_stats_reports ON community_game_stats (total_reports DESC, last_reported DESC);

-- Ephemeral 6-hour per-game per-IP cooldown (stores only SHA-256 hash, never raw IPs).
CREATE TABLE IF NOT EXISTS community_rate_limits (
  key     TEXT PRIMARY KEY,
  expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS community_rate_limits_expires ON community_rate_limits (expires);

CREATE TABLE IF NOT EXISTS community_issues (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id       INTEGER NOT NULL,
  repo         TEXT NOT NULL,              -- ReFix | BlueStar
  issue_number INTEGER NOT NULL,
  issue_url    TEXT NOT NULL,
  title        TEXT NOT NULL,
  category     TEXT NOT NULL,
  state        TEXT NOT NULL DEFAULT 'open',
  created      INTEGER NOT NULL,
  report_id    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS community_issues_app_repo ON community_issues (app_id, repo);
