import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import type { Database } from './db.js';

export const CREDIT_MIGRATION = '015_course_credit_precision.postgres.sql';
export const LEGACY_CREDIT_CHECKPOINT = '578b8530c7b1f7cde5936e0eed3b647b62d45525';
export type LegacyCreditObservation = {
  version: 1; database: string; schema: string; extraFloatDigits: 1;
  courseCount: number; creditsSha256: string;
};

// Must run on a pinned transaction. Bounded batches avoid loading the course
// collection into application memory. The driver numbers match the numeric API.
export async function observeLegacyCredits(db: Database): Promise<LegacyCreditObservation> {
  const context = await db.get<{ database: string; schema: string; profile: string }>(
    "SELECT current_database() AS database, current_schema() AS schema, current_setting('extra_float_digits') AS profile");
  if (context?.profile !== '1') throw new Error('P5_CREDIT_PROFILE_INCOMPATIBLE: verify the legacy application output profile; extra_float_digits=1 is required.');
  const type = await db.get<{ type: string }>("SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute WHERE attrelid = 'courses'::regclass AND attname = 'credit_hours' AND NOT attisdropped");
  if (type?.type !== 'real') throw new Error('P5_CREDIT_LEGACY_TYPE: observation requires the original REAL column.');
  const hash = createHash('sha256');
  let courseCount = 0;
  await db.exec('DECLARE studypilot_credit_observation NO SCROLL CURSOR FOR SELECT id, credit_hours FROM courses ORDER BY id COLLATE "C"');
  try {
    for (;;) {
      const rows = await db.all<{ id: string; credit_hours: number }>('FETCH FORWARD 256 FROM studypilot_credit_observation');
      if (!rows.length) break;
      for (const row of rows) {
        const credit = Number(row.credit_hours);
        if (!Number.isFinite(credit) || credit <= 0 || credit > 12) throw new Error('P5_CREDIT_LEGACY_INVALID: owner reconciliation is required; no records were changed.');
        hash.update(JSON.stringify([row.id, credit]) + '\n');
        courseCount++;
      }
    }
  } finally { await db.exec('CLOSE studypilot_credit_observation'); }
  return { version: 1, database: context.database, schema: context.schema, extraFloatDigits: 1, courseCount, creditsSha256: hash.digest('hex') };
}

export async function prepareCreditMigration(db: Database): Promise<void> {
  // Taken before the baseline and held until schema + ledger commit. The normal
  // migrator advisory lock separately serializes application startup.
  await db.exec('LOCK TABLE courses IN ACCESS EXCLUSIVE MODE');
  const invalid = await db.get("SELECT 1 AS invalid FROM courses WHERE credit_hours IS NULL OR NOT (credit_hours > 0 AND credit_hours <= 12) LIMIT 1");
  if (invalid) throw new Error('P5_CREDIT_LEGACY_INVALID: reconcile historical credit values with the owner before retrying; schema and history are unchanged.');
  if (!await db.get('SELECT 1 AS populated FROM courses LIMIT 1')) return;
  const path = process.env.COURSE_CREDIT_LEGACY_OBSERVATION_FILE;
  let observation: unknown;
  try {
    if (!path || (await stat(path)).size > 8192) throw new Error();
    observation = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw new Error('P5_CREDIT_HISTORY_UNVERIFIED: stop writes, verify the running legacy application profile, then use scripts/observe-legacy-credits.ts to capture COURSE_CREDIT_LEGACY_OBSERVATION_FILE. Do not confirm an unknown historical profile.');
  }
  const current = await observeLegacyCredits(db);
  const supplied = observation as (Partial<LegacyCreditObservation> & { legacyCheckpoint?: string; verificationReference?: string }) | null;
  if (!supplied || supplied.legacyCheckpoint !== LEGACY_CREDIT_CHECKPOINT
    || typeof supplied.verificationReference !== 'string' || !supplied.verificationReference.trim() || supplied.verificationReference.length > 256
    || Object.keys(current).some(key => supplied[key as keyof LegacyCreditObservation] !== current[key as keyof LegacyCreditObservation])) {
    throw new Error('P5_CREDIT_HISTORY_MISMATCH: the verified database/schema, prior profile or credit fingerprint differs; stop for owner reconciliation and recapture only after verification.');
  }
  await db.exec('CREATE TEMP TABLE studypilot_credit_profile (extra_float_digits INTEGER NOT NULL CHECK (extra_float_digits = 1)) ON COMMIT DROP');
  await db.exec('INSERT INTO studypilot_credit_profile VALUES (1)');
}
