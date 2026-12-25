/** Things that only go wrong once it is hosted: a database that sleeps, and compute that runs out. */
import { readFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { config } from '../src/config';
import type { Db } from '../src/db/client';
import { DEMO_PASSWORD, DEMO_USERS } from '../src/db/demo';
import { ensureSeeded } from '../src/db/seed';
import { login, updateProfile } from '../src/services/auth';
import { addToCart } from '../src/services/cart';
import { cancelOrder, placeOrder, previewOrder, tickSimulator } from '../src/services/orders';
import { freshDb, makeUser } from './helpers';

let db: Db;
beforeAll(async () => { db = await freshDb(); }, 60_000);

/** The same database, counting the simulator's queries. */
const counted = (real: Db) => {
  const c = { n: 0, db: null as unknown as Db };
  c.db = { ...real, query: (s, p) => { c.n++; return real.query(s, p); } };
  return c;
};

describe('order simulator', () => {
  it('leaves the database alone when nothing is on its way, and wakes for a new order', async () => {
    const c = counted(db);
    await tickSimulator(c.db); // finds nothing
    c.n = 0;
    await tickSimulator(c.db);
    await tickSimulator(c.db);
    expect(c.n).toBe(0);

    const { user } = await makeUser(db);
    await addToCart(db, user, 'D0005', 1);
    const order = await placeOrder(db, user, (await previewOrder(db, user)).confirmation_id);
    await tickSimulator(c.db);
    expect(c.n).toBeGreaterThan(0);

    await cancelOrder(db, user, order.order_id);
    await tickSimulator(c.db);
    c.n = 0;
    await tickSimulator(c.db);
    expect(c.n).toBe(0);
  });

  it('keeps trying after a database error', async () => {
    const { user } = await makeUser(db);
    await addToCart(db, user, 'D0005', 1);
    await placeOrder(db, user, (await previewOrder(db, user)).confirmation_id);
    const down: Db = { ...db, query: async () => { throw new Error('asleep'); } };
    await expect(tickSimulator(down)).rejects.toThrow('asleep');
    const c = counted(db);
    await tickSimulator(c.db);
    expect(c.n).toBeGreaterThan(0);
  });
});

describe('rate limits', () => {
  /** Failed sign-ins left for one visitor, as the server reports them. */
  const signIn = async (base: string, ip: string) => {
    const r = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
      body: JSON.stringify({ email: 'nobody@example.com', password: 'wrong-pass-1' }),
    });
    return Number(/r=(\d+)/.exec(r.headers.get('ratelimit') ?? '')?.[1]);
  };
  const serve = async (header: string, run: (base: string) => Promise<void>) => {
    const before = config.clientIpHeader;
    config.clientIpHeader = header;
    const server = createApp(db).listen(0);
    try {
      await new Promise((r) => server.once('listening', r));
      await run(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
    } finally {
      config.clientIpHeader = before;
      server.close();
    }
  };

  it('count each visitor separately behind the hosting proxy', () => serve('cf-connecting-ip', async (base) => {
    expect(await signIn(base, '198.51.100.1')).toBe(19);
    expect(await signIn(base, '198.51.100.1')).toBe(18);
    expect(await signIn(base, '198.51.100.2')).toBe(19);
  }));

  it('ignore the visitor header when not behind that proxy, so it cannot be faked', () => serve('', async (base) => {
    expect(await signIn(base, '198.51.100.1')).toBe(19);
    expect(await signIn(base, '198.51.100.2')).toBe(18);
  }));
});

describe('demo logins', () => {
  it('work as listed in the README, and a restart undoes edits', async () => {
    const readme = readFileSync('README.md', 'utf8');
    expect(readme).toContain(DEMO_PASSWORD);
    await ensureSeeded(db);
    const u = await login(db, DEMO_USERS[0].email, DEMO_PASSWORD);
    await updateProfile(db, u.id, { diet: 'nonveg', city: 'Pune' });
    await ensureSeeded(db);
    for (const d of DEMO_USERS) {
      expect(readme).toContain(d.email);
      expect(await login(db, d.email, DEMO_PASSWORD)).toMatchObject({ diet: d.diet, city: d.city, allergens: d.allergens, budget: d.budget });
    }
  });
});

describe('postgres pool', () => {
  it('survives the server dropping an idle connection', async () => {
    // A minimal fake Postgres: accepts the login, answers one query, then hangs up like Neon going to sleep.
    const msg = (type: string, body: Buffer) => {
      const head = Buffer.alloc(5);
      head.write(type, 0);
      head.writeInt32BE(body.length + 4, 1);
      return Buffer.concat([head, body]);
    };
    const ready = msg('Z', Buffer.from('I'));
    let sockets = 0;
    const server = createServer((s: Socket) => {
      sockets++;
      let started = false;
      s.on('error', () => {});
      s.on('data', () => {
        if (!started) { started = true; s.write(Buffer.concat([msg('R', Buffer.alloc(4)), ready])); return; }
        s.write(Buffer.concat([msg('C', Buffer.from('SELECT 0\0')), ready]));
        setTimeout(() => s.destroy(), 20);
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { createDb } = await import('../src/db/client');
    const pool = createDb({ url: `postgres://u:p@127.0.0.1:${(server.address() as { port: number }).port}/x` });
    await pool.query('SELECT 1');
    await new Promise((r) => setTimeout(r, 150)); // the drop happens here; an unhandled 'error' event would fail the run
    await pool.query('SELECT 1');
    expect(sockets).toBe(2); // it opened a new connection by itself
    await pool.close();
    server.close();
  });
});
