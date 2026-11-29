-- Everything the BLU server remembers. No names, emails, addresses, IPs or payment data.
CREATE TABLE IF NOT EXISTS licences (
  code_hash TEXT PRIMARY KEY,             -- SHA-256 of the code
  device    TEXT,                         -- hash of (PC + code); NULL until first activation
  expires   INTEGER,                      -- unix seconds; set at first activation
  moves     INTEGER NOT NULL DEFAULT 0,   -- moves to another PC
  moved     INTEGER,                      -- when the last one happened
  revoked   INTEGER NOT NULL DEFAULT 0    -- set by hand after a refund or chargeback
);
