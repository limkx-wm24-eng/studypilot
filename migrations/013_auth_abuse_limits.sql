-- Fixed slots bound retained keys and pending reservations, independently of cleanup.
CREATE TABLE auth_abuse_control (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  key_id TEXT NOT NULL CHECK (length(key_id) IN (0, 64)),
  pair_cursor INTEGER NOT NULL DEFAULT 0 CHECK (pair_cursor = CAST(pair_cursor AS INTEGER) AND pair_cursor >= 0 AND pair_cursor < 4096),
  ip_cursor INTEGER NOT NULL DEFAULT 0 CHECK (ip_cursor = CAST(ip_cursor AS INTEGER) AND ip_cursor >= 0 AND ip_cursor < 4096),
  reservation_cursor INTEGER NOT NULL DEFAULT 0 CHECK (reservation_cursor = CAST(reservation_cursor AS INTEGER) AND reservation_cursor >= 0 AND reservation_cursor < 8192)
);
INSERT INTO auth_abuse_control (id, key_id) VALUES (1, '');

CREATE TABLE auth_abuse_keys (
  scope TEXT NOT NULL CHECK (scope IN ('login-pair', 'login-ip')),
  slot INTEGER NOT NULL CHECK (slot = CAST(slot AS INTEGER) AND slot >= 0 AND slot < 4096),
  key_hash TEXT NOT NULL CHECK (length(key_hash) = 64),
  failures TEXT NOT NULL DEFAULT '[]' CHECK (length(failures) <= 512),
  pending INTEGER NOT NULL DEFAULT 0 CHECK (pending = CAST(pending AS INTEGER) AND pending >= 0 AND ((scope = 'login-pair' AND pending <= 5) OR (scope = 'login-ip' AND pending <= 30))),
  expires_at BIGINT NOT NULL CHECK (expires_at = CAST(expires_at AS BIGINT) AND expires_at >= 0),
  PRIMARY KEY (scope, slot),
  UNIQUE (scope, key_hash)
);
CREATE INDEX auth_abuse_keys_expiry ON auth_abuse_keys (scope, pending, expires_at, slot);

CREATE TABLE auth_abuse_reservations (
  slot INTEGER PRIMARY KEY CHECK (slot = CAST(slot AS INTEGER) AND slot >= 0 AND slot < 8192),
  id TEXT NOT NULL UNIQUE CHECK (length(id) = 36),
  pair_scope TEXT NOT NULL DEFAULT 'login-pair' CHECK (pair_scope = 'login-pair'),
  pair_slot INTEGER NOT NULL,
  ip_scope TEXT NOT NULL DEFAULT 'login-ip' CHECK (ip_scope = 'login-ip'),
  ip_slot INTEGER NOT NULL,
  admitted_at BIGINT NOT NULL CHECK (admitted_at = CAST(admitted_at AS BIGINT) AND admitted_at >= 0),
  lease_expires_at BIGINT NOT NULL CHECK (lease_expires_at = CAST(lease_expires_at AS BIGINT) AND lease_expires_at > admitted_at),
  FOREIGN KEY (pair_scope, pair_slot) REFERENCES auth_abuse_keys (scope, slot),
  FOREIGN KEY (ip_scope, ip_slot) REFERENCES auth_abuse_keys (scope, slot)
);
CREATE INDEX auth_abuse_reservations_expiry ON auth_abuse_reservations (lease_expires_at);
CREATE INDEX auth_abuse_reservations_pair ON auth_abuse_reservations (pair_slot, lease_expires_at);
CREATE INDEX auth_abuse_reservations_ip ON auth_abuse_reservations (ip_slot, lease_expires_at);
