-- Independent route/work coordinators; migration 013 and its bounds stay intact.
CREATE TABLE auth_policy_control (
  partition_id INTEGER PRIMARY KEY CHECK (partition_id IN (1, 2)),
  key_id TEXT NOT NULL CHECK (length(key_id) IN (0, 64)),
  config_id TEXT NOT NULL CHECK (length(config_id) IN (0, 64))
);
INSERT INTO auth_policy_control (partition_id, key_id, config_id) VALUES (1, '', ''), (2, '', '');

CREATE TABLE auth_policy_keys (
  policy TEXT NOT NULL CHECK (policy IN ('failure-email', 'failure-ip', 'reset', 'verify', 'confirm', 'resend-user', 'resend-disabled', 'register-ip', 'register-global', 'work-ip', 'work-global')),
  slot INTEGER NOT NULL CHECK (slot = CAST(slot AS INTEGER) AND slot >= 0 AND slot < 4096 AND (policy NOT IN ('register-global', 'work-global') OR slot = 0)),
  key_hash TEXT NOT NULL CHECK (length(key_hash) = 64),
  history TEXT NOT NULL DEFAULT '[]' CHECK (length(history) <= 16384),
  pending INTEGER NOT NULL DEFAULT 0 CHECK (pending = CAST(pending AS INTEGER) AND pending BETWEEN 0 AND 512),
  expires_at BIGINT NOT NULL CHECK (expires_at = CAST(expires_at AS BIGINT) AND expires_at >= 0),
  PRIMARY KEY (policy, slot), UNIQUE (policy, key_hash)
);
CREATE INDEX auth_policy_keys_expiry ON auth_policy_keys (policy, pending, expires_at, slot);

CREATE TABLE auth_policy_reservations (
  partition_id INTEGER NOT NULL CHECK (partition_id IN (1, 2)),
  slot INTEGER NOT NULL CHECK (slot = CAST(slot AS INTEGER) AND slot >= 0 AND slot < 8192),
  id TEXT NOT NULL UNIQUE CHECK (length(id) = 36),
  mode TEXT NOT NULL CHECK ((partition_id = 1 AND mode IN ('legacy', 'registration')) OR (partition_id = 2 AND mode = 'work')),
  admitted_at BIGINT NOT NULL CHECK (admitted_at = CAST(admitted_at AS BIGINT) AND admitted_at >= 0),
  lease_expires_at BIGINT NOT NULL CHECK (lease_expires_at = CAST(lease_expires_at AS BIGINT) AND lease_expires_at > admitted_at),
  PRIMARY KEY (partition_id, slot)
);
CREATE INDEX auth_policy_reservations_expiry ON auth_policy_reservations (partition_id, lease_expires_at, slot);
CREATE TABLE auth_policy_claims (
  partition_id INTEGER NOT NULL,
  reservation_slot INTEGER NOT NULL,
  position INTEGER NOT NULL CHECK (position = CAST(position AS INTEGER) AND position IN (0, 1)),
  policy TEXT NOT NULL,
  key_slot INTEGER NOT NULL,
  PRIMARY KEY (partition_id, reservation_slot, position),
  UNIQUE (partition_id, reservation_slot, policy),
  FOREIGN KEY (partition_id, reservation_slot) REFERENCES auth_policy_reservations (partition_id, slot) ON DELETE CASCADE,
  FOREIGN KEY (policy, key_slot) REFERENCES auth_policy_keys (policy, slot)
);
CREATE INDEX auth_policy_claims_key ON auth_policy_claims (policy, key_slot);

-- Cleanup never scans live tokens or rewrites user/study rows.
CREATE INDEX auth_tokens_expiry_cleanup ON auth_tokens (expires_at, id);
CREATE INDEX auth_tokens_used_cleanup ON auth_tokens (used_at, id);
CREATE INDEX auth_tokens_user_purpose ON auth_tokens (user_id, purpose, used_at);
