import { createHmac, type KeyObject, createSecretKey } from 'node:crypto';
import type { Database } from './db.js';

export class AbuseUnavailable extends Error {
  constructor() { super('Authentication is temporarily unavailable. Try again shortly.'); }
}
// Preserve existing generic application errors after a rolled-back login callback;
// limiter SQL/commit failures are separately translated to unavailable shared state.
export class AbuseOperationFailure extends Error {
  constructor(readonly original: unknown) { super('Authentication operation failed'); }
}

export type AbuseConfig = Readonly<{ identifier(scope: string, values: readonly string[]): string; keyId: string }>;
export function loadAbuseConfig(env: NodeJS.ProcessEnv = process.env): AbuseConfig {
  const encoded = env.AUTH_RATE_LIMIT_KEY;
  if (!encoded || !/^[a-fA-F0-9]{64}$/.test(encoded)) {
    throw new Error('AUTH_RATE_LIMIT_KEY must be explicitly configured as 64 hexadecimal characters');
  }
  const secret: KeyObject = createSecretKey(Buffer.from(encoded, 'hex'));
  const identifier = (scope: string, values: readonly string[]) => createHmac('sha256', secret)
    .update(JSON.stringify(['studypilot:abuse:v1', scope, ...values])).digest('hex');
  return Object.freeze({ identifier, keyId: identifier('configuration', []) });
}

// Reusable configuration, database time and transaction boundary. No policy or
// fallback state lives in this layer. The fixed row also serializes capacity.
export class AbuseStore {
  constructor(readonly db: Database, readonly config: AbuseConfig = loadAbuseConfig(),
    private readonly partition?: { id: 1 | 2; configId: string }) {}

  async transaction<T>(operation: (db: Database, now: number) => Promise<T>, database?: Database): Promise<T> {
    try {
      const run = async (tx: Database) => {
        const locked = this.partition
          ? await tx.run('UPDATE auth_policy_control SET partition_id = partition_id WHERE partition_id = ?', [this.partition.id])
          : await tx.run('UPDATE auth_abuse_control SET id = id WHERE id = 1');
        if (locked.changes !== 1) throw new AbuseUnavailable();
        const control = await tx.get('SELECT key_id FROM auth_abuse_control WHERE id = 1');
        if (control?.key_id === '' && !this.partition) await tx.run('UPDATE auth_abuse_control SET key_id = ? WHERE id = 1', [this.config.keyId]);
        else if (control?.key_id !== this.config.keyId) throw new AbuseUnavailable();
        if (this.partition) {
          const bound = await tx.get('SELECT key_id, config_id FROM auth_policy_control WHERE partition_id = ?', [this.partition.id]);
          if (bound?.key_id === '') await tx.run('UPDATE auth_policy_control SET key_id = ?, config_id = ? WHERE partition_id = ?', [this.config.keyId, this.partition.configId, this.partition.id]);
          else if (bound?.key_id !== this.config.keyId || bound?.config_id !== this.partition.configId) throw new AbuseUnavailable();
        }
        const clock = await tx.get(this.db.dialect === 'postgres'
          ? 'SELECT FLOOR(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint AS now'
          : "SELECT CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) AS now");
        const now = Number(clock?.now);
        if (!Number.isSafeInteger(now) || now < 0) throw new AbuseUnavailable();
        return operation(tx, now);
      };
      // An explicitly supplied facade is an already bounded, pinned transaction.
      // Keep it intact: nesting must not escape decorated statements/clock or
      // accidentally acquire another pool connection. Caller owns COMMIT.
      return database ? await run(database) : await this.db.transaction(run, { timeoutMs: 2_000 });
    } catch (error) {
      if (error instanceof AbuseOperationFailure) {
        let original = error.original;
        while (original instanceof AbuseOperationFailure) original = original.original;
        // Driver errors in the session/upgrade callback are infrastructure
        // failures too. Preserve generic 500 only for unexpected app errors.
        if (original && typeof original === 'object' && ('code' in original || 'errcode' in original)) throw new AbuseUnavailable();
        throw original;
      }
      throw new AbuseUnavailable();
    }
  }

  async initialize(): Promise<void> { await this.transaction(async () => {}); }
}
