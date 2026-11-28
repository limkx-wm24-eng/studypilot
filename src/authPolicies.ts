import { randomUUID } from 'node:crypto';
import type { Database, DbRow } from './db.js';
import { AbuseStore, AbuseUnavailable, AbuseOperationFailure, loadAbuseConfig, type AbuseConfig } from './abuseStore.js';
import { normalizeClientIp } from './ingress.js';

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
export const AUTH_POLICY_LEASE_MS = MINUTE;
export const AUTH_POLICY_MAX_KEYS = 4096;
export const AUTH_POLICY_MAX_RESERVATIONS = 8192; // Per partition, not per process.
export const AUTH_POLICY_EXPIRED_BATCH = 8;
export type PolicyConfig = Readonly<{ workPerMinute: number; workPerClientMinute: number; workPending: number; registrationPerIpHour: number; registrationPerHour: number }>;
export function loadPolicyConfig(env: NodeJS.ProcessEnv = process.env): PolicyConfig {
  const integer = (name: string, fallback: number, max: number, min = 1) => {
    const value = env[name];
    if (!value && env.NODE_ENV === 'production') throw new Error(`${name} requires an explicit production capacity decision`);
    if (value !== undefined && value !== '' && !/^\d+$/.test(value)) throw new Error(`${name} must be a bounded positive integer`);
    const parsed = value ? Number(value) : fallback;
    if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw new Error(`${name} must be between ${min} and ${max}`);
    return parsed;
  };
  return Object.freeze({
    workPerMinute: integer('AUTH_WORK_PER_MINUTE', 512, 512, 2),
    workPerClientMinute: integer('AUTH_WORK_PER_CLIENT_MINUTE', 512, 512, 2),
    workPending: integer('AUTH_WORK_PENDING', 64, 64),
    registrationPerIpHour: integer('AUTH_REGISTER_PER_IP_HOUR', 512, 512),
    registrationPerHour: integer('AUTH_REGISTER_PER_HOUR', 512, 512),
  });
}
export type Policy = 'failure-email' | 'failure-ip' | 'reset' | 'verify' | 'confirm' | 'resend-user' | 'resend-disabled' | 'register-ip' | 'register-global' | 'work-ip' | 'work-global';
type Mode = 'legacy' | 'registration' | 'work';
export type PolicyOutcome = 'success' | 'incorrect' | 'request' | 'cancelled' | 'infrastructure';
type Window = { maximum: number; milliseconds: number };
type Key = { policy: Policy; slot: number; hash: string; history: number[]; pending: number; expires: number };
export type PolicyInput = { policy: Policy; values: readonly string[] };
export type PolicyCompletion<T = undefined> = { accepted: boolean; retryAfter?: number; value?: T };
export interface PolicyTicket {
  readonly id: string;
  finish<T = undefined>(outcome: PolicyOutcome, operation?: (db: Database) => Promise<T>, database?: Database): Promise<PolicyCompletion<T>>;
}
export class PolicyRejected extends Error {
  constructor(readonly retryAfter: number, readonly kind: Mode | 'request' = 'request') { super('Authentication policy capacity exceeded'); }
}

export class AuthPolicies {
  private initialized?: Promise<void>;
  readonly routes: AbuseStore;
  readonly work: AbuseStore;
  constructor(readonly db: Database, readonly config = loadPolicyConfig(), readonly hmac: AbuseConfig = loadAbuseConfig()) {
    const configId = hmac.identifier('policy-configuration', [JSON.stringify(config)]);
    this.routes = new AbuseStore(db, hmac, { id: 1, configId });
    this.work = new AbuseStore(db, hmac, { id: 2, configId });
  }
  initialize(): Promise<void> {
    // Initialization is configuration binding, never a fallback or cached decision.
    return this.initialized ??= (async () => {
      await new AbuseStore(this.db, this.hmac).initialize();
      await this.routes.initialize(); await this.work.initialize();
    })().catch(error => { this.initialized = undefined; throw error; });
  }
  private partition(policy: Policy): 1 | 2 { return policy.startsWith('work-') ? 2 : 1; }
  private store(partition: number) { return partition === 2 ? this.work : this.routes; }
  private windows(policy: Policy): Window[] {
    if (policy.startsWith('failure-')) return [{ maximum: 5, milliseconds: 15 * MINUTE }];
    if (['reset', 'verify', 'confirm'].includes(policy)) return [{ maximum: 10, milliseconds: 15 * MINUTE }];
    if (policy.startsWith('resend-')) return [{ maximum: 1, milliseconds: MINUTE }, { maximum: 5, milliseconds: DAY }];
    if (policy.startsWith('register-')) return [{ maximum: policy === 'register-ip' ? this.config.registrationPerIpHour : this.config.registrationPerHour, milliseconds: HOUR }];
    return [{ maximum: policy === 'work-ip' ? this.config.workPerClientMinute : this.config.workPerMinute, milliseconds: MINUTE }];
  }
  private read(row: DbRow, now: number): Key {
    const policy = row.policy as Policy, windows = this.windows(policy);
    const values: unknown = JSON.parse(String(row.history));
    const maximum = Math.max(...windows.map(w => w.maximum)), retention = Math.max(...windows.map(w => w.milliseconds));
    if (!Array.isArray(values) || values.length > 512 || values.some(t => !Number.isSafeInteger(t) || t < 0)) throw new AbuseUnavailable();
    return { policy, slot: Number(row.slot), hash: String(row.key_hash), pending: Number(row.pending), expires: Number(row.expires_at), history: values.filter(t => t > now - retention).sort((a,b) => a-b).slice(-maximum) };
  }
  private retry(key: Key, now: number, cost = 1, pending = false): number | undefined {
    const retries = this.windows(key.policy).flatMap(window => {
      const active = key.history.filter(t => t > now - window.milliseconds);
      if (cost > window.maximum) return [Math.ceil(window.milliseconds / 1000)];
      if (active.length + cost > window.maximum) return [Math.max(1, Math.ceil((active[Math.min(active.length - 1, active.length + cost - window.maximum - 1)] + window.milliseconds - now) / 1000))];
      return pending && active.length + key.pending + cost > window.maximum ? [1] : [];
    });
    return retries.length ? Math.max(...retries) : undefined;
  }
  private async slot(tx: Database, table: 'auth_policy_keys' | 'auth_policy_reservations', dimension: string | number): Promise<number | undefined> {
    const column = table === 'auth_policy_keys' ? 'policy' : 'partition_id';
    const maximum = table === 'auth_policy_keys' ? (String(dimension).endsWith('-global') ? 1 : 4096) : 8192;
    const row = await tx.get(`SELECT MIN(candidate) AS slot FROM (
      SELECT 0 AS candidate WHERE NOT EXISTS (SELECT 1 FROM ${table} WHERE ${column} = ? AND slot = 0)
      UNION ALL SELECT p.slot + 1 FROM ${table} p WHERE p.${column} = ? AND p.slot < ${maximum - 1}
      AND NOT EXISTS (SELECT 1 FROM ${table} n WHERE n.${column} = p.${column} AND n.slot = p.slot + 1)) vacancies`, [dimension, dimension]);
    return row?.slot === null || row?.slot === undefined ? undefined : Number(row.slot);
  }
  private async keys(tx: Database, inputs: readonly PolicyInput[], now: number): Promise<Key[]> {
    if (!inputs.length || inputs.length > 2 || new Set(inputs.map(i => i.policy)).size !== inputs.length) throw new AbuseUnavailable();
    const keys: Key[] = [];
    for (const input of [...inputs].sort((a,b) => a.policy.localeCompare(b.policy))) {
      const hash = this.hmac.identifier(`auth-policy:${input.policy}`, input.values);
      const row = await tx.get('SELECT * FROM auth_policy_keys WHERE policy = ? AND key_hash = ?', [input.policy, hash]);
      if (row) keys.push(this.read(row, now));
      else {
        const slot = await this.slot(tx, 'auth_policy_keys', input.policy);
        if (slot === undefined) throw new PolicyRejected(60);
        keys.push({ policy: input.policy, slot, hash, history: [], pending: 0, expires: now });
      }
    }
    return keys;
  }
  private async save(tx: Database, key: Key, now: number): Promise<void> {
    if (!key.pending && !key.history.length) {
      await tx.run('DELETE FROM auth_policy_keys WHERE policy = ? AND slot = ?', [key.policy, key.slot]); return;
    }
    const retention = Math.max(...this.windows(key.policy).map(w => w.milliseconds));
    key.expires = Math.max(key.pending ? now + AUTH_POLICY_LEASE_MS + retention : 0, (key.history.at(-1) ?? now) + retention);
    await tx.run(`INSERT INTO auth_policy_keys (policy, slot, key_hash, history, pending, expires_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (policy, slot) DO UPDATE SET history = excluded.history, pending = excluded.pending, expires_at = excluded.expires_at`,
    [key.policy, key.slot, key.hash, JSON.stringify(key.history), key.pending, key.expires]);
  }
  private add(key: Key, time: number, now: number, cost = 1) {
    const window = this.windows(key.policy).at(-1)!;
    if (time > now - window.milliseconds) key.history = [...key.history, ...Array<number>(cost).fill(time)].sort((a,b) => a-b).slice(-window.maximum);
  }
  private async settle(tx: Database, reservation: DbRow, outcome: PolicyOutcome, now: number, expired = false): Promise<number | undefined> {
    const rows = await tx.all(`SELECT k.* FROM auth_policy_claims c JOIN auth_policy_keys k ON k.policy = c.policy AND k.slot = c.key_slot
      WHERE c.partition_id = ? AND c.reservation_slot = ? ORDER BY c.position`, [Number(reservation.partition_id), Number(reservation.slot)]);
    if (!rows.length || rows.length > 2) throw new AbuseUnavailable();
    await tx.run('DELETE FROM auth_policy_reservations WHERE id = ?', [String(reservation.id)]); // Cascades claims first.
    const keys = rows.map(row => this.read(row, now));
    for (const key of keys) {
      if (key.pending < 1) throw new AbuseUnavailable();
      key.pending--;
      if (reservation.mode === 'legacy' && outcome === 'success' && key.policy === 'failure-email') key.history = [];
      if (expired || (reservation.mode === 'legacy' && ['incorrect', 'request'].includes(outcome)) || (reservation.mode === 'registration' && outcome === 'success')) {
        this.add(key, expired ? Number(reservation.lease_expires_at) : now, now);
      }
      await this.save(tx, key, now);
    }
    // The fifth legacy failure/request itself reaches the historical rejection threshold.
    const retries = keys.map(key => this.retry(key, now, 1, false)).filter((v): v is number => v !== undefined);
    return retries.length ? Math.max(...retries) : undefined;
  }
  private async cleanup(tx: Database, now: number, partition: 1 | 2, inputs: readonly PolicyInput[] = []): Promise<void> {
    const expired = await tx.all('SELECT * FROM auth_policy_reservations WHERE partition_id = ? AND lease_expires_at <= ? ORDER BY lease_expires_at, slot LIMIT 8', [partition, now]);
    // Reconcile touched keys too: unrelated backlog cannot starve a returning
    // client. At most eight global + eight per dimension (24 total).
    if (expired.length) for (const input of inputs) expired.push(...await tx.all(`SELECT r.* FROM auth_policy_keys k JOIN auth_policy_claims c ON c.policy = k.policy AND c.key_slot = k.slot
      JOIN auth_policy_reservations r ON r.partition_id = c.partition_id AND r.slot = c.reservation_slot
      WHERE k.policy = ? AND k.key_hash = ? AND c.partition_id = ? AND r.lease_expires_at <= ? ORDER BY r.lease_expires_at, r.slot LIMIT 8`,
    [input.policy, this.hmac.identifier(`auth-policy:${input.policy}`, input.values), partition, now]));
    for (const row of new Map(expired.map(row => [String(row.id), row])).values()) await this.settle(tx, row, 'incorrect', now, true);
    const policies: Policy[] = partition === 2 ? ['work-ip', 'work-global'] : ['failure-email', 'failure-ip', 'reset', 'verify', 'confirm', 'resend-user', 'resend-disabled', 'register-ip', 'register-global'];
    // One indexed probe replaces up to nine empty DELETE round trips. Keep the
    // same per-scope bounds/fairness when there is actual reclamation to do.
    const reclaimable = await tx.get(`SELECT policy FROM auth_policy_keys WHERE policy IN (${policies.map(() => '?').join(',')}) AND pending = 0 AND expires_at <= ? LIMIT 1`, [...policies, now]);
    if (!reclaimable) return;
    for (const policy of policies) await tx.run(`DELETE FROM auth_policy_keys WHERE policy = ? AND slot IN
      (SELECT slot FROM auth_policy_keys WHERE policy = ? AND pending = 0 AND expires_at <= ? ORDER BY expires_at, slot LIMIT 8)`, [policy, policy, now]);
  }
  async sweep(): Promise<void> {
    await this.initialize();
    for (const partition of [1, 2] as const) await this.store(partition).transaction((tx, now) => this.cleanup(tx, now, partition));
  }
  async request<T>(inputs: readonly PolicyInput[], operation: (db: Database, now: number) => Promise<T>): Promise<T> {
    if (!inputs.length || inputs.length > 2) throw new AbuseUnavailable();
    await this.initialize();
    const result = await this.routes.transaction(async (tx, now) => {
      if (inputs.some(input => this.partition(input.policy) !== 1)) throw new AbuseUnavailable();
      await this.cleanup(tx, now, 1, inputs);
      let keys: Key[];
      try { keys = await this.keys(tx, inputs, now); } catch (error) { if (error instanceof PolicyRejected) return error; throw error; }
      const retries = keys.map(key => this.retry(key, now)).filter((v): v is number => v !== undefined);
      if (retries.length) return new PolicyRejected(Math.max(...retries));
      for (const key of keys) { this.add(key, now, now); await this.save(tx, key, now); }
      try { return await operation(tx, now); } catch (error) { throw new AbuseOperationFailure(error); }
    });
    if (result instanceof PolicyRejected) throw result;
    return result;
  }
  async begin(mode: Mode, inputs: readonly PolicyInput[], cost = 1): Promise<PolicyTicket> {
    if (!inputs.length || inputs.length > 2) throw new AbuseUnavailable();
    await this.initialize();
    const partition = mode === 'work' ? 2 : 1, store = this.store(partition);
    const result = await store.transaction(async (tx, now) => {
      await this.cleanup(tx, now, partition, inputs);
      let keys: Key[];
      try { keys = await this.keys(tx, inputs, now); } catch (error) { if (error instanceof PolicyRejected) return new PolicyRejected(error.retryAfter, mode); throw error; }
      if (keys.some(key => this.partition(key.policy) !== partition) || !Number.isInteger(cost) || cost < 1 || cost > 2) throw new AbuseUnavailable();
      const retries = keys.map(key => this.retry(key, now, mode === 'work' ? cost : 1, mode !== 'work')).filter((v): v is number => v !== undefined);
      if (mode === 'work' && keys.some(key => key.policy === 'work-global' && key.pending >= this.config.workPending)) retries.push(1);
      if (retries.length) return new PolicyRejected(Math.max(...retries), mode);
      const slot = await this.slot(tx, 'auth_policy_reservations', partition);
      if (slot === undefined) return new PolicyRejected(60, mode);
      const reservationId = randomUUID();
      // Save keys before FK claims; all dimensions are checked before writes.
      for (const key of keys) { key.pending++; if (mode === 'work') this.add(key, now, now, cost); await this.save(tx, key, now); }
      await tx.run('INSERT INTO auth_policy_reservations (partition_id, slot, id, mode, admitted_at, lease_expires_at) VALUES (?, ?, ?, ?, ?, ?)', [partition, slot, reservationId, mode, now, now + AUTH_POLICY_LEASE_MS]);
      for (const [position, key] of keys.entries()) await tx.run('INSERT INTO auth_policy_claims (partition_id, reservation_slot, position, policy, key_slot) VALUES (?, ?, ?, ?, ?)', [partition, slot, position, key.policy, key.slot]);
      return reservationId;
    });
    if (result instanceof PolicyRejected) throw result;
    const id = result;
    return { id, finish: (outcome, operation, database) => this.complete(partition, id, outcome, operation, database) };
  }
  private async complete<T>(partition: 1 | 2, id: string, outcome: PolicyOutcome, operation?: (db: Database) => Promise<T>, database?: Database): Promise<PolicyCompletion<T>> {
    return this.store(partition).transaction(async (tx, now) => {
      const row = await tx.get('SELECT * FROM auth_policy_reservations WHERE partition_id = ? AND id = ?', [partition, id]);
      if (!row) return { accepted: false };
      if (Number(row.lease_expires_at) <= now) { await this.settle(tx, row, 'incorrect', now, true); return { accepted: false }; }
      let value: T | undefined;
      if (operation) {
        try { value = await operation(tx); } catch (error) { throw new AbuseOperationFailure(error); }
        const clock = await tx.get(this.db.dialect === 'postgres' ? 'SELECT FLOOR(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint AS now' : "SELECT CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) AS now");
        if (!Number.isSafeInteger(Number(clock?.now)) || Number(clock?.now) >= Number(row.lease_expires_at)) throw new AbuseUnavailable();
      }
      const retryAfter = await this.settle(tx, row, outcome, now);
      return { accepted: true, value, retryAfter };
    }, database);
  }
  legacy(email: string | undefined, ip: string) {
    const normalized = email?.trim().toLowerCase();
    return this.begin('legacy', [...(normalized && normalized.length <= 120 ? [{ policy: 'failure-email' as const, values: [normalized] }] : []), { policy: 'failure-ip', values: [this.ip(ip)] }]);
  }
  registration(ip: string) { return this.begin('registration', [{ policy: 'register-ip', values: [this.ip(ip)] }, { policy: 'register-global', values: [] }]); }
  expensive(ip: string, cost = 1) { return this.begin('work', [{ policy: 'work-ip', values: [this.ip(ip)] }, { policy: 'work-global', values: [] }], cost); }
  private ip(ip: string): string { const canonical = normalizeClientIp(ip); if (!canonical || canonical !== ip) throw new AbuseUnavailable(); return canonical; }
}

export const TOKEN_RETENTION_MS = DAY;
export async function cleanupAuthTokens(db: Database): Promise<{ expired: number; consumed: number }> {
  return db.transaction(async tx => {
    const clock = await tx.get(db.dialect === 'postgres' ? 'SELECT FLOOR(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint AS now' : "SELECT CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) AS now");
    const now = Number(clock?.now); if (!Number.isSafeInteger(now) || now < 0) throw new AbuseUnavailable();
    const cutoff = now - TOKEN_RETENTION_MS;
    const expired = await tx.run('DELETE FROM auth_tokens WHERE id IN (SELECT id FROM auth_tokens WHERE expires_at <= ? ORDER BY expires_at, id LIMIT 64)', [cutoff]);
    const consumed = await tx.run('DELETE FROM auth_tokens WHERE id IN (SELECT id FROM auth_tokens WHERE used_at IS NOT NULL AND used_at <= ? ORDER BY used_at, id LIMIT 64)', [cutoff]);
    return { expired: expired.changes, consumed: consumed.changes };
  }, { timeoutMs: 2_000 });
}
