import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LoginLimits } from '../src/loginLimits.js';
import { openTestDb, testDialect } from './support/database.js';
import { clockedDatabase, syntheticAbuseConfig } from './support/durableLogin.js';

test(`login limits (${testDialect}): pair lockout, unrelated pairs, success reset, aggregate preservation and expiry`, async () => {
  let now = 1_000_000;
  const db = await openTestDb(), limits = new LoginLimits(clockedDatabase(db, () => now), syntheticAbuseConfig());
  const failed = async (email: string, ip: string) => {
    const ticket = await limits.begin(email, ip); assert.ok('finish' in ticket);
    return (await ticket.finish('incorrect')).retryAfter;
  };
  try {
    for (let i = 0; i < 4; i++) assert.equal(await failed('a@example.test', '192.0.2.1'), undefined);
    assert.equal(await failed('a@example.test', '192.0.2.1'), 900);
    assert.deepEqual(await limits.begin('a@example.test', '192.0.2.1'), { retryAfter: 900 });
    const legitimate = await limits.begin('a@example.test', '192.0.2.2'); assert.ok('finish' in legitimate); await legitimate.finish('success');
    assert.deepEqual(await limits.begin('a@example.test', '192.0.2.1'), { retryAfter: 900 });
    for (let i = 0; i < 4; i++) await failed('a@example.test', '192.0.2.2');
    const success = await limits.begin('a@example.test', '192.0.2.2'); assert.ok('finish' in success); await success.finish('success');
    for (let i = 0; i < 4; i++) assert.equal(await failed('a@example.test', '192.0.2.2'), undefined);
    for (let i = 0; i < 22; i++) await failed(`other-${i}@example.test`, '192.0.2.2');
    assert.deepEqual(await limits.begin('fresh@example.test', '192.0.2.2'), { retryAfter: 900 });
    now += 15 * 60_000;
    for (const [email, ip] of [['a@example.test', '192.0.2.1'], ['fresh@example.test', '192.0.2.2']]) {
      const expired = await limits.begin(email, ip); assert.ok('finish' in expired); await expired.finish('success');
    }
  } finally { await db.close(); }
});

test(`login limits (${testDialect}): pending attempts reserve pair/IP capacity; cancellation does not count as failure`, async () => {
  const db = await openTestDb(), limits = new LoginLimits(db, syntheticAbuseConfig());
  try {
    const pending = await Promise.all(Array.from({ length: 5 }, () => limits.begin('same@example.test', '192.0.2.1')));
    assert.ok('retryAfter' in await limits.begin('same@example.test', '192.0.2.1'));
    for (const ticket of pending) { assert.ok('finish' in ticket); await ticket.finish('cancelled'); }
    const next = await limits.begin('same@example.test', '192.0.2.1'); assert.ok('finish' in next); await next.finish('success');
    for (let i = 0; i < 4; i++) { const failed = await limits.begin('busy@example.test', '192.0.2.2'); assert.ok('finish' in failed); await failed.finish('incorrect'); }
    const inFlight = await limits.begin('busy@example.test', '192.0.2.2'); assert.ok('finish' in inFlight);
    assert.deepEqual(await limits.begin('busy@example.test', '192.0.2.2'), { retryAfter: 1 });
    await inFlight.finish('infrastructure');
    const all = await Promise.all(Array.from({ length: 30 }, (_, i) => limits.begin(`pair-${i}@example.test`, '192.0.2.1')));
    assert.ok(all.every(ticket => 'finish' in ticket));
    assert.ok('retryAfter' in await limits.begin('overflow@example.test', '192.0.2.1'));
    for (const ticket of all) if ('finish' in ticket) await ticket.finish('cancelled');
  } finally { await db.close(); }
});

test(`login limits (${testDialect}): 4096 retained keys are bounded; cleanup reclaims expiry without evicting active limits`, async () => {
  let now = 1_000_000;
  const db = await openTestDb(), limits = new LoginLimits(clockedDatabase(db, () => now), syntheticAbuseConfig());
  try {
    for (let i = 0; i < 4096; i++) {
      const ticket = await limits.begin(`bounded-${i}@example.test`, `198.18.${i >> 8}.${i & 255}`); assert.ok('finish' in ticket); await ticket.finish('incorrect');
    }
    assert.equal(Number((await db.get('SELECT COUNT(*) AS count FROM auth_abuse_keys'))!.count), 8192);
    assert.equal(Number((await db.get('SELECT COUNT(*) AS count FROM auth_abuse_reservations'))!.count), 0);
    assert.deepEqual(await limits.begin('overflow@example.test', '203.0.113.1'), { retryAfter: 60 });
    const retained = await db.all('SELECT scope,slot,key_hash,failures FROM auth_abuse_keys ORDER BY scope,slot');
    assert.deepEqual(await limits.begin('another@example.test', '203.0.113.2'), { retryAfter: 60 });
    assert.ok(JSON.stringify(await db.all('SELECT scope,slot,key_hash,failures FROM auth_abuse_keys ORDER BY scope,slot')) === JSON.stringify(retained), 'Capacity pressure changed retained security state');
    now += 900_001;
    const reclaimed = await limits.begin('overflow@example.test', '203.0.113.1'); assert.ok('finish' in reclaimed); await reclaimed.finish('success');
    assert.equal(Number((await db.get('SELECT COUNT(*) AS count FROM auth_abuse_keys'))!.count), 8128);
  } finally { await db.close(); }
});
