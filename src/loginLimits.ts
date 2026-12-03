import { randomUUID } from 'node:crypto';
import type { Database, DbRow } from './db.js';
import { AbuseStore, AbuseUnavailable, AbuseOperationFailure, type AbuseConfig } from './abuseStore.js';
import { normalizeClientIp } from './ingress.js';

export const LOGIN_WINDOW_MS = 15 * 60_000;
export const LOGIN_LEASE_MS = 60_000;
export const LOGIN_MAX_KEYS = 4096; // Per dimension, shared by the deployment.
export const LOGIN_MAX_RESERVATIONS = 8192;
export const LOGIN_CLEANUP_RESERVATIONS = 8;
export const LOGIN_CLEANUP_KEYS = 64;
type Scope = 'login-pair' | 'login-ip';
export type LoginOutcome = 'success' | 'incorrect' | 'cancelled' | 'infrastructure';
export type LoginCompletion<T = unknown> = { accepted: boolean; retryAfter?: number; value?: T };
export interface LoginReservation {
  readonly id: string;
  finish(outcome: LoginOutcome): Promise<LoginCompletion>;
  commit<T>(operation: (db: Database) => Promise<{ authenticated: boolean; value?: T }>): Promise<LoginCompletion<T>>;
}
export interface LoginLimiter { begin(email: string | undefined, ip: string): Promise<{ retryAfter: number } | LoginReservation> }
type Key = { scope: Scope; slot: number; hash: string; failures: number[]; pending: number; expires: number };
type Reservation = { id: string; pair: number; ip: number; expires: number };
const limit = (scope: Scope) => scope === 'login-pair' ? 5 : 30;
const reservation = (row: DbRow): Reservation => ({ id: String(row.id), pair: Number(row.pair_slot), ip: Number(row.ip_slot), expires: Number(row.lease_expires_at) });

export class LoginLimits implements LoginLimiter {
  readonly store: AbuseStore;
  constructor(db: Database, config?: AbuseConfig) { this.store = new AbuseStore(db, config); }
  initialize() { return this.store.initialize(); }
  async sweep(): Promise<void> { await this.store.transaction((tx, now) => this.cleanup(tx, now)); }

  private read(row: DbRow, now: number): Key {
    const scope = row.scope as Scope;
    const raw: unknown = JSON.parse(String(row.failures));
    if (!Array.isArray(raw) || raw.length > limit(scope) || raw.some(t => !Number.isSafeInteger(t) || t < 0)) throw new AbuseUnavailable();
    return { scope, slot: Number(row.slot), hash: String(row.key_hash), pending: Number(row.pending), expires: Number(row.expires_at), failures: raw.filter(t => t > now - LOGIN_WINDOW_MS).sort((a,b) => a-b) };
  }
  private async key(tx: Database, scope: Scope, slot: number, now: number): Promise<Key> {
    const row = await tx.get('SELECT * FROM auth_abuse_keys WHERE scope = ? AND slot = ?', [scope, slot]);
    if (!row) throw new AbuseUnavailable();
    return this.read(row, now);
  }
  private retry(key: Key, now: number, includePending: boolean): number | undefined {
    if (key.failures.length >= limit(key.scope)) return Math.max(1, Math.ceil((key.failures[0] + LOGIN_WINDOW_MS - now) / 1000));
    return includePending && key.failures.length + key.pending >= limit(key.scope) ? 1 : undefined;
  }
  private async save(tx: Database, key: Key): Promise<void> {
    if (key.pending === 0 && key.failures.length === 0) {
      await tx.run('DELETE FROM auth_abuse_keys WHERE scope = ? AND slot = ?', [key.scope, key.slot]);
      return;
    }
    if (key.pending === 0) key.expires = key.failures[key.failures.length - 1] + LOGIN_WINDOW_MS;
    await tx.run('UPDATE auth_abuse_keys SET failures = ?, pending = ?, expires_at = ? WHERE scope = ? AND slot = ?',
      [JSON.stringify(key.failures), key.pending, key.expires, key.scope, key.slot]);
  }
  private addFailure(key: Key, time: number, now: number) {
    if (time > now - LOGIN_WINDOW_MS) key.failures = [...key.failures, time].sort((a,b) => a-b).slice(-limit(key.scope));
  }
  private async settle(tx: Database, row: Reservation, now: number, outcome: LoginOutcome, failureTime = now): Promise<number | undefined> {
    const pair = await this.key(tx, 'login-pair', row.pair, now), ip = await this.key(tx, 'login-ip', row.ip, now);
    const removed = await tx.run('DELETE FROM auth_abuse_reservations WHERE id = ?', [row.id]);
    if (removed.changes !== 1 || pair.pending < 1 || ip.pending < 1) throw new AbuseUnavailable();
    pair.pending--; ip.pending--;
    if (outcome === 'success') pair.failures = [];
    if (outcome === 'incorrect') { this.addFailure(pair, failureTime, now); this.addFailure(ip, failureTime, now); }
    await this.save(tx, pair); await this.save(tx, ip);
    const retries = [this.retry(pair, now, false), this.retry(ip, now, false)].filter((v): v is number => v !== undefined);
    return retries.length ? Math.max(...retries) : undefined;
  }
  private async cleanup(tx: Database, now: number, ipSlot?: number): Promise<void> {
    // At most 30 targeted expired reservations + 8 global ones per admission.
    const rows = await tx.all('SELECT * FROM auth_abuse_reservations WHERE lease_expires_at <= ? ORDER BY lease_expires_at, slot LIMIT 8', [now]);
    if (ipSlot !== undefined) rows.push(...await tx.all('SELECT * FROM auth_abuse_reservations WHERE ip_slot = ? AND lease_expires_at <= ? ORDER BY lease_expires_at, slot LIMIT 30', [ipSlot, now]));
    for (const raw of new Map(rows.map(row => [String(row.id), row])).values()) {
      const expired = reservation(raw);
      await this.settle(tx, expired, now, 'incorrect', expired.expires);
    }
    for (const scope of ['login-pair', 'login-ip']) await tx.run(`DELETE FROM auth_abuse_keys WHERE scope = ? AND slot IN
      (SELECT slot FROM auth_abuse_keys WHERE scope = ? AND pending = 0 AND expires_at <= ? ORDER BY expires_at, slot LIMIT 32)`, [scope, scope, now]);
  }
  private async freeSlot(tx: Database, scope?: Scope): Promise<number | undefined> {
    const table = scope ? 'auth_abuse_keys' : 'auth_abuse_reservations';
    const max = scope ? LOGIN_MAX_KEYS : LOGIN_MAX_RESERVATIONS;
    const where = scope ? 'scope = ? AND ' : '';
    const matching = scope ? 'n.scope = p.scope AND ' : '';
    const cursor = scope === 'login-pair' ? 'pair_cursor' : scope === 'login-ip' ? 'ip_cursor' : 'reservation_cursor';
    const control = await tx.get(`SELECT ${cursor} AS cursor FROM auth_abuse_control WHERE id = 1`);
    const next = Number(control?.cursor);
    if (Number.isInteger(next) && next >= 0 && next < max && !await tx.get(`SELECT slot FROM ${table} WHERE ${where}slot = ?`, scope ? [scope, next] : [next])) {
      await tx.run(`UPDATE auth_abuse_control SET ${cursor} = ? WHERE id = 1`, [(next + 1) % max]);
      return next;
    }
    const row = await tx.get(`SELECT MIN(candidate) AS slot FROM (
      SELECT 0 AS candidate WHERE NOT EXISTS (SELECT 1 FROM ${table} WHERE ${where}slot = 0)
      UNION ALL SELECT p.slot + 1 AS candidate FROM ${table} p WHERE ${where}p.slot < ${max - 1}
      AND NOT EXISTS (SELECT 1 FROM ${table} n WHERE ${matching}n.slot = p.slot + 1)) vacancies`, scope ? [scope, scope] : []);
    if (row?.slot === null || row?.slot === undefined) return undefined;
    const slot = Number(row.slot);
    await tx.run(`UPDATE auth_abuse_control SET ${cursor} = ? WHERE id = 1`, [(slot + 1) % max]);
    return slot;
  }
  async begin(email: string | undefined, ip: string): Promise<{ retryAfter: number } | LoginReservation> {
    const canonical = normalizeClientIp(ip);
    if (!canonical || canonical !== ip) throw new AbuseUnavailable();
    const normalized = email?.trim().toLowerCase();
    const hashes = [this.store.config.identifier('login-pair', [normalized && normalized.length <= 120 ? normalized : '', canonical]), this.store.config.identifier('login-ip', [canonical])];
    const result = await this.store.transaction<{ retryAfter: number } | { id: string }>(async (tx, now) => {
      const existingIp = await tx.get('SELECT slot FROM auth_abuse_keys WHERE scope = ? AND key_hash = ?', ['login-ip', hashes[1]]);
      await this.cleanup(tx, now, existingIp ? Number(existingIp.slot) : undefined);
      const keys: Key[] = [];
      for (const [index, scope] of (['login-pair', 'login-ip'] as const).entries()) {
        const existing = await tx.get('SELECT * FROM auth_abuse_keys WHERE scope = ? AND key_hash = ?', [scope, hashes[index]]);
        if (existing) keys.push(this.read(existing, now));
        else {
          const slot = await this.freeSlot(tx, scope);
          if (slot === undefined) return { retryAfter: 60 };
          keys.push({ scope, slot, hash: hashes[index], failures: [], pending: 0, expires: now + LOGIN_LEASE_MS + LOGIN_WINDOW_MS });
        }
      }
      const retries = keys.map(key => this.retry(key, now, true)).filter((v): v is number => v !== undefined);
      if (retries.length) return { retryAfter: Math.max(...retries) };
      const slot = await this.freeSlot(tx);
      if (slot === undefined) return { retryAfter: 60 };
      for (const key of keys) {
        key.pending++; key.expires = Math.max(key.expires, now + LOGIN_LEASE_MS + LOGIN_WINDOW_MS);
        await tx.run(`INSERT INTO auth_abuse_keys (scope, slot, key_hash, failures, pending, expires_at) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT (scope, slot) DO UPDATE SET failures = excluded.failures, pending = excluded.pending, expires_at = excluded.expires_at`,
        [key.scope, key.slot, key.hash, JSON.stringify(key.failures), key.pending, key.expires]);
      }
      const id = randomUUID();
      await tx.run('INSERT INTO auth_abuse_reservations (slot, id, pair_slot, ip_slot, admitted_at, lease_expires_at) VALUES (?, ?, ?, ?, ?, ?)',
        [slot, id, keys[0].slot, keys[1].slot, now, now + LOGIN_LEASE_MS]);
      return { id };
    });
    if ('retryAfter' in result) return result;
    const id = result.id;
    return { id, finish: outcome => this.complete(id, outcome), commit: operation => this.complete(id, 'success', operation) };
  }
  async complete<T>(id: string, outcome: LoginOutcome, operation?: (db: Database) => Promise<{ authenticated: boolean; value?: T }>): Promise<LoginCompletion<T>> {
    return this.store.transaction(async (tx, now) => {
      const raw = await tx.get('SELECT * FROM auth_abuse_reservations WHERE id = ?', [id]);
      if (!raw) return { accepted: false };
      const row = reservation(raw);
      if (row.expires <= now) { await this.settle(tx, row, now, 'incorrect', row.expires); return { accepted: false }; }
      let value: T | undefined;
      if (operation) {
        let completed: { authenticated: boolean; value?: T };
        try { completed = await operation(tx); }
        catch (error) { throw new AbuseOperationFailure(error); }
        outcome = completed.authenticated ? 'success' : 'incorrect';
        value = completed.authenticated ? completed.value : undefined;
        const clock = await tx.get(this.store.db.dialect === 'postgres'
          ? 'SELECT FLOOR(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint AS now'
          : "SELECT CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) AS now");
        if (Number(clock?.now) >= row.expires) throw new AbuseUnavailable();
      }
      const retryAfter = await this.settle(tx, row, now, outcome);
      return { accepted: true, retryAfter, value };
    });
  }
}
