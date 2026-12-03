import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Pool, type PoolClient } from 'pg';
import { CREDIT_MIGRATION, prepareCreditMigration } from './creditStorage.js';

export type DbValue = SQLInputValue;
export type DbRow = Record<string, unknown>;
export type TransactionOptions = { timeoutMs: number };

export interface Database {
  readonly dialect?: 'sqlite' | 'postgres';
  all<T extends DbRow = DbRow>(sql: string, values?: readonly DbValue[]): Promise<T[]>;
  get<T extends DbRow = DbRow>(sql: string, values?: readonly DbValue[]): Promise<T | undefined>;
  run(sql: string, values?: readonly DbValue[]): Promise<{ changes: number }>;
  exec(sql: string): Promise<void>;
  transaction<T>(operation: (db: Database) => Promise<T>, options?: TransactionOptions): Promise<T>;
  close(): Promise<void>;
}

class SqliteDatabase implements Database {
  readonly dialect = 'sqlite' as const;
  private transactionTail: Promise<void> = Promise.resolve();

  constructor(private readonly db: DatabaseSync) {}

  private async read<T>(operation: () => T): Promise<T> {
    const deadline = performance.now() + 2_000;
    for (;;) {
      if (performance.now() >= deadline) throw new Error('Database read wait expired');
      const tail = this.transactionTail;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([tail, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Database read wait expired')), Math.max(1, deadline - performance.now()));
        })]);
      } finally { clearTimeout(timer); }
      if (tail !== this.transactionTail) continue;
      try { return operation(); }
      catch (error) {
        const busy = typeof error === 'object' && error !== null && 'errcode' in error && [5, 6].includes(Number(error.errcode) & 255);
        if (!busy || performance.now() >= deadline) throw error;
        // Another process may briefly hold SQLite's commit/exclusive lock.
        // Yield; a synchronous SQLite busy_timeout would freeze health probes.
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
  }

  async all<T extends DbRow>(sql: string, values: readonly DbValue[] = []): Promise<T[]> {
    return this.read(() => this.db.prepare(sql).all(...values) as T[]);
  }

  async get<T extends DbRow>(sql: string, values: readonly DbValue[] = []): Promise<T | undefined> {
    return this.read(() => this.db.prepare(sql).get(...values) as T | undefined);
  }

  async run(sql: string, values: readonly DbValue[] = []): Promise<{ changes: number }> {
    await this.transactionTail;
    return { changes: Number(this.db.prepare(sql).run(...values).changes) };
  }

  async exec(sql: string): Promise<void> {
    await this.transactionTail;
    this.db.exec(sql);
  }

  async transaction<T>(operation: (db: Database) => Promise<T>, options?: TransactionOptions): Promise<T> {
    const previous = this.transactionTail;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    // A timed-out waiter must not let later transactions overtake the holder.
    this.transactionTail = previous.then(() => gate);
    const deadline = options ? performance.now() + options.timeoutMs : Infinity;
    const transactionDb: Database = {
      dialect: this.dialect,
      all: async <R extends DbRow>(sql: string, values: readonly DbValue[] = []) => this.db.prepare(sql).all(...values) as R[],
      get: async <R extends DbRow>(sql: string, values: readonly DbValue[] = []) => this.db.prepare(sql).get(...values) as R | undefined,
      run: async (sql: string, values: readonly DbValue[] = []) => ({ changes: Number(this.db.prepare(sql).run(...values).changes) }),
      exec: async (sql: string) => { this.db.exec(sql); },
      transaction: async <R>(nested: (db: Database) => Promise<R>) => nested(transactionDb),
      close: async () => {},
    };
    try {
      if (options) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try { await Promise.race([previous, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Database transaction wait expired')), options.timeoutMs); })]); }
        finally { clearTimeout(timer); }
      } else await previous;
      for (;;) {
        try { this.db.exec('BEGIN IMMEDIATE'); break; }
        catch (error) {
          const busy = typeof error === 'object' && error !== null && 'errcode' in error && [5, 6].includes(Number(error.errcode) & 255);
          if (!options || !busy || performance.now() >= deadline) throw error;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      }
      try {
        const result = await operation(transactionDb);
        if (performance.now() > deadline) throw new Error('Database transaction deadline expired');
        for (;;) {
          if (performance.now() > deadline) throw new Error('Database transaction deadline expired');
          try { this.db.exec('COMMIT'); break; }
          catch (error) {
            const busy = typeof error === 'object' && error !== null && 'errcode' in error && [5, 6].includes(Number(error.errcode) & 255);
            if (!options || !busy || performance.now() >= deadline) throw error;
            // SQLITE_BUSY leaves this transaction active. Retry only COMMIT,
            // never the operation, while the independent reader clears.
            await new Promise(resolve => setTimeout(resolve, 10));
          }
        }
        return result;
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    } finally {
      release();
    }
  }

  async close(): Promise<void> {
    await this.transactionTail;
    this.db.close();
  }
}

class PostgresDatabase implements Database {
  readonly dialect = 'postgres' as const;
  constructor(private readonly pool: Pool) {}

  private async connect(): Promise<PoolClient> {
    const client = await this.pool.connect();
    let connectionError: Error | undefined;
    const onError = (error: Error) => { connectionError = error; };
    client.on('error', onError);
    try { await verifyPostgresPrecision(client); if (connectionError) throw connectionError; return client; }
    catch (error) { client.release(true); throw error; }
    finally { client.removeListener('error', onError); }
  }

  private async use<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.connect();
    let failed = false;
    let rejectConnection!: (error: Error) => void;
    const connectionLost = new Promise<never>((_, reject) => { rejectConnection = reject; });
    const onError = (error: Error) => { failed = true; rejectConnection(error); };
    client.on('error', onError);
    try { return await Promise.race([operation(client), connectionLost]); }
    catch (error) { failed = true; throw error; } // Match pg Pool.query's discard-on-error behavior.
    finally { client.removeListener('error', onError); client.release(failed); }
  }

  private query(client: Pool | PoolClient, sql: string, values: readonly DbValue[] = []) {
    let index = 0;
    // Route SQL uses one neutral placeholder syntax; only this adapter knows PostgreSQL uses $1, $2, ... .
    const postgresSql = sql.replace(/\?/g, () => `$${++index}`);
    return client.query(postgresSql, [...values]);
  }

  async all<T extends DbRow>(sql: string, values: readonly DbValue[] = []): Promise<T[]> {
    return this.use(async client => (await this.query(client, sql, values)).rows as T[]);
  }

  async get<T extends DbRow>(sql: string, values: readonly DbValue[] = []): Promise<T | undefined> {
    return this.use(async client => (await this.query(client, sql, values)).rows[0] as T | undefined);
  }

  async run(sql: string, values: readonly DbValue[] = []): Promise<{ changes: number }> {
    return this.use(async client => ({ changes: (await this.query(client, sql, values)).rowCount ?? 0 }));
  }

  async exec(sql: string): Promise<void> {
    await this.use(async client => { await client.query(sql); });
  }

  async transaction<T>(operation: (db: Database) => Promise<T>, options?: TransactionOptions): Promise<T> {
    // New clients are initialized by onConnect. Reused-client verification below
    // belongs inside the existing checked-out transaction deadline.
    const client = await this.pool.connect();
    let released = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const discard = () => { if (!released) { released = true; client.release(true); } };
    let rejectConnection!: (error: Error) => void;
    const connectionLost = new Promise<never>((_, reject) => { rejectConnection = reject; });
    const onClientError = (error: Error) => { discard(); rejectConnection(error); };
    client.on('error', onClientError);
    const transactionDb: Database = {
      dialect: this.dialect,
      all: async <R extends DbRow>(sql: string, values: readonly DbValue[] = []) => (await this.query(client, sql, values)).rows as R[],
      get: async <R extends DbRow>(sql: string, values: readonly DbValue[] = []) => (await this.query(client, sql, values)).rows[0] as R | undefined,
      run: async (sql: string, values: readonly DbValue[] = []) => ({ changes: (await this.query(client, sql, values)).rowCount ?? 0 }),
      exec: async (sql: string) => { await client.query(sql); },
      transaction: async <R>(nested: (db: Database) => Promise<R>) => nested(transactionDb),
      close: async () => {},
    };
    try {
      const work = async () => {
        try { await verifyPostgresPrecision(client); }
        catch (error) { discard(); throw error; }
        await client.query('BEGIN');
        if (options) await client.query("SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $1, true), set_config('idle_in_transaction_session_timeout', $1, true)", [`${options.timeoutMs}ms`]);
        const result = await operation(transactionDb);
        await client.query('COMMIT');
        return result;
      };
      if (!options) return await Promise.race([work(), connectionLost]);
      // Bound the entire checked-out operation, including lost network replies.
      // Destroy a timed-out connection; never return a live transaction to the pool.
      return await Promise.race([work(), connectionLost, new Promise<never>((_, reject) => {
        timer = setTimeout(() => { discard(); reject(new Error('Database transaction deadline expired')); }, options.timeoutMs);
      })]);
    } catch (error) {
      if (options || released) discard(); // Disconnect rolls back; the result may be uncertain after COMMIT, so no cookie is published.
      else await client.query('ROLLBACK');
      throw error;
    } finally {
      clearTimeout(timer);
      client.removeListener('error', onClientError);
      if (!released) client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

const migrationsPath = fileURLToPath(new URL('../migrations/', import.meta.url));

// Only these historical, single-column SQLite upgrades may predate the ledger.
const legacyColumns: Record<string, [string, string, string, number, string | null]> = {
  '002_users_semester_weeks.sql': ['users', 'semester_weeks', 'INTEGER', 1, '14'],
  '003_users_semester_start.sql': ['users', 'semester_start', 'TEXT', 1, "''"],
  '004_classes_created_at.sql': ['classes', 'created_at', 'BIGINT', 1, '0'],
  '005_tasks_created_at.sql': ['tasks', 'created_at', 'BIGINT', 1, '0'],
  '006_users_reminder_days.sql': ['users', 'reminder_days', 'INTEGER', 1, '1'],
  '009_users_email_verified_at.sql': ['users', 'email_verified_at', 'BIGINT', 0, null],
};
const normalizedSql = (sql: string) => sql.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').trim().replace(/;$/, '');
async function existingLegacyColumn(db: Database, file: string): Promise<boolean> {
  const expected = legacyColumns[file];
  if (!expected) return false;
  const [table, name, type, required, defaultValue] = expected;
  const column = (await db.all(`PRAGMA table_info("${table}")`)).find((row) => row.name === name);
  if (!column) return false;
  if (String(column.type).toUpperCase() !== type || Number(column.notnull) !== required || Number(column.pk) !== 0 || column.dflt_value !== defaultValue) {
    throw new Error(`Legacy SQLite column ${table}.${name} does not match migration ${file}`);
  }
  return true;
}

async function prepareSqliteGuards(db: Database, file: string, sql: string) {
  if (!['010_class_name_limit.sqlite.sql', '012_class_name_guard_repair.sqlite.sql'].includes(file)) return;
  for (const name of ['classes_name_insert_limit', 'classes_name_update_limit']) {
    const trigger = await db.get("SELECT tbl_name, sql FROM sqlite_master WHERE type = 'trigger' AND name = ?", [name]);
    if (!trigger) continue;
    if (trigger.tbl_name !== 'classes') throw new Error('Unexpected table for a SQLite class-name guard');
    if (file.startsWith('010_')) {
      // Recover only a canonical fragment left by the old non-atomic 010 runner.
      // Arbitrary duplicate objects/definitions still fail without recording 010.
      const definition = [...sql.matchAll(/CREATE TRIGGER ([a-z_]+)[\s\S]+?END;/g)].find((match) => match[1] === name)?.[0];
      if (!definition || normalizedSql(String(trigger.sql)) !== normalizedSql(definition)) throw new Error('Unexpected definition for an unrecorded SQLite class-name guard');
      await db.exec(`DROP TRIGGER "${name}"`);
    }
  }
}

export async function migrate(db: Database, dialect: 'sqlite' | 'postgres', through = Infinity): Promise<void> {
  const files = (await readdir(migrationsPath)).filter((file) => /^\d+_.+\.sql$/.test(file)
    && Number(file.split('_')[0]) <= through
    && (!/\.(sqlite|postgres)\.sql$/.test(file) || file.endsWith(`.${dialect}.sql`))).sort();
  const sources = await Promise.all(files.map(async (file) => ({ file, sql: await readFile(`${migrationsPath}/${file}`, 'utf8') })));
  const deadline = performance.now() + 15_000;
  for (;;) {
    try {
      await db.transaction(async (transaction) => {
        if (dialect === 'postgres') {
          await transaction.exec("SET LOCAL lock_timeout = '15s'; SET LOCAL statement_timeout = '60s'");
          // One transaction/pinned connection, including ledger initialization.
          // Database + schema scope keeps disposable test schemas independent.
          await transaction.get("SELECT pg_advisory_xact_lock(hashtext('studypilot:migrations:' || current_database()), hashtext(current_schema()))");
        }
        await transaction.exec('CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)');
        for (const { file, sql } of sources) {
          if (await transaction.get('SELECT id FROM schema_migrations WHERE id = ?', [file])) continue;
          if (dialect === 'postgres' && file === CREDIT_MIGRATION) await prepareCreditMigration(transaction);
          if (dialect === 'sqlite') await prepareSqliteGuards(transaction, file, sql);
          if (dialect !== 'sqlite' || !await existingLegacyColumn(transaction, file)) await transaction.exec(sql);
          await transaction.run('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)', [file, Date.now()]);
        }
      });
      return;
    } catch (error) {
      const busy = dialect === 'sqlite' && typeof error === 'object' && error !== null && 'errcode' in error && [5, 6].includes(Number(error.errcode));
      if (!busy) throw error;
      if (performance.now() >= deadline) throw new Error('SQLite migration startup remained busy for 15 seconds');
      // Yield rather than synchronously waiting on another in-process connection.
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

async function verifyPostgresPrecision(client: PoolClient): Promise<void> {
  const result = await client.query(precisionQuery('SHOW extra_float_digits'));
  if (result.rows[0]?.extra_float_digits !== '1') throw new Error('P5_CREDIT_PROFILE_INCOMPATIBLE: PostgreSQL connection requires extra_float_digits=1.');
}

// Supported by installed pg; its QueryConfig typings omit the per-query timeout.
const precisionQuery = (text: string) => ({ text, query_timeout: 5_000 });

export async function openDb(path = ':memory:', options: { databaseUrl?: string; migrationsThrough?: number } = {}): Promise<Database> {
  const databaseUrl = options.databaseUrl ?? process.env.DATABASE_URL;
  const database = databaseUrl
    ? new PostgresDatabase(new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 5_000,
      // pg 8.23 awaits this supported hook before making a new/replacement client
      // available. Its rejected promise prevents checkout; no async event race.
      onConnect: async client => {
        await client.query(precisionQuery('SET extra_float_digits = 1'));
        await verifyPostgresPrecision(client as PoolClient);
      },
    }).on('error', () => {
      // Idle failed clients are removed by pg. Active requests report bounded,
      // generic failures; never log connection details or crash on an idle event.
    }))
    : new SqliteDatabase(new DatabaseSync(path, { enableForeignKeyConstraints: true }));
  try {
    await migrate(database, databaseUrl ? 'postgres' : 'sqlite', options.migrationsThrough);
  } catch (error) {
    await database.close();
    throw error;
  }
  return database;
}
