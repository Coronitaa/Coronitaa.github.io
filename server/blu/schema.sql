-- Everything the BLU server remembers. No names, emails, addresses, IPs or payment data.
-- code_hash = HMAC-SHA256(CODE_KEY, code), hex. The code itself is never stored.
CREATE TABLE IF NOT EXISTS licences (
  code_hash TEXT PRIMARY KEY,
  expires   INTEGER NOT NULL,             -- unix seconds, end of the membership
  created   INTEGER NOT NULL,
  revoked   INTEGER NOT NULL DEFAULT 0,
  source    TEXT NOT NULL,                -- paypal | manual
  note      TEXT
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
  order_id     TEXT PRIMARY KEY,
  code_hash    TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  created      INTEGER NOT NULL,
  capture_id   TEXT                     -- PayPal capture, to revoke on refund/reversal
);
CREATE INDEX IF NOT EXISTS orders_capture ON orders (capture_id);
