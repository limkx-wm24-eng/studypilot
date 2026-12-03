import { mkdtemp, writeFile, rm, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { after } from 'node:test';
import type { Database } from '../../src/db.js';
import { LEGACY_CREDIT_CHECKPOINT, observeLegacyCredits } from '../../src/creditStorage.js';

const owned: string[] = [];
after(async () => {
  for (const directory of owned) {
    await rm(join(directory, 'observation.json'), { force: true });
    await rmdir(directory);
  }
});

// These synthetic legacy fixtures were written/read with the known profile 1.
// This helper is not an operator confirmation for an unknown real database.
export async function syntheticCreditObservation(db: Database) {
  const measured = await db.transaction(async tx => {
    await tx.exec('LOCK TABLE courses IN SHARE MODE');
    return observeLegacyCredits(tx);
  });
  const observation = { ...measured, legacyCheckpoint: LEGACY_CREDIT_CHECKPOINT, verificationReference: 'synthetic-local-profile-1' };
  const directory = await mkdtemp(join(tmpdir(), 'studypilot-credit-observation-'));
  owned.push(directory);
  const path = join(directory, 'observation.json');
  await writeFile(path, JSON.stringify(observation));
  process.env.COURSE_CREDIT_LEGACY_OBSERVATION_FILE = path;
  return { path, observation };
}
