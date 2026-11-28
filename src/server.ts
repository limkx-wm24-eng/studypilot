import { createApp } from './app.js';
import { deleteExpiredSessions } from './auth.js';
import { openDb } from './db.js';
import { loadIngressConfig } from './ingress.js';
import { loadAbuseConfig } from './abuseStore.js';
import { LoginLimits } from './loginLimits.js';

const ingress = loadIngressConfig(); // Reject invalid topology before opening a database.
const abuse = loadAbuseConfig();
const port = Number(process.env.PORT ?? 3000);
const db = await openDb(process.env.DB_PATH ?? 'studypilot.db');
const loginLimits = new LoginLimits(db, abuse);
try { await loginLimits.initialize(); }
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
  void loginLimits.sweep().catch(() => {
    // Admission remains fail-closed and performs the same bounded cleanup.
  }).finally(() => { sweeping = false; });
}, 30_000);
abuseCleanup.unref();
createApp(db, { ingress, loginLimits }).listen(port, () => {
  console.log(`StudyPilot is running on http://localhost:${port}`);
});
