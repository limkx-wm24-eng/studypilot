import type { Express, NextFunction, Request, Response } from 'express';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { type Database, type DbRow, type DbValue } from './db.js';
import { createMailer, emailEnabled, EMAIL_UNAVAILABLE, type Mailer } from './mailer.js';
import { calendarDate, singleLineText } from './validation.js';
import { passwords, needsPasswordUpgrade, type PasswordService } from './passwords.js';
import { LoginLimits, type LoginLimiter } from './loginLimits.js';
import { AbuseUnavailable } from './abuseStore.js';
import { AuthPolicies, PolicyRejected, type PolicyTicket, type PolicyOutcome, type Policy } from './authPolicies.js';
import { clientIdentity } from './ingress.js';
export { hashPassword, checkPassword } from './passwords.js';

const COOKIE = 'sp_session';
const SESSION_DAYS = 14;
const RESET_TOKEN_MINUTES = 30;
const EMAIL_TOKEN_HOURS = 24;
const FORGOT_MESSAGE = 'If an account exists for that email, we sent a reset link.';
const RESET_INVALID_MESSAGE = 'This reset link is invalid or has expired.';
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
class RegistrationConflict extends Error {}

const credentials = z.object({ email: z.string().trim().toLowerCase().email().max(120), password: z.string().min(8).max(72) });
const loginBody = credentials.extend({ rememberMe: z.boolean().default(false) });
const registerBody = credentials.extend({ name: singleLineText.max(40).default('') });
const forgotBody = z.object({ email: credentials.shape.email });
const resetBody = z.object({ token: z.string().min(1).max(128), newPassword: credentials.shape.password });
const emailChangeBody = z.object({ newEmail: credentials.shape.email, password: z.string().max(72) });
const profileBody = z.object({
  name: singleLineText.max(40), courseType: z.enum(['', 'Degree', 'Diploma', 'Foundation']), programme: singleLineText.max(60),
  semesterWeeks: z.union([z.literal(7), z.literal(14)]), semesterStart: z.union([z.literal(''), calendarDate]),
  reminderDays: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(7)]),
}).partial();
const toUser = (row: DbRow) => ({
  id: row.id, email: row.email, name: row.name, courseType: row.course_type, programme: row.programme,
  semesterWeeks: row.semester_weeks, semesterStart: row.semester_start, reminderDays: row.reminder_days,
  emailVerified: row.email_verified_at !== null && row.email_verified_at !== undefined,
});
const readToken = (req: Request) => req.headers.cookie?.split(';').map((cookie) => cookie.trim().split('=')).find(([key]) => key === COOKIE)?.[1];
const getAttemptEmail = (body: unknown): string | undefined => {
  if (!body || typeof body !== 'object' || !('email' in body) || typeof body.email !== 'string') return undefined;
  const email = body.email.trim().toLowerCase();
  return email && email.length <= 120 ? email : undefined;
};
const getClientIp = clientIdentity;
const isUniqueConstraintViolation = (error: unknown) => {
  if (!error || typeof error !== 'object' || !('code' in error)) return false;
  return error.code === '23505' || error.code === 'ERR_SQLITE_CONSTRAINT_UNIQUE' || error.code === 'SQLITE_CONSTRAINT_UNIQUE'
    || (error.code === 'ERR_SQLITE_ERROR' && 'errcode' in error && [1555, 2067].includes(Number(error.errcode)));
};

export const makeRequireUser = (db: Database, bounded = false) => async (req: Request, res: Response, next: NextFunction) => {
  const token = readToken(req);
  const query = (database: Database) => database.get('SELECT user_id FROM sessions WHERE token_hash = ? AND expires_at > ?', [sha(token!), Date.now()]);
  const session = token ? await (bounded ? db.transaction(query, { timeoutMs: 2_000 }).catch(() => { throw new AbuseUnavailable(); }) : query(db)) : undefined;
  if (!session) return void res.status(401).json({ error: 'Please log in' });
  res.locals.userId = String(session.user_id);
  next();
};

export function authRoutes(
  app: Express,
  db: Database,
  options: { mailer?: Mailer; passwords?: PasswordService; loginLimits?: LoginLimiter; authPolicies?: AuthPolicies } = {},
) {
  const mailer = options.mailer ?? createMailer();
  const passwordService = options.passwords ?? passwords;
  const loginLimits = options.loginLimits ?? new LoginLimits(db);
  const policies = options.authPolicies ?? new AuthPolicies(db);
  const limitConsumption = (policy: Policy): import('express').RequestHandler => async (req, res, next) => {
    try { await policies.request([{ policy, values: [getClientIp(req)] }], async () => {}); }
    catch (error) {
      if (!(error instanceof PolicyRejected)) throw error;
      res.set('Retry-After', String(error.retryAfter)).status(429).json({ error: 'Too many token attempts. Try again later.' }); return;
    }
    next();
  };
  const requireUser = makeRequireUser(db, true);
  const read = <T>(operation: (database: Database) => Promise<T>) => db.transaction(operation, { timeoutMs: 2_000 }).catch(() => { throw new AbuseUnavailable(); });
  const getUser = async (id: string, database = db) => toUser((await database.get('SELECT * FROM users WHERE id = ?', [id]))!);
  const getProfile = async (id: string, database = db) => {
    const user = await getUser(id, database);
    const pending = await database.get(
      "SELECT new_email FROM auth_tokens WHERE user_id = ? AND purpose = 'change_email' AND used_at IS NULL AND expires_at > ? ORDER BY created_at DESC LIMIT 1",
      [id, Date.now()],
    );
    return { ...user, pendingEmail: pending ? String(pending.new_email) : null };
  };
  const emailExists = async (email: string, excludingUserId?: string, database?: Database) => {
    const query = (database: Database) => database.get(
    excludingUserId
      ? 'SELECT id FROM users WHERE LOWER(email) = LOWER(?) AND id != ?'
      : 'SELECT id FROM users WHERE LOWER(email) = LOWER(?)',
    excludingUserId ? [email, excludingUserId] : [email],
    );
    return Boolean(await (database ? query(database) : read(query)));
  };
  const failAuthentication = async (res: Response, ticket: PolicyTicket, status: number, message: string) => {
    const completion = await ticket.finish('incorrect');
    if (!completion.accepted) throw new AbuseUnavailable();
    const retryAfter = completion.retryAfter;
    if (retryAfter !== undefined) {
      res.set('Retry-After', String(retryAfter)).status(429).json({ error: 'Too many failed authentication attempts. Try again later.' });
      return;
    }
    res.status(status).json({ error: message });
  };
  const cancelled = (req: Request, res: Response) => res.destroyed || req.aborted;
  const ensureConnected = (req: Request, res: Response) => { if (cancelled(req, res)) throw new AbuseUnavailable(); };
  const finalize = async <T>(tickets: readonly PolicyTicket[], operation: (database: Database) => Promise<T>, database?: Database): Promise<T> => {
    if (!tickets.length) return operation(database ?? db);
    const completed = await tickets[0].finish('success', tx => finalize(tickets.slice(1), operation, tx), database);
    if (!completed.accepted) throw new AbuseUnavailable();
    return completed.value!;
  };
  const release = async (tickets: readonly PolicyTicket[], outcome: PolicyOutcome) => {
    // Release every ticket even if another store is unavailable. Failure remains
    // conservatively leased; total-work admission is never refunded.
    let failed = false;
    for (const ticket of [...tickets].reverse()) { try { await ticket.finish(outcome); } catch { failed = true; } }
    if (failed) throw new AbuseUnavailable();
  };
  const startSession = async (res: Response, userId: string, rememberMe = true, database = db) => {
    const token = randomBytes(32).toString('base64url');
    await database.run('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)', [sha(token), userId, Date.now() + SESSION_DAYS * 864e5]);
    // Publish the cookie only after the caller's transaction has committed.
    return () => res.cookie(COOKIE, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      ...(rememberMe ? { maxAge: SESSION_DAYS * 864e5 } : {}),
    });
  };
  const createAuthToken = async (userId: string, purpose: 'verify' | 'change_email', newEmail: string | null = null, database?: Database) => {
    const token = randomBytes(32).toString('base64url');
    const now = Date.now();
    const write = async (transaction: Database) => {
      const locked = await transaction.run('UPDATE users SET id = id WHERE id = ?', [userId]);
      if (!locked.changes) return false;
      await transaction.run('DELETE FROM auth_tokens WHERE user_id = ? AND purpose = ? AND used_at IS NULL', [userId, purpose]);
      await transaction.run(
        'INSERT INTO auth_tokens (id, user_id, purpose, token_hash, new_email, expires_at, used_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [randomUUID(), userId, purpose, sha(token), newEmail, now + EMAIL_TOKEN_HOURS * 60 * 60_000, null, now],
      );
      return true;
    };
    const created = database ? await write(database) : await db.transaction(write, { timeoutMs: 2_000 });
    return created ? token : undefined;
  };
  const appLink = (param: 'reset' | 'verify' | 'confirm-email', token: string) => {
    const configuredUrl = process.env.APP_URL?.trim() || (process.env.NODE_ENV === 'production' ? '' : `http://localhost:${process.env.PORT ?? 3000}`);
    if (!configuredUrl) throw new Error('APP_URL is required to send account emails');
    const appUrl = new URL(configuredUrl);
    if (appUrl.protocol !== 'https:' && appUrl.hostname !== 'localhost') throw new Error('APP_URL must use HTTPS');
    return `${appUrl.toString().replace(/\/+$/, '')}/?${param}=${token}`;
  };
  const sendLinkEmail = async (to: string, purpose: 'verify' | 'change_email', token: string) => {
    const verification = purpose === 'verify';
    const param = verification ? 'verify' : 'confirm-email';
    const subject = verification ? 'Verify your StudyPilot email' : 'Confirm your new StudyPilot email';
    const text = verification
      ? `Confirm your email address using this link. It expires in 24 hours:\n\n${appLink(param, token)}`
      : `Confirm this email address change using this link. It expires in 24 hours:\n\n${appLink(param, token)}`;
    await mailer.send({ to, subject, text });
  };
  const sendInBackground = (operation: () => Promise<unknown>, action: string) => {
    void Promise.resolve().then(operation).catch(() => console.error(`Unable to ${action}.`));
  };
  const prepareResetEmail = async (email: string, database: Database) => {
    const user = await database.get('SELECT id FROM users WHERE LOWER(email) = LOWER(?)', [email]);
    if (!user) return;
    const userId = String(user.id);
    const token = randomBytes(32).toString('base64url');
    const createdAt = Date.now();
    const created = await (async (transaction: Database) => {
      // Lock the user row so concurrent requests cannot leave two unused reset tokens.
      const locked = await transaction.run('UPDATE users SET id = id WHERE id = ?', [userId]);
      if (!locked.changes) return false;
      await transaction.run("DELETE FROM auth_tokens WHERE user_id = ? AND purpose = 'password_reset' AND used_at IS NULL", [userId]);
      await transaction.run(
        'INSERT INTO auth_tokens (id, user_id, purpose, token_hash, new_email, expires_at, used_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [randomUUID(), userId, 'password_reset', sha(token), null, createdAt + RESET_TOKEN_MINUTES * 60_000, null, createdAt],
      );
      return true;
    })(database);
    if (!created) return;
    return {
      to: email,
      subject: 'Reset your StudyPilot password',
      text: `Use this link to choose a new password. It expires in 30 minutes:\n\n${appLink('reset', token)}`,
    };
  };

  app.post('/api/auth/forgot', async (req, res) => {
    const parsed = forgotBody.safeParse(req.body);
    const email = parsed.success ? parsed.data.email : getAttemptEmail(req.body);
    const ip = getClientIp(req);
    let ticket: PolicyTicket | undefined;
    let settled = false;
    let result: Awaited<ReturnType<typeof prepareResetEmail>>;
    try {
      ticket = await policies.legacy(email, ip);
      const admitted = ticket;
      // Settle the request before deciding issuance, within the same transaction.
      // The historical fifth request suppresses delivery but keeps generic 200.
      result = await policies.routes.transaction(async tx => {
        const completed = await admitted.finish('request', undefined, tx);
        if (!completed.accepted) throw new AbuseUnavailable();
        if (completed.retryAfter !== undefined || !emailEnabled(mailer) || !parsed.success) return undefined;
        return prepareResetEmail(parsed.data.email, tx);
      });
      settled = true;
    } catch {
      // Known-only token failures must not turn generic recovery into an
      // account-existence oracle. Fail closed for issuance, keep generic 200.
      result = undefined;
    } finally { if (ticket && !settled) await release([ticket], cancelled(req, res) ? 'cancelled' : 'infrastructure').catch(() => {}); }
    res.json({ message: emailEnabled(mailer) ? FORGOT_MESSAGE : EMAIL_UNAVAILABLE });
    if (result) sendInBackground(() => mailer.send(result), 'process password reset email');
  });

  app.post('/api/auth/reset', limitConsumption('reset'), async (req, res) => {
    const parsed = resetBody.safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ error: RESET_INVALID_MESSAGE });
    const tokenHash = sha(parsed.data.token);
    // Check before expensive work, then re-check atomically after hashing. A full
    // hash queue must not consume the token or hold a database transaction open.
    const account = await db.transaction(tx => tx.get("SELECT u.password_hash FROM auth_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ? AND t.purpose = 'password_reset' AND t.used_at IS NULL AND t.expires_at > ?", [tokenHash, Date.now()]), { timeoutMs: 2_000 }).catch(() => { throw new AbuseUnavailable(); });
    if (!account) {
      return void res.status(400).json({ error: RESET_INVALID_MESSAGE });
    }
    const originalHash = String(account.password_hash);
    ensureConnected(req, res);
    const work = await policies.expensive(getClientIp(req));
    let settled = false;
    try {
      ensureConnected(req, res);
      const nextHash = await passwordService.hashForReset(parsed.data.newPassword, originalHash);
      const now = Date.now();
      const reset = await finalize([work], async (transaction) => {
        ensureConnected(req, res);
        const token = await transaction.get(
          "SELECT id, user_id FROM auth_tokens WHERE token_hash = ? AND purpose = 'password_reset' AND used_at IS NULL AND expires_at > ?",
          [tokenHash, now],
        );
        if (!token) return false;
        // A concurrent password/profile change invalidates this attempt without
        // consuming its token. No KDF work occurs while holding this row lock.
        const locked = await transaction.run('UPDATE users SET id = id WHERE id = ? AND password_hash = ?', [token.user_id as string, originalHash]);
        if (locked.changes !== 1) return false;
        const marked = await transaction.run(
          "UPDATE auth_tokens SET used_at = ? WHERE id = ? AND purpose = 'password_reset' AND used_at IS NULL AND expires_at > ?",
          [now, token.id as string, now],
        );
        if (marked.changes !== 1) return false;
        await transaction.run('UPDATE users SET password_hash = ? WHERE id = ?', [nextHash, token.user_id as string]);
        await transaction.run('DELETE FROM sessions WHERE user_id = ?', [token.user_id as string]);
        return true;
      });
      settled = true;
      if (!reset) return void res.status(400).json({ error: RESET_INVALID_MESSAGE });
      res.json({ message: 'Password updated.' });
    } finally { if (!settled) await release([work], cancelled(req, res) ? 'cancelled' : 'infrastructure'); }
  });

  app.post('/api/auth/verify-email', limitConsumption('verify'), async (req, res) => {
    const parsed = z.object({ token: z.string().min(1).max(128) }).safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ error: 'This verification link is invalid or has expired.' });
    const now = Date.now();
    const verified = await read(async (transaction) => {
      const token = await transaction.get(
        "SELECT id, user_id FROM auth_tokens WHERE token_hash = ? AND purpose = 'verify' AND used_at IS NULL AND expires_at > ?",
        [sha(parsed.data.token), now],
      );
      if (!token) return false;
      const locked = await transaction.run('UPDATE users SET id = id WHERE id = ?', [token.user_id as string]);
      if (locked.changes !== 1) return false;
      const marked = await transaction.run(
        "UPDATE auth_tokens SET used_at = ? WHERE id = ? AND purpose = 'verify' AND used_at IS NULL AND expires_at > ?",
        [now, token.id as string, now],
      );
      if (marked.changes !== 1) return false;
      const updated = await transaction.run(
        'UPDATE users SET email_verified_at = ? WHERE id = ?',
        [now, token.user_id as string],
      );
      return updated.changes === 1;
    });
    if (!verified) return void res.status(400).json({ error: 'This verification link is invalid or has expired.' });
    res.json({ message: 'Email verified.' });
  });

  app.post('/api/auth/resend-verification', async (req, res, next) => {
    if (emailEnabled(mailer)) return next();
    // Do not inspect accounts or sessions when nothing can be delivered.
    try {
      await policies.request([{ policy: 'resend-disabled', values: [getClientIp(req)] }], async () => {});
      res.status(202).json({ message: EMAIL_UNAVAILABLE });
    } catch (error) {
      if (!(error instanceof PolicyRejected)) throw error;
      res.set('Retry-After', String(error.retryAfter)).status(429).json({ message: EMAIL_UNAVAILABLE });
    }
  }, requireUser, async (_req, res) => {
    const userId = String(res.locals.userId);
    const user = await read(tx => tx.get('SELECT email, email_verified_at FROM users WHERE id = ?', [userId]));
    if (!user) return void res.status(401).json({ error: 'Please log in' });
    if (user.email_verified_at !== null && user.email_verified_at !== undefined) {
      return void res.status(409).json({ error: 'Email already verified.' });
    }
    let token: string | undefined;
    try { token = await policies.request([{ policy: 'resend-user', values: [userId] }], tx => createAuthToken(userId, 'verify', null, tx)); }
    catch (error) {
      if (!(error instanceof PolicyRejected)) throw error;
      return void res.set('Retry-After', String(error.retryAfter)).status(429).json({ error: `Please wait ${error.retryAfter} seconds before requesting another verification email.` });
    }
    if (!token) return void res.status(401).json({ error: 'Please log in' });
    res.status(202).json({ message: 'Verification email sent.' });
    sendInBackground(() => sendLinkEmail(String(user.email), 'verify', token), 'send email verification message');
  });

  app.post('/api/auth/confirm-email-change', limitConsumption('confirm'), async (req, res) => {
    const parsed = z.object({ token: z.string().min(1).max(128) }).safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ error: 'This email confirmation link is invalid or has expired.' });
    const now = Date.now();
    const cookieToken = readToken(req);
    let oldEmail = '';
    const result = await db.transaction(async (transaction) => {
      const token = await transaction.get(
        "SELECT id, user_id, new_email FROM auth_tokens WHERE token_hash = ? AND purpose = 'change_email' AND used_at IS NULL AND expires_at > ?",
        [sha(parsed.data.token), now],
      );
      if (!token || typeof token.new_email !== 'string') return 'invalid';
      const userId = String(token.user_id);
      const locked = await transaction.run('UPDATE users SET id = id WHERE id = ?', [userId]);
      if (locked.changes !== 1) return 'invalid';
      const user = await transaction.get('SELECT email FROM users WHERE id = ?', [userId]);
      if (!user) return 'invalid';
      const newEmail = String(token.new_email);
      if (await emailExists(newEmail, userId, transaction)) return 'taken';
      const marked = await transaction.run(
        "UPDATE auth_tokens SET used_at = ? WHERE id = ? AND purpose = 'change_email' AND used_at IS NULL AND expires_at > ?",
        [now, token.id as string, now],
      );
      if (marked.changes !== 1) return 'invalid';
      const updated = await transaction.run('UPDATE users SET email = ?, email_verified_at = ? WHERE id = ?', [newEmail, now, userId]);
      if (updated.changes !== 1) return 'invalid';
      oldEmail = String(user.email);
      const activeSession = cookieToken
        ? await transaction.get('SELECT token_hash FROM sessions WHERE token_hash = ? AND user_id = ? AND expires_at > ?', [sha(cookieToken), userId, now])
        : undefined;
      if (activeSession) await transaction.run('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?', [userId, activeSession.token_hash as string]);
      else await transaction.run('DELETE FROM sessions WHERE user_id = ?', [userId]);
      return 'confirmed';
    }, { timeoutMs: 2_000 }).catch(error => {
      if (isUniqueConstraintViolation(error)) return 'taken';
      throw new AbuseUnavailable();
    });
    if (result === 'taken') return void res.status(409).json({ error: 'That email is already registered.' });
    if (result !== 'confirmed') return void res.status(400).json({ error: 'This email confirmation link is invalid or has expired.' });
    res.json({ message: 'Email address confirmed.' });
    if (emailEnabled(mailer)) sendInBackground(
      () => mailer.send({ to: oldEmail, subject: 'Your StudyPilot email was changed', text: 'The email address for your StudyPilot account was changed. If you did not make this change, please reset your password.' }),
      'send email change notice',
    );
  });

  app.post('/api/auth/register', async (req, res) => {
    const email = getAttemptEmail(req.body);
    const ip = getClientIp(req);
    const failure = await policies.legacy(email, ip);
    const tickets: PolicyTicket[] = [failure];
    let completed = false;
    try {
      const parsed = registerBody.safeParse(req.body);
      if (!parsed.success) { await failAuthentication(res, failure, 400, 'Enter a valid email and a password of 8 to 72 characters'); completed = true; return; }
      if (await emailExists(parsed.data.email)) { await failAuthentication(res, failure, 409, 'That email is already registered'); completed = true; return; }
      ensureConnected(req, res);
      tickets.push(await policies.registration(ip));
      tickets.push(await policies.expensive(ip));
      ensureConnected(req, res);
      const id = randomUUID();
      const passwordHash = await passwordService.hash(parsed.data.password);
      let result: { verificationToken: string | undefined; setCookie: () => void; profile: Awaited<ReturnType<typeof getProfile>> };
      try {
        result = await finalize(tickets, async transaction => {
          ensureConnected(req, res);
          try { await transaction.run('INSERT INTO users (id, email, name, password_hash) VALUES (?, ?, ?, ?)', [id, parsed.data.email, parsed.data.name, passwordHash]); }
          catch (error) { if (isUniqueConstraintViolation(error)) throw new RegistrationConflict(); throw error; }
          const verificationToken = emailEnabled(mailer) ? await createAuthToken(id, 'verify', null, transaction) : undefined;
          const setCookie = await startSession(res, id, true, transaction);
          return { verificationToken, setCookie, profile: await getProfile(id, transaction) };
        });
        completed = true;
      } catch (error) {
        if (!(error instanceof RegistrationConflict)) throw error;
        // The losing unique insert rolled back every policy/session mutation.
        return await failAuthentication(res, failure, 409, 'That email is already registered');
      }
      result.setCookie();
      res.status(201).json(result.profile);
      if (result.verificationToken) sendInBackground(() => sendLinkEmail(parsed.data.email, 'verify', result.verificationToken!), 'send email verification message');
    } finally { if (!completed) await release(tickets, cancelled(req, res) ? 'cancelled' : 'infrastructure'); }
  });

  app.post('/api/auth/login', async (req, res) => {
    const email = getAttemptEmail(req.body);
    const ip = getClientIp(req);
    const ticket = await loginLimits.begin(email, ip);
    const reject = (retryAfter?: number) => {
      if (retryAfter !== undefined) res.set('Retry-After', String(retryAfter));
      res.status(retryAfter === undefined ? 401 : 429).json({ error: retryAfter === undefined ? 'Invalid email or password' : 'Too many failed authentication attempts. Try again later.' });
    };
    if ('retryAfter' in ticket) return reject(ticket.retryAfter);
    let settled = false;
    let work: PolicyTicket | undefined;
    let workSettled = false;
    try {
      const parsed = loginBody.safeParse(req.body);
      const row = parsed.success ? await db.transaction(tx => tx.get('SELECT * FROM users WHERE email = ?', [parsed.data.email]), { timeoutMs: 2_000 })
        .catch(() => { throw new AbuseUnavailable(); }) : undefined;
      const originalHash = row ? String(row.password_hash) : undefined;
      ensureConnected(req, res);
      if (parsed.success) work = await policies.expensive(ip, originalHash && needsPasswordUpgrade(originalHash) ? 2 : 1);
      ensureConnected(req, res);
      const passwordMatches = parsed.success && await passwordService.verifyLogin(parsed.data.password, originalHash);
      if (!parsed.success || !row || !passwordMatches) {
        const completion = await ticket.finish('incorrect'); settled = true;
        if (work) { const charged = await work.finish('success'); workSettled = true; if (!charged.accepted) throw new AbuseUnavailable(); }
        if (!completion.accepted) throw new AbuseUnavailable();
        return reject(completion.retryAfter);
      }
      if (res.destroyed || req.aborted) {
        await ticket.finish('cancelled'); settled = true;
        throw new AbuseUnavailable();
      }
      // Verification releases its permit before a separate upgrade acquires one.
      const nextHash = needsPasswordUpgrade(originalHash!) ? await passwordService.hash(parsed.data.password) : originalHash!;
      const completed = await ticket.commit(async (transaction) => finalize(work ? [work] : [], async transaction => {
        if (res.destroyed || req.aborted) throw new AbuseUnavailable();
        const matched = await transaction.run('UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = ?', [nextHash, row.id as string, originalHash!]);
        if (!matched.changes) return { authenticated: false };
        // The row lock and session insert make a concurrent reset either precede
        // this login (which fails) or follow it (revoking this session too).
        const profile = await getProfile(String(row.id), transaction);
        const setCookie = await startSession(res, String(row.id), parsed.data.rememberMe, transaction);
        return { authenticated: true, value: { setCookie, profile } };
      }, transaction));
      settled = true;
      workSettled = true;
      if (!completed.accepted) throw new AbuseUnavailable();
      if (!completed.value) return reject(completed.retryAfter);
      completed.value.setCookie();
      res.json(completed.value.profile);
    } finally {
      // Cancellation/infrastructure errors are not incorrect credentials. If
      // release itself fails, the persisted lease remains conservative.
      try { if (work && !workSettled) await release([work], cancelled(req, res) ? 'cancelled' : 'infrastructure'); }
      finally { if (!settled) await ticket.finish(cancelled(req, res) ? 'cancelled' : 'infrastructure'); }
    }
  });

  app.post('/api/auth/logout', async (req, res) => {
    const token = readToken(req);
    if (token) await db.run('DELETE FROM sessions WHERE token_hash = ?', [sha(token)]);
    res.clearCookie(COOKIE).status(204).end();
  });
  app.get('/api/auth/me', requireUser, async (_req, res) => { res.json(await getProfile(res.locals.userId)); });
  app.patch('/api/auth/email', requireUser, async (req, res) => {
    if (!emailEnabled(mailer)) return void res.status(503).json({ error: EMAIL_UNAVAILABLE });
    const parsed = emailChangeBody.safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ error: 'Enter a valid email and password' });

    const userId = String(res.locals.userId);
    const user = await read(tx => tx.get('SELECT email, password_hash FROM users WHERE id = ?', [userId]));
    if (!user) return void res.status(401).json({ error: 'Please log in' });
    const currentEmail = String(user.email).trim().toLowerCase();
    const ip = getClientIp(req);
    const failure = await policies.legacy(currentEmail, ip);
    const tickets: PolicyTicket[] = [failure];
    let completed = false;
    try {
      ensureConnected(req, res);
      const work = await policies.expensive(ip); tickets.push(work);
      ensureConnected(req, res);
      if (!await passwordService.verify(parsed.data.password, String(user.password_hash))) {
        const result = await failure.finish('incorrect');
        if (!result.accepted) throw new AbuseUnavailable();
        const charged = await work.finish('success');
        if (!charged.accepted) throw new AbuseUnavailable();
        completed = true;
        return void res.status(401).json({ error: 'Incorrect password' });
      }
      const result = await finalize(tickets, async transaction => {
        ensureConnected(req, res);
        const locked = await transaction.run('UPDATE users SET id = id WHERE id = ? AND password_hash = ?', [userId, String(user.password_hash)]);
        if (!locked.changes) return { status: 401 as const, error: 'Please log in' };
        if (parsed.data.newEmail === currentEmail) return { status: 400 as const, error: 'That is already your email' };
        if (await emailExists(parsed.data.newEmail, userId, transaction)) return { status: 409 as const, error: 'That email is already registered' };
        const token = await createAuthToken(userId, 'change_email', parsed.data.newEmail, transaction);
        return token ? { status: 202 as const, token } : { status: 401 as const, error: 'Please log in' };
      });
      completed = true;
      if (result.status !== 202) return void res.status(result.status).json({ error: result.error });
      res.status(202).json({ message: 'Check your new inbox to confirm.', pendingEmail: parsed.data.newEmail });
      sendInBackground(() => sendLinkEmail(parsed.data.newEmail, 'change_email', result.token), 'send email change confirmation');
    } finally { if (!completed) await release(tickets, cancelled(req, res) ? 'cancelled' : 'infrastructure'); }
  });
  app.patch('/api/auth/me', requireUser, async (req, res) => {
    const parsed = profileBody.safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ error: 'Invalid profile details' });
    const columns = { name: 'name', courseType: 'course_type', programme: 'programme', semesterWeeks: 'semester_weeks', semesterStart: 'semester_start', reminderDays: 'reminder_days' } as const;
    const keys = (Object.keys(parsed.data) as (keyof typeof columns)[]).filter((key) => key in columns);
    if (keys.length) await db.run(`UPDATE users SET ${keys.map((key) => `${columns[key]} = ?`).join(', ')} WHERE id = ?`, [...keys.map((key) => parsed.data[key] as DbValue), res.locals.userId]);
    res.json(await getProfile(res.locals.userId));
  });
  app.delete('/api/auth/me', requireUser, async (_req, res) => {
    await db.run('DELETE FROM users WHERE id = ?', [res.locals.userId]);
    res.clearCookie(COOKIE).status(204).end();
  });
}

export async function deleteExpiredSessions(db: Database): Promise<void> {
  await db.run('DELETE FROM sessions WHERE expires_at <= ?', [Date.now()]);
}
