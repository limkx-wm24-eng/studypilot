import { createApp } from './app.js';
import { deleteExpiredSessions } from './auth.js';
import { openDb } from './db.js';
import { loadIngressConfig } from './ingress.js';
import { loadAbuseConfig } from './abuseStore.js';
import { LoginLimits } from './loginLimits.js';
import { AuthPolicies, cleanupAuthTokens, loadPolicyConfig } from './authPolicies.js';

const ingress = loadIngressConfig(); // Reject invalid topology before opening a database.
const abuse = loadAbuseConfig();
const policyConfig = loadPolicyConfig(); // Explicit production capacity decisions before DB access.
const port = Number(process.env.PORT ?? 3000);
const db = await openDb(process.env.DB_PATH ?? 'studypilot.db');
const loginLimits = new LoginLimits(db, abuse);
const authPolicies = new AuthPolicies(db, policyConfig, abuse);
try { await loginLimits.initialize(); await authPolicies.initialize(); }
catch { await db.close(); throw new Error('Durable authentication state could not be initialized'); }
await deleteExpiredSessions(db);
const sessionCleanup = setInterval(() => {
  void deleteExpiredSessions(db).catch((error: unknown) => {
    console.error('Failed to delete expired sessions:', error);
  });
}, 60 * 60 * 1000);
sessionCleanup.unref();
let sweeping = false;
const abuseCleanup = setInterval(() => {
  if (sweeping) return;
  sweeping = true;
  void (async () => { await loginLimits.sweep(); await authPolicies.sweep(); })().catch(() => {
    // Admission remains fail-closed and performs the same bounded cleanup.
  }).finally(() => { sweeping = false; });
}, 30_000);
abuseCleanup.unref();
let tokenSweeping = false;
const tokenCleanup = setInterval(() => {
  if (tokenSweeping) return;
  tokenSweeping = true;
  void cleanupAuthTokens(db).catch(() => {}).finally(() => { tokenSweeping = false; });
}, 60_000);
tokenCleanup.unref();
createApp(db, { ingress, loginLimits, authPolicies }).listen(port, () => {
  console.log(`StudyPilot is running on http://localhost:${port}`);
});
