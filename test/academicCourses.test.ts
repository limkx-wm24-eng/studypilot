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
  for (const [creditHours, postgresValue] of [[0.25, 0.25], [0.3333333333333333, 0.33333334], [1e-20, 1e-20], [12, 12]]) {
    const response = await send('POST', '/api/courses', { ...body, creditHours });
    // Historical PostgreSQL REAL has single precision. Preserve its existing
    // stored/read value; do not pretend a schema-free change recovers lost digits.
    assert.equal(response.status, 201); assert.equal((await response.json()).creditHours, testDialect === 'postgres' ? postgresValue : creditHours);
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
    ...[0, -1, 12.0001, '', null, NaN, Infinity, -Infinity].map(creditHours => ({ creditHours })),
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
