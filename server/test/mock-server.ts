/**
 * `npm run dev:mock`: the real server, MCP tools and database (in memory), with
 * a tiny rule-based stand-in for the LLM. For working on the UI without an API
 * key. Never used in production or in the evals.
 */
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { mountChat } from '../src/agent/routes';
import { createApp } from '../src/app';
import { tickSimulator } from '../src/services/orders';
import { freshDb } from './helpers';

type Reply = { tool: string; input: object } | { text: string };

function decide(prompt: any[], forced?: string): Reply {
  if (forced) return { tool: forced, input: {} };
  const lastUser = prompt.findLastIndex((m) => m.role === 'user');
  const said: string = prompt[lastUser].content.map((c: any) => c.text ?? '').join(' ').toLowerCase();
  const results = prompt.slice(lastUser + 1).filter((m) => m.role === 'tool').flatMap((m) => m.content);
  const last = results.at(-1);
  if (last) {
    const raw = last.output?.value;
    const data = JSON.parse(typeof raw === 'string' ? raw : raw?.[0]?.text ?? JSON.stringify(raw ?? {}));
    if (data.error) return { text: `That did not work: ${data.error.message}` };
    if (last.toolName === 'search_restaurants') {
      const dish = data.results[0]?.top_dishes[0];
      return dish ? { tool: 'add_to_cart', input: { dish_id: dish.dish_id, quantity: said.includes('party') ? 9 : 1, replace_cart: true } } : { text: 'Nothing matches that. Shall I relax the time limit?' };
    }
    if (last.toolName === 'add_to_cart') return { tool: 'preview_order', input: {} };
    if (last.toolName === 'preview_order') return { text: `I picked **${data.items[0].name}** from ${data.restaurant.name}.\n\n- Total: **₹${data.total}**\n- Arrives in about ${data.eta_minutes} minutes\n\n${data.warnings.length ? 'It is above your usual budget. ' : ''}Reply **yes** and I'll place it.` };
    if (last.toolName === 'place_order') return { text: `Done! Your order **${data.order_id}** is placed. I'll keep the status updated here.` };
  }
  if (said.includes('preview')) return { tool: 'preview_order', input: {} };
  if (/spicy|party|lunch|biryani/.test(said)) return { tool: 'search_restaurants', input: said.includes('spicy') ? { min_spice: 3, max_price: 300, max_eta_minutes: 30 } : {} };
  return { text: 'What are you in the mood for: something spicy, a light lunch, or biryani?' };
}

const model = new MockLanguageModelV4({
  doStream: async (o: any) => {
    const r = decide(o.prompt, o.toolChoice?.type === 'tool' ? o.toolChoice.toolName : undefined);
    const body: any[] = 'tool' in r
      ? [{ type: 'tool-call', toolCallId: crypto.randomUUID(), toolName: r.tool, input: JSON.stringify(r.input) }]
      : [{ type: 'text-start', id: 't' }, ...r.text.split(/(?<= )/).map((delta) => ({ type: 'text-delta', id: 't', delta })), { type: 'text-end', id: 't' }];
    const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
    return { stream: simulateReadableStream({ chunkDelayInMs: 25, chunks: [{ type: 'stream-start', warnings: [] }, ...body, { type: 'finish', finishReason: { unified: 'tool' in r ? 'tool-calls' : 'stop', raw: undefined }, usage }] }) };
  },
});

const db = await freshDb();
setInterval(() => void tickSimulator(db), 1000);
createApp(db, { mountChat: mountChat(db, () => model) }).listen(3100, () => console.log('MOCK LLM server on http://localhost:3100'));
