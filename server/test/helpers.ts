import { randomBytes } from 'node:crypto';
import { createDb, migrate, setDb, type Db } from '../src/db/client';
import { seed } from '../src/db/seed';
import { createEvalUser, type ProfileInput } from '../src/services/auth';
import { resetCatalogCache } from '../src/services/catalog';

/**
 * `npm run test:pg` sets TEST_PG=1: the same tests then go through the `pg`
 * driver over a socket, as they do with Neon, instead of calling PGlite directly.
 * The two drivers convert parameters differently (arrays, JSON, dates).
 * With TEST_DATABASE_URL (as in CI) it uses that Postgres server instead, with a
 * new database per test file.
 */
async function overSocket(): Promise<Db> {
  const real = process.env.TEST_DATABASE_URL;
  if (real) {
    const name = `test_${randomBytes(6).toString('hex')}`;
    const admin = createDb({ url: real });
    await admin.query(`CREATE DATABASE ${name}`);
    await admin.close();
    const url = new URL(real);
    url.pathname = `/${name}`;
    return createDb({ url: url.toString() });
  }
  const { PGlite } = await import('@electric-sql/pglite');
  const { PGLiteSocketServer } = await import('@electric-sql/pglite-socket');
  const { createServer } = await import('node:net');
  const port = await new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
  await new PGLiteSocketServer({ db: await PGlite.create(), port, host: '127.0.0.1', maxConnections: 20 }).start();
  return createDb({ url: `postgres://postgres:postgres@127.0.0.1:${port}/postgres` });
}

export async function freshDb(): Promise<Db> {
  const db = process.env.TEST_PG ? await overSocket() : createDb({ memory: true });
  await migrate(db);
  await seed(db);
  resetCatalogCache();
  setDb(db);
  return db;
}

export async function makeUser(db: Db, profile: Partial<ProfileInput> = {}) {
  return createEvalUser(db, { diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 5000, ...profile });
}
