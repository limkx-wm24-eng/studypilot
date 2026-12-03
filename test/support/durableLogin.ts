import { mkdtemp, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, type Database } from '../../src/db.js';
import { loadAbuseConfig } from '../../src/abuseStore.js';
import { openTestDb, openTestPeer, testDialect } from './database.js';

export const syntheticAbuseConfig = () => loadAbuseConfig({ AUTH_RATE_LIMIT_KEY: '17'.repeat(32) });
export const clockedDatabase = (db: Database, clock: () => number): Database => ({
  dialect: db.dialect,
  all: db.all.bind(db), get: db.get.bind(db), run: db.run.bind(db), exec: db.exec.bind(db), close: async () => {},
  transaction: (operation, options) => db.transaction(tx => operation({ ...tx, get: async (sql, args = []) => {
    if (sql.includes(' AS now') && (sql.includes('clock_timestamp()') || sql.includes("julianday('now')"))) return { now: clock() } as any;
    return tx.get(sql, args);
  } }), options),
});

export async function durableTestPair(through?: number) {
  if (testDialect === 'postgres') {
    const db = await openTestDb(through), peer = await openTestPeer(db);
    return { db, peer, path: undefined, async close() { await peer.close(); await db.close(); } };
  }
  const directory = await mkdtemp(join(tmpdir(), 'studypilot-abuse-test-'));
  const path = join(directory, 'synthetic.sqlite');
  const db = await openDb(path, { databaseUrl: '', migrationsThrough: through });
  const peer = await openDb(path, { databaseUrl: '', migrationsThrough: through });
  return { db, peer, path, async close() {
    await peer.close(); await db.close();
    for (const file of [path, path + '-wal', path + '-shm', path + '-journal']) await rm(file, { force: true });
    await rmdir(directory);
  } };
}
