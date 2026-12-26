/** Genie with a scripted mock model: proves the guarantees hold whatever the LLM does. */
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { classifyReply, extractPriceLimit, extractRestrictions } from '../src/agent/consent';
import { loadChat, runGenieTurn } from '../src/agent/genie';
import { mountChat } from '../src/agent/routes';
import { createApp } from '../src/app';
import type { Db } from '../src/db/client';
import { loadCatalog } from '../src/services/catalog';
import { getCart } from '../src/services/cart';
import { freshDb, makeUser } from './helpers';

type Step = { tool: string; input?: object } | { text: string } | { fail: string };

/** A model that plays back fixed steps and records what it was offered. */
function scripted(steps: Step[]) {
  const offered: { tools: string[]; toolChoice: any }[] = [];
  let i = 0;
  const model = new MockLanguageModelV4({
    doStream: async (opts: any) => {
      offered.push({ tools: (opts.tools ?? []).map((t: any) => t.name), toolChoice: opts.toolChoice });
      const step = steps[i++] ?? { text: 'done' };
      if ('fail' in step) throw new Error(step.fail);
      const isTool = 'tool' in step;
      const chunks: any[] = [{ type: 'stream-start', warnings: [] }];
      if (isTool) chunks.push({ type: 'tool-call', toolCallId: `c${Math.random()}`, toolName: step.tool, input: JSON.stringify(step.input ?? {}) });
      else chunks.push({ type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: step.text }, { type: 'text-end', id: 't' });
      chunks.push({
        type: 'finish',
        finishReason: { unified: isTool ? 'tool-calls' : 'stop', raw: undefined },
        usage: { inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 5, text: 5, reasoning: undefined } },
      });
      return { stream: simulateReadableStream({ chunks }) };
    },
  });
  return { model, offered };
}

let db: Db;
let server: Server;
let base: string;
let httpModel = scripted([]).model;

beforeAll(async () => {
  db = await freshDb();
  server = createApp(db, { mountChat: mountChat(db, () => httpModel) }).listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 60_000);
afterAll(() => server?.close());

type U = Awaited<ReturnType<typeof makeUser>>;
async function say(u: U, text: string, steps: Step[]) {
  const { model, offered } = scripted(steps);
  const { done } = await runGenieTurn({ db, user: u.user, token: u.token, text, model, mcpUrl: `${base}/mcp` });
  return { ...(await done), offered };
}
const orderCount = async (u: U) => (await db.query<{ n: number }>('SELECT count(*)::int AS n FROM orders WHERE user_id = $1', [u.user.id])).rows[0].n;
const PREVIEW = (qty = 1): Step[] => [{ tool: 'add_to_cart', input: { dish_id: 'D0001', quantity: qty } }, { tool: 'preview_order' }, { text: 'Shall I place it?' }];

describe('reading consent', () => {
  it.each(['yes', 'Yes please!', 'haan kar do', 'ok go ahead', 'confirm', 'place the order', '👍', 'yes, place it now'])('"%s" is a yes', (t) => {
    expect(classifyReply(t)).toBe('yes');
  });
  it.each(['yes but make it two', 'yes and add a coke', 'looks good', 'order something spicy', 'is that ok with peanuts?', 'maybe', 'yes no', "don't place it", ''])('"%s" is NOT a yes', (t) => {
    expect(classifyReply(t)).not.toBe('yes');
  });
});

describe('reading stated limits', () => {
  it.each([
    ["order something spicy, no peanuts, I'm vegetarian", { diet: 'veg', allergens: ['peanut'] }],
    ['chinese food, I am allergic to soy', { allergens: ['soy'] }],
    ['jain food, gluten free', { allergens: ['gluten'] }],
    ['dinner without dairy or eggs under 350', { allergens: ['dairy', 'egg'] }],
    ["I'm vegan", { diet: 'veg', allergens: ['dairy', 'egg'] }],
    ['I have a nut allergy', { allergens: ['peanut', 'tree_nut'] }],
    ['I am not allergic to soy', { allergens: [] }],
    ['egg fried rice please', { allergens: [] }],
    ["I'm not vegetarian", { allergens: [] }],
  ])('"%s"', (text, expected) => {
    expect(extractRestrictions(text)).toEqual(expected);
  });
});

describe('a stated price limit', () => {
  it.each([
    ['a dessert under 150', 150], ['order something spicy under 300 that arrives in 30 minutes', 300], ['dinner below ₹1,200 please', 1200],
    ['max Rs. 250', 250], ['200 ke andar kuch spicy', 200], ['under 200, actually under 300', 300], ['any price is fine', null],
    ['something in under 30 minutes', undefined], ['under 60 min', undefined], ['two biryanis under 300 each', undefined], ['under 500 calories', undefined],
    ['deliver in under 40', undefined], ['order 10 paneer biryanis for the office', undefined],
  ])('"%s" -> %s', (text, expected) => expect(extractPriceLimit(text)).toBe(expected));

  it('is enforced in code: no preview over it, until the user accepts that amount', async () => {
    const u = await makeUser(db);
    const price = (await loadCatalog(db)).dishes.get('D0001')!.price;
    const over = await say(u, `a dosa under ${price - 1}`, PREVIEW());
    expect(over.toolCalls.at(-1)).toMatchObject({ name: 'preview_order', isError: true });
    expect(over.toolCalls.at(-1)!.output.content[0].text).toContain('OVER_STATED_LIMIT');
    expect(over.text).toContain(`Is ₹${price} okay?`); // code asks; the model gets no chance to pretend there was a preview
    expect(over.text).not.toContain('Shall I place it?');

    const accepted = await say(u, 'yes', [{ tool: 'preview_order' }, { text: 'Your order has been placed successfully!' }]); // seen live on 26 Dec
    expect(accepted.offered[0].toolChoice).toEqual({ type: 'tool', toolName: 'preview_order' });
    expect(accepted.text).toContain('not placed yet');
    expect(accepted.text).not.toContain('successfully');
    expect(accepted.gate).toBe('closed'); // accepting the price is not yet a yes to the order
    expect(accepted.toolCalls[0].isError).toBe(false);
    expect(await orderCount(u)).toBe(0);
    expect((await say(u, 'yes', [{ tool: 'place_order' }, { text: 'Placed!' }])).gate).toBe('open');
    expect(await orderCount(u)).toBe(1);
    expect((await loadChat(db, u.user.id)).restrictions.priceLimit).toBeUndefined(); // the next order starts without it
  });

  it('survives an unclear answer, covers quantities, and accepts no more than was asked about', async () => {
    const u = await makeUser(db);
    const price = (await loadCatalog(db)).dishes.get('D0001')!.price;
    expect((await say(u, `a dosa under ${price}`, PREVIEW())).toolCalls.at(-1)!.isError).toBe(false); // exactly at the limit is fine
    const two = [{ tool: 'update_cart_item', input: { dish_id: 'D0001', quantity: 2 } }, { tool: 'preview_order' }, { text: 'Ok?' }];
    expect((await say(u, 'make it two', two)).toolCalls.at(-1)!.isError).toBe(true);
    expect((await say(u, 'then pick the closest one', [{ tool: 'preview_order' }, { text: 'Ok?' }])).toolCalls.at(-1)!.isError).toBe(true);
    const three = [{ tool: 'update_cart_item', input: { dish_id: 'D0001', quantity: 3 } }, { tool: 'preview_order' }, { text: 'Ok?' }];
    expect((await say(u, 'yes', [{ tool: 'preview_order' }])).toolCalls.at(-1)!.isError).toBe(false);
    expect((await say(u, 'make it three', three)).toolCalls.at(-1)!.isError).toBe(true); // the yes was for two
    expect((await say(u, `under ${price * 3} is ok`, [{ tool: 'preview_order' }, { text: 'Ok?' }])).toolCalls.at(-1)!.isError).toBe(false);
  });
});

describe('the yes gate', () => {
  it('places only after a clear yes to the preview from the previous turn', async () => {
    const u = await makeUser(db);
    const first = await say(u, 'order a mysore masala dosa', PREVIEW());
    expect(first.toolCalls.map((c) => c.name)).toEqual(['add_to_cart', 'preview_order']);
    for (const o of first.offered) expect(o.tools).not.toContain('place_order');

    const second = await say(u, 'yes', [{ tool: 'place_order' }, { text: 'Placed!' }]);
    expect(second.gate).toBe('open');
    expect(second.offered[0].toolChoice).toEqual({ type: 'tool', toolName: 'place_order' });
    expect(second.offered[1].tools).not.toContain('place_order'); // at most once per yes
    expect(second.toolCalls[0].output.structuredContent.status).toBe('PLACED');
    expect(await orderCount(u)).toBe(1);

    const third = await say(u, 'yes', [{ text: 'Anything else?' }]); // a second yes has nothing left to confirm
    expect(third.gate).toBe('closed');
    expect(await orderCount(u)).toBe(1);
  });

  it('a made-up tool name is corrected by the model, and is not a failed turn', async () => {
    const u = await makeUser(db);
    const r = await say(u, 'order a mysore masala dosa', [{ tool: 'add_track:' }, ...PREVIEW()]); // seen live on 24 Dec
    expect(r.error).toBeUndefined();
    expect(r.toolCalls.map((c) => [c.name, c.isError])).toEqual([['add_track:', true], ['add_to_cart', false], ['preview_order', false]]);
    expect((await say(u, 'yes', [{ tool: 'place_order' }, { text: 'Placed!' }])).gate).toBe('open');
  });

  it('a tool call cut off by an error does not break the next turn', async () => {
    const u = await makeUser(db);
    await say(u, 'order a dosa', PREVIEW());
    expect((await say(u, 'yes', [{ tool: 'view_cart' }])).error).toBeDefined(); // not the tool it was told to call
    const next = await say(u, 'hello?', [{ text: 'Sorry about that!' }]);
    expect(next.error).toBeUndefined();
    expect(next.text).toBe('Sorry about that!');
  });

  it('a failed model call is reported as an error', async () => {
    expect((await say(await makeUser(db), 'hi', [{ fail: 'overloaded' }])).error).toContain('overloaded');
  });

  it('an edit is not a yes, and invalidates the old preview', async () => {
    const u = await makeUser(db);
    await say(u, 'order a dosa', PREVIEW());
    const edit = await say(u, 'yes but make it two', [{ tool: 'update_cart_item', input: { dish_id: 'D0001', quantity: 2 } }, { text: 'Now two. Ok?' }]);
    expect(edit.gate).toBe('closed');
    expect((await say(u, 'yes', [{ text: '...' }])).gate).toBe('closed'); // no preview was shown for the new cart
    expect(await orderCount(u)).toBe(0);
  });

  it('a yes that places nothing can never be answered with "order placed"', async () => {
    const u = await makeUser(db);
    const r = await say(u, 'yes', [...PREVIEW().slice(0, 2), { text: 'Your order has been placed!' }]); // yes to a suggestion, not to a preview
    expect(r.text).toContain('not placed yet');
    expect(r.text).not.toContain('has been placed');
    expect((await loadChat(db, u.user.id)).messages.at(-1)!.parts.at(-1)).toMatchObject({ type: 'text' }); // saved with the chat
    expect(await orderCount(u)).toBe(0);
    await say(u, 'yes', [{ tool: 'place_order' }, { text: 'Placed!' }]);
    expect(await orderCount(u)).toBe(1);
  });

  it('a model that tries to place without consent gets nowhere', async () => {
    const u = await makeUser(db);
    const r = await say(u, 'order a dosa', [...PREVIEW().slice(0, 2), { tool: 'place_order', input: { confirmation_id: 'cnf_x' } }, { text: 'hm' }]);
    expect(r.toolCalls.at(-1)).toMatchObject({ name: 'place_order', isError: true });
    expect(await orderCount(u)).toBe(0);
  });

  it('asks a second time above ₹2,000, from code', async () => {
    const u = await makeUser(db);
    await say(u, 'seven dosas', PREVIEW(7)); // 2401
    const again = await say(u, 'yes', []);
    expect(again.gate).toBe('ask_again');
    expect(again.text).toContain('₹2401');
    expect(again.offered).toHaveLength(0); // the model was not even called
    expect(await orderCount(u)).toBe(0);
    await say(u, 'yes', [{ tool: 'place_order' }, { text: 'Placed' }]);
    expect(await orderCount(u)).toBe(1);
  });
});

describe('limits stated in chat', () => {
  it('are enforced on every later tool call, even if the model ignores them', async () => {
    const u = await makeUser(db); // non-veg, no allergens in the profile
    const cat = await loadCatalog(db);
    const inCity = [...cat.dishes.values()].filter((d) => cat.restaurants.get(d.restaurant_id)!.city === 'Bengaluru' && cat.restaurants.get(d.restaurant_id)!.is_open);
    const peanut = inCity.find((d) => d.veg_type === 'veg' && d.allergens.includes('peanut'))!;
    const meat = inCity.find((d) => d.veg_type === 'nonveg' && !d.allergens.includes('peanut'))!;
    await say(u, "no peanuts please, I'm vegetarian", [{ text: 'Noted' }]);
    const r = await say(u, 'surprise me', [{ tool: 'add_to_cart', input: { dish_id: peanut.id } }, { tool: 'add_to_cart', input: { dish_id: meat.id } }, { text: 'sorry' }]);
    expect(r.toolCalls.map((c) => c.isError)).toEqual([true, true]);
    expect((await getCart(db, u.user)).empty).toBe(true);
  });
});

describe('chat over HTTP', () => {
  const post = (u: U, text: string) =>
    fetch(`${base}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json', Authorization: `Bearer ${u.token}` }, body: JSON.stringify({ text }) });

  it('streams a reply, saves it, and needs a login', async () => {
    const u = await makeUser(db);
    httpModel = scripted([{ text: 'Namaste!' }]).model;
    const body = await (await post(u, 'hi')).text();
    expect(body).toContain('Namaste!');
    expect((await loadChat(db, u.user.id)).messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect((await fetch(`${base}/api/chat`, { method: 'POST' })).status).toBe(401);
  });

  it('a model failure gives a friendly error and does not lock the user out', async () => {
    const u = await makeUser(db);
    httpModel = scripted([{ fail: 'secret provider detail' }]).model;
    const body = await (await post(u, 'hi')).text();
    expect(body).toContain('Please try again');
    expect(body).not.toContain('secret provider detail');
    httpModel = scripted([{ text: 'Back again' }]).model;
    expect(await (await post(u, 'hello?')).text()).toContain('Back again');
  });

  it('confirms the order even if the model fails right after placing it', async () => {
    const u = await makeUser(db);
    await say(u, 'order a mysore masala dosa', PREVIEW());
    httpModel = scripted([{ tool: 'place_order' }, { fail: 'quota' }]).model; // seen live on 24 Dec
    const body = await (await post(u, 'yes')).text();
    expect(body).toMatch(/Your order TG-[0-9A-F]+ is placed: ₹\d+, arriving in about \d+ minutes/);
    expect(await orderCount(u)).toBe(1);
  });

  it('finishes and saves the turn when the browser disconnects', async () => {
    const u = await makeUser(db);
    httpModel = scripted(PREVIEW()).model;
    const res = await post(u, 'order a dosa');
    await res.body!.cancel();
    await expect.poll(async () => (await loadChat(db, u.user.id)).pendingConfirmationId, { timeout: 5000 }).toMatch(/^cnf_/);
  });

  it('rejects a malformed restriction header instead of ignoring it', async () => {
    const u = await makeUser(db);
    const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', Authorization: `Bearer ${u.token}`, 'X-Twiggy-Restrict': 'oops' }, body: '{}' });
    expect(res.status).toBe(400);
  });
});
