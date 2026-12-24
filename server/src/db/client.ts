/**
 * A tiny database interface with two backends:
 *  - `pg` Pool when DATABASE_URL is set (Neon in production)
 *  - PGlite (Postgres compiled to WASM, in-process) for local dev and tests
 * Both speak real Postgres SQL, so the same queries run everywhere.
 */
import pg from 'pg';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { config } from '../config';

export interface Queryable {
  query<T = any>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export interface Db extends Queryable {
  /** Run `fn` inside one transaction; rolls back if it throws. */
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

function fromPool(url: string): Db {
  const pool = new pg.Pool({
    connectionString: url,
    max: 10,
    ssl: /@(localhost|127\.0\.0\.1)[:/]/.test(url) ? undefined : { rejectUnauthorized: true },
    connectionTimeoutMillis: 15_000, // a sleeping Neon database needs a moment to wake
    idleTimeoutMillis: 30_000,
  });
  // Neon closes idle connections when it sleeps. Without this listener, that
  // 'error' event would crash the whole process; the pool replaces the connection itself.
  pool.on('error', (e) => console.warn('[db] idle connection closed:', e.message));
  return {
    query: (sql, params) => pool.query(sql, params as any[]) as any,
    async tx(fn) {
      const client = await pool.connect();
      let broken: Error | undefined;
      try {
        await client.query('BEGIN');
        const out = await fn({ query: (s, p) => client.query(s, p as any[]) as any });
        await client.query('COMMIT');
        return out;
      } catch (err) {
        // If ROLLBACK fails the connection is dead: drop it, and report the original error.
        await client.query('ROLLBACK').catch((e) => { broken = e; });
        throw err;
      } finally {
        client.release(broken);
      }
    },
    close: () => pool.end(),
  };
}

function fromPglite(dataDir?: string): Db {
  const lite = new PGlite(dataDir);
  return {
    query: (sql, params) => lite.query(sql, params as any[]) as any,
    tx: (fn) => lite.transaction((t) => fn({ query: (s, p) => t.query(s, p as any[]) as any })),
    close: () => lite.close(),
  };
}

export function createDb(opts: { url?: string; memory?: boolean } = {}): Db {
  if (opts.memory) return fromPglite();
  const url = opts.url ?? config.databaseUrl;
  return url ? fromPool(url) : fromPglite(config.pglitePath);
}

export async function migrate(db: Db) {
  const schemaPath = fileURLToPath(new URL('./schema.sql', import.meta.url));
  const sql = readFileSync(schemaPath, 'utf8');
  // Run statements one by one: the pg driver rejects multi-statement prepared queries.
  for (const stmt of sql.split(/;\s*$/m).map((s) => s.trim()).filter(Boolean)) {
    await db.query(stmt);
  }
}

let shared: Db | null = null;
/** The process-wide database handle used by the server. */
export function getDb(): Db {
  if (!shared) shared = createDb();
  return shared;
}
export function setDb(db: Db) {
  shared = db;
}
