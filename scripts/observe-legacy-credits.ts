// Read-only observation using the legacy application's connection configuration.
// Never import openDb here: the candidate enforces a NEW profile on connection.
import { Pool } from 'pg';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { LEGACY_CREDIT_CHECKPOINT, observeLegacyCredits } from '../src/creditStorage.js';
import type { Database, DbRow } from '../src/db.js';

export async function captureLegacyObservation(databaseUrl: string, output: string, verificationReference: string): Promise<void> {
  if (!verificationReference?.trim() || verificationReference.length > 256) throw new Error('P5_CREDIT_HISTORY_UNVERIFIED: a reference to independently verified legacy application/profile evidence is required.');
  const pool = new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 5_000, max: 1 });
  pool.on('error', () => {});
  const client = await pool.connect();
  try {
    await client.query("BEGIN; SET LOCAL lock_timeout='15s'; SET LOCAL statement_timeout='60s'");
    await client.query('LOCK TABLE courses IN SHARE MODE');
    const read = {
      get: async <T extends DbRow>(sql: string) => (await client.query(sql)).rows[0] as T | undefined,
      all: async <T extends DbRow>(sql: string) => (await client.query(sql)).rows as T[],
      exec: async (sql: string) => { await client.query(sql); },
    } as Database;
    const observation = await observeLegacyCredits(read);
    await client.query('COMMIT');
    // No IDs, individual credits, credentials or course fields in the manifest.
    await writeFile(output, JSON.stringify({ ...observation, legacyCheckpoint: LEGACY_CREDIT_CHECKPOINT, verificationReference }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
  finally { client.release(); await pool.end(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const output = process.argv[2];
    if (!process.env.DATABASE_URL || !output || !process.argv[3]) throw new Error('usage');
    await captureLegacyObservation(process.env.DATABASE_URL, resolve(output), process.argv[3]);
    console.log('Legacy credit observation captured. Use only after independently verifying the running legacy application uses this exact connection profile and stopping course writes.');
  } catch {
    console.error('P5_CREDIT_OBSERVATION_FAILED: verify the legacy connection configuration uses extra_float_digits=1 and REAL credits; reconcile invalid values; supply a new private output path. No profile was changed or records edited.');
    process.exitCode = 1;
  }
}
