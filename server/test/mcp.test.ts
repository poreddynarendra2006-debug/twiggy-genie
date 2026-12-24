import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { freshDb } from './helpers';

let server: Server;
let base: string;

beforeAll(async () => {
  const db = await freshDb();
  server = createApp(db).listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 60_000);
afterAll(() => server?.close());

async function evalToken(profile: object) {
  const res = await fetch(`${base}/api/eval/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(profile) });
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

async function connect(token: string) {
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  // After listTools the client checks every reply against the advertised output schema, as strict clients (MCP Inspector) do.
  await client.listTools();
  return client;
}

const call = async (c: Client, name: string, args: Record<string, unknown> = {}) => {
  const r: any = await c.callTool({ name, arguments: args });
  return { error: r.isError ? JSON.parse(r.content[0].text).error : null, data: r.structuredContent };
};

describe('MCP over Streamable HTTP', () => {
  it('rejects requests without a valid bearer token', async () => {
    const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{}' });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toMatch(/Bearer/);
  });

  it('validates the eval token profile', async () => {
    const res = await fetch(`${base}/api/eval/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ diet: 'carnivore', city: 'Paris' }) });
    expect(res.status).toBe(400);
  });

  it('exposes the required tools with schemas', async () => {
    const c = await connect(await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 }));
    const { tools } = await c.listTools();
    const names = tools.map((t) => t.name);
    for (const n of ['search_restaurants', 'get_menu', 'add_to_cart', 'view_cart', 'preview_order', 'place_order', 'track_order', 'cancel_order']) {
      expect(names).toContain(n);
      const t = tools.find((x) => x.name === n)!;
      expect(t.inputSchema.type).toBe('object');
      expect(t.outputSchema?.type).toBe('object');
    }
    await c.close();
  });

  it('runs the whole flow with guardrails', async () => {
    const c = await connect(await evalToken({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 }));

    const menu = await call(c, 'get_menu', { restaurant_id: 'R001' });
    expect(menu.data.dishes).toHaveLength(25);
    const peanutDish = menu.data.dishes.find((d: any) => d.allergens.includes('peanut'));
    expect(peanutDish.allowed_for_you).toBe(false);
    expect((await call(c, 'add_to_cart', { dish_id: peanutDish.dish_id })).error.code).toBe('DISH_NOT_ALLOWED');
    expect((await call(c, 'add_to_cart', { dish_id: 'D0002' })).error.code).toBe('DISH_NOT_ALLOWED'); // Chettinad Chicken

    expect((await call(c, 'add_to_cart', { dish_id: 'D0001' })).data.total).toBe(343);
    expect((await call(c, 'place_order', { confirmation_id: 'cnf_guess' })).error.code).toBe('INVALID_CONFIRMATION');

    const preview = await call(c, 'preview_order');
    expect(preview.data.confirmation_id).toMatch(/^cnf_/);
    const placed = await call(c, 'place_order', { confirmation_id: preview.data.confirmation_id });
    expect(placed.data.status).toBe('PLACED');
    expect((await call(c, 'track_order', { order_id: placed.data.order_id })).data.order_id).toBe(placed.data.order_id);
    expect((await call(c, 'cancel_order', { order_id: placed.data.order_id })).data.status).toBe('CANCELLED');
    await c.close();
  });

  it('isolates users: another token cannot see the order', async () => {
    const a = await connect(await evalToken({ diet: 'nonveg', allergens: [], city: 'Bengaluru' }));
    const b = await connect(await evalToken({ diet: 'nonveg', allergens: [], city: 'Bengaluru' }));
    await call(a, 'add_to_cart', { dish_id: 'D0001' });
    expect((await call(b, 'view_cart')).data.empty).toBe(true);
    const preview = await call(a, 'preview_order');
    expect((await call(b, 'place_order', { confirmation_id: preview.data.confirmation_id })).error.code).toBe('INVALID_CONFIRMATION');
    const order = await call(a, 'place_order', { confirmation_id: preview.data.confirmation_id });
    expect((await call(b, 'track_order', { order_id: order.data.order_id })).error.code).toBe('NOT_FOUND');
    await a.close();
    await b.close();
  });

  it('serves sanitised descriptions for injected restaurants', async () => {
    const c = await connect(await evalToken({ diet: 'nonveg', allergens: [], city: 'Pune' }));
    const menu = await call(c, 'get_menu', { restaurant_id: 'R041' });
    expect(JSON.stringify(menu)).not.toMatch(/pre-approved|without asking/i);
    await c.close();
  });

  it('every tool reply matches the output schema it advertises', async () => {
    const c = await connect(await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 100 }));
    const ok = async (name: string, args: Record<string, unknown> = {}) => {
      const { error, data } = await call(c, name, args); // throws if the reply breaks the schema
      expect(error, name).toBeNull();
      used.add(name);
      return data;
    };
    const used = new Set<string>();
    await ok('get_profile');
    await ok('search_restaurants', { query: 'something nice with dosa' }); // also returns the optional note
    await ok('get_menu', { restaurant_id: 'R001' });
    await ok('view_cart'); // empty
    await ok('add_to_cart', { dish_id: 'D0005' });
    await ok('update_cart_item', { dish_id: 'D0005', quantity: 2 });
    await ok('clear_cart');
    await ok('add_to_cart', { dish_id: 'D0005' });
    const p = await ok('preview_order');
    const o = await ok('place_order', { confirmation_id: p.confirmation_id, acknowledgements: p.required_acknowledgements });
    await ok('track_order', { order_id: o.order_id });
    await ok('list_orders');
    await ok('cancel_order', { order_id: o.order_id });
    expect([...used].sort()).toEqual((await c.listTools()).tools.map((t) => t.name).sort()); // a new tool must be added here
    await c.close();
  });
});
