import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.js';
import { openDb, type Database } from '../src/db.js';
import { openTestDb, openTestPeer, testDialect } from './support/database.ts';
import { startSyntheticIngress, syntheticIngressConfig } from './support/syntheticIngress.ts';
import { LETTER_GRADES } from '../src/academic/gradeScale.ts';
import { isCourseCredit } from '../src/academic/gradeScale.ts';
import { calculateGpa, numericInput } from '../web/src/gradeCalc.ts';

let db: Database, owner: Database | undefined, directory: string | undefined, path: string;
let server: Awaited<ReturnType<typeof startSyntheticIngress>>, alice: string, bob: string;
const body = { semesterLabel: 'Synthetic semester α', courseName: 'Synthetic course β', creditHours: 0.1, grade: 'F' };
const send = (method: string, endpoint: string, data?: unknown, cookie = alice) => fetch(server.base + endpoint, {
  method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: data === undefined ? undefined : JSON.stringify(data),
});
const serve = () => startSyntheticIngress(createApp(db, { ingress: syntheticIngressConfig(), mailer: { enabled: false, async send() { throw new Error('Synthetic academic tests must not send email.'); } } }));
const reopen = () => owner ? openTestPeer(owner) : openDb(path, { databaseUrl: '' });
before(async () => {
  if (testDialect === 'postgres') { owner = await openTestDb(); db = await openTestPeer(owner); }
  else { directory = await mkdtemp(join(tmpdir(), 'studypilot-academic-test-')); path = join(directory, 'synthetic.sqlite'); db = await reopen(); }
  server = await serve();
  for (const who of ['alice', 'bob']) {
    const response = await send('POST', '/api/auth/register', { email: `synthetic-${who}-${randomUUID()}@example.test`, password: 'synthetic-password-123' }, '');
    assert.equal(response.status, 201);
    const cookie = response.headers.getSetCookie()[0].split(';')[0];
    if (who === 'alice') alice = cookie; else bob = cookie;
  }
});
after(async () => {
  if (server) await server.close();
  if (db) await db.close();
  if (owner) await owner.close();
  if (directory) {
    for (const file of [path, path + '-wal', path + '-shm', path + '-journal']) await rm(file, { force: true });
    await rmdir(directory);
  }
});

test(`P5-02/08/09 (${testDialect}) course API accepts every shared grade, null and fractional credits`, async () => {
  for (const grade of [...LETTER_GRADES, null]) {
    const response = await send('POST', '/api/courses', { ...body, grade });
    assert.equal(response.status, 201);
    const row = await response.json(); assert.equal(typeof row.id, 'string');
    assert.deepEqual(row, { ...body, grade, id: row.id });
  }
  for (const creditHours of [0.25, 0.3333333333333333, 1e-20, 12]) {
    const response = await send('POST', '/api/courses', { ...body, creditHours });
    // The old REAL rounding expectation is retained in creditStorage.test.ts as
    // a legacy migration regression. New writes preserve the accepted number.
    assert.equal(response.status, 201); assert.equal((await response.json()).creditHours, creditHours);
  }
});

test(`P5-02 (${testDialect}) passing, F and null transitions preserve credits and labels`, async () => {
  const created = await send('POST', '/api/courses', { ...body, grade: 'A' }); assert.equal(created.status, 201);
  const row = await created.json();
  for (const grade of ['F', 'B', 'F', null]) {
    const response = await send('PATCH', `/api/courses/${row.id}`, { grade }); assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ...body, grade, id: row.id });
  }
  const changed = await send('PATCH', `/api/courses/${row.id}`, { courseName: 'Synthetic renamed course' });
  assert.equal(changed.status, 200); assert.equal((await changed.json()).creditHours, 0.1);
});

test(`P5-08/09/10 (${testDialect}) create and patch reject unsupported grades and invalid credits`, async () => {
  const created = await send('POST', '/api/courses', body); assert.equal(created.status, 201); const row = await created.json();
  for (const patch of [
    ...['A+', 'A-', 'B-', 'C−', 'D', '', 'toString', 0].map(grade => ({ grade })),
    ...[0, -0, -1, 12.0001, 12.000000000000002, 13, '', '3', '1e-400', '1e999', null, NaN, Infinity, -Infinity].map(creditHours => ({ creditHours })),
  ]) {
    assert.equal((await send('POST', '/api/courses', { ...body, ...patch })).status, 400);
    assert.equal((await send('PATCH', `/api/courses/${row.id}`, patch)).status, 400);
  }
  const { creditHours: _credits, ...missingCredits } = body;
  assert.equal((await send('POST', '/api/courses', missingCredits)).status, 400);
  assert.equal((await send('PATCH', `/api/courses/${row.id}`, { semesterLabel: body.semesterLabel })).status, 200);
  const rows = await (await send('GET', '/api/courses')).json();
  assert.deepEqual(rows.find((item: { id: string }) => item.id === row.id), row);
});

const creditMatrix = [1, 3, 6, 12, 0.1, 0.2, 0.25, 0.5, 1.25,
  0.3333333333333333, 1.2345678901234567, 1e-20, 1e-40, 1e-46, 1e-100,
  Number.MIN_VALUE, 2.2250738585072014e-308, 11.999999999999998];
for (const creditHours of creditMatrix) test(`P5-11 (${testDialect}) create/read/update/reopen preserves ${creditHours}`, async () => {
  const input = { ...body, creditHours, grade: 'F' };
  const created = await send('POST', '/api/courses', input); assert.equal(created.status, 201);
  const row = await created.json(); assert.deepEqual(row, { ...input, id: row.id });
  assert.ok(Object.is(row.creditHours, creditHours)); assert.ok(row.creditHours > 0);
  const other = await send('POST', '/api/courses', { ...body, creditHours: 2 }); assert.equal(other.status, 201);
  const second = await other.json();
  const patched = await send('PATCH', `/api/courses/${second.id}`, { creditHours, courseName: 'Synthetic precision update', semesterLabel: 'Synthetic updated semester', grade: null });
  assert.equal(patched.status, 200); const changed = await patched.json(); assert.ok(Object.is(changed.creditHours, creditHours)); assert.equal(changed.grade, null);
  assert.equal(changed.courseName, 'Synthetic precision update'); assert.equal(changed.semesterLabel, 'Synthetic updated semester');
  const unrelated = await send('PATCH', `/api/courses/${row.id}`, { courseName: 'Synthetic unrelated edit' });
  assert.equal(unrelated.status, 200); assert.ok(Object.is((await unrelated.json()).creditHours, creditHours));
  const ledger = await db.all('SELECT * FROM schema_migrations ORDER BY id');
  await server.close(); await db.close(); db = await reopen(); server = await serve();
  const read = await send('GET', '/api/courses'); assert.equal(read.status, 200); const rows = await read.json();
  for (const id of [row.id, second.id]) assert.ok(Object.is(rows.find((r: { id: string }) => r.id === id).creditHours, creditHours));
  assert.equal(rows.find((r: { id: string }) => r.id === row.id).grade, 'F');
  assert.equal(rows.find((r: { id: string }) => r.id === second.id).grade, null);
  const asA = [{ ...row, grade: 'A' }];
  assert.deepEqual(calculateGpa([{ ...asA[0], creditHours: rows.find((r: { id: string }) => r.id === row.id).creditHours }]), calculateGpa(asA));
  assert.equal(calculateGpa(asA).gpa, 4);
  assert.deepEqual(await db.all('SELECT * FROM schema_migrations ORDER BY id'), ledger);
  if (testDialect === 'postgres') {
    assert.equal((await db.get("SELECT pg_typeof(credit_hours)::text AS type FROM courses WHERE id=?", [row.id]))?.type, 'double precision');
  } else {
    assert.equal((await db.all('PRAGMA table_info(courses)')).find(r => r.name === 'credit_hours')?.type, 'REAL');
    assert.ok(!ledger.some(r => String(r.id).startsWith('015_')));
  }
  for (const id of [row.id, second.id]) assert.equal((await send('DELETE', `/api/courses/${id}`)).status, 204);
});

test(`P5-11 (${testDialect}) direct validation rejects nonfinite/underflow/overflow independently of JSON`, () => {
  for (const value of [0, -0, -1, 12.000000000000002, 13, NaN, Infinity, -Infinity, null, undefined, '3']) assert.equal(isCourseCredit(value), false);
  for (const value of ['1e999', '1e-400', 'NaN', 'Infinity']) assert.equal(numericInput(value), null);
});

test(`P5-11 (${testDialect}) database write failures return no success and retain unrelated fields`, async () => {
  const created = await send('POST', '/api/courses', body); assert.equal(created.status, 201); const row = await created.json();
  const before = await db.all('SELECT * FROM courses ORDER BY id');
  if (testDialect === 'postgres') await db.exec(`CREATE FUNCTION synthetic_credit_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.credit_hours=2.222 THEN RAISE EXCEPTION 'Synthetic credit write failure'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER synthetic_credit_failure BEFORE INSERT OR UPDATE ON courses FOR EACH ROW EXECUTE FUNCTION synthetic_credit_failure()`);
  else await db.exec(`CREATE TRIGGER synthetic_credit_insert_failure BEFORE INSERT ON courses WHEN NEW.credit_hours=2.222 BEGIN SELECT RAISE(ABORT,'Synthetic credit write failure'); END;
    CREATE TRIGGER synthetic_credit_update_failure BEFORE UPDATE ON courses WHEN NEW.credit_hours=2.222 BEGIN SELECT RAISE(ABORT,'Synthetic credit write failure'); END;`);
  try {
    const badCreate = await send('POST', '/api/courses', { ...body, creditHours: 2.222 });
    assert.equal(badCreate.status, 500); assert.deepEqual(await badCreate.json(), { error: 'Server error' });
    const badPatch = await send('PATCH', `/api/courses/${row.id}`, { creditHours: 2.222, courseName: 'Must not apply', grade: 'A' });
    assert.equal(badPatch.status, 500); assert.deepEqual(await badPatch.json(), { error: 'Server error' });
    assert.deepEqual(await db.all('SELECT * FROM courses ORDER BY id'), before);
    const invalidPatch = await send('PATCH', `/api/courses/${row.id}`, { creditHours: 0, courseName: 'Must not apply', grade: 'A' });
    assert.equal(invalidPatch.status, 400); assert.deepEqual(await db.all('SELECT * FROM courses ORDER BY id'), before);
  } finally {
    if (testDialect === 'postgres') await db.exec('DROP TRIGGER synthetic_credit_failure ON courses; DROP FUNCTION synthetic_credit_failure()');
    else await db.exec('DROP TRIGGER synthetic_credit_insert_failure; DROP TRIGGER synthetic_credit_update_failure');
  }
});

test(`P5 (${testDialect}) failed course ownership remains isolated`, async () => {
  const created = await send('POST', '/api/courses', body); assert.equal(created.status, 201); const row = await created.json();
  assert.deepEqual(await (await send('GET', '/api/courses', undefined, bob)).json(), []);
  assert.equal((await send('PATCH', `/api/courses/${row.id}`, { grade: 'A' }, bob)).status, 404);
  assert.equal((await send('DELETE', `/api/courses/${row.id}`, undefined, bob)).status, 404);
  assert.equal((await send('GET', '/api/courses', undefined, '')).status, 401);
  assert.equal((await send('DELETE', `/api/courses/${row.id}`)).status, 204);
});

test(`P5 (${testDialect}) physical database reopen preserves F, original grades, fractional credits and migration history`, async () => {
  const created = await send('POST', '/api/courses', body); assert.equal(created.status, 201); const failed = await created.json();
  const before = await (await send('GET', '/api/courses')).json();
  const ledger = await db.all('SELECT * FROM schema_migrations ORDER BY id');
  await server.close(); await db.close(); db = await reopen(); server = await serve();
  const response = await send('GET', '/api/courses'); assert.equal(response.status, 200);
  const rows = await response.json(); assert.deepEqual(rows, before);
  assert.deepEqual(rows.find((row: { id: string }) => row.id === failed.id), failed);
  assert.deepEqual(await db.all('SELECT * FROM schema_migrations ORDER BY id'), ledger);
});
