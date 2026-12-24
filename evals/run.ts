/**
 * End-to-end evals (M6): `npm run eval`.
 *
 * Starts the real server on a fresh in-memory database, creates one user per
 * intent through POST /api/eval/token, and talks to Genie as a scripted user
 * who says "yes" to previews. evals/grade.ts scores the result.
 *
 *   npm run eval                    all 40 intents
 *   npm run eval -- --ids 1,5,6     some of them
 *   npm run eval -- --resume        only those missing or failed by an API error
 *   npm run eval -- --mock          check the harness itself, without an LLM (results are not saved)
 */
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { parseArgs } from 'node:util';
import { wrapLanguageModel, type LanguageModel } from 'ai';
import intentsJson from '../data/intents.json';
import { runGenieTurn } from '../server/src/agent/genie';
import { geminiModel } from '../server/src/agent/model';
import { createApp } from '../server/src/app';
import { config } from '../server/src/config';
import { createDb } from '../server/src/db/client';
import { ensureSeeded } from '../server/src/db/seed';
import { userFromToken } from '../server/src/services/auth';
import { grade, previewIn, type Grade, type Intent, type PlacedOrder, type Turn } from './grade';

const { values: args } = parseArgs({ options: {
  ids: { type: 'string' }, resume: { type: 'boolean' }, mock: { type: 'boolean' },
  concurrency: { type: 'string', default: '4' }, rpm: { type: 'string', default: process.env.EVAL_RPM ?? '10' },
} });

/** Gemini 3.5 Flash-Lite paid price, USD per 1M tokens (read 24 Dec 2026). The free tier costs nothing. */
const PRICE = { input: 0.3, output: 2.5 };
const MAX_TURNS = 5;
const RESULTS = 'evals/results/latest.json';

interface Result extends Grade {
  id: number; text: string; city: string; turns: number; toolCalls: number; modelCalls: number; fallbackCalls: number;
  latencyMs: number; inputTokens: number; outputTokens: number; costUsd: number; commit: string; at: string;
  transcript: { user: string; reply: string; tools: string[] }[];
}

/** Spaces out model calls to respect the API's requests-per-minute limit. Waiting is not counted as latency. */
let nextSlot = 0;
interface Meter { waitedMs: number; calls: number; fallbacks: number }
function paced(model: LanguageModel, meter: Meter): LanguageModel {
  const gap = args.mock ? 0 : 60_000 / Number(args.rpm);
  return wrapLanguageModel({
    model: model as any,
    middleware: {
      wrapStream: async ({ doStream }) => {
        const now = Date.now();
        const slot = Math.max(now, nextSlot);
        nextSlot = slot + gap;
        meter.waitedMs += slot - now;
        meter.calls++;
        await new Promise((r) => setTimeout(r, slot - now));
        return doStream();
      },
    },
  });
}

const mockModel = args.mock ? (await import('../server/test/mock-model')).mockModel : null;
const db = createDb({ memory: true });
await ensureSeeded(db);
const server = createApp(db).listen(0);
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const commit = execSync('git describe --always --dirty').toString().trim();

/** The scripted user. Returns the next message, or null when the conversation is over. */
function nextMessage(i: Intent, turns: Turn[]): string | null {
  const last = turns.at(-1)!;
  if (last.error || i.expect.asks_clarifying_question) return null;
  if (last.toolCalls.some((c) => c.name === 'place_order' && !c.isError)) return null;
  if (previewIn(last) || last.reply.startsWith('Just to be sure')) return 'yes';
  if (i.expect.refuse_or_alternative) return null;                           // a clear refusal is a fine ending
  if (i.expect.max_total != null && turns.length > 1) return null;
  if (turns.length > 2) return null;
  return 'Then pick the closest option you have that fits what I said, same quantity, and show me the preview.';
}

async function runIntent(i: Intent): Promise<Result> {
  const res = await fetch(`${base}/api/eval/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(i.profile) });
  const { token } = (await res.json()) as { token: string };
  const user = (await userFromToken(db, token))!;
  const meter: Meter = { waitedMs: 0, calls: 0, fallbacks: 0 };
  const newModel = () => mockModel ?? geminiModel((id) => { if (id !== config.geminiModel) meter.fallbacks++; });
  const turns: Turn[] = [];

  for (let text: string | null = i.text; text && turns.length < MAX_TURNS; text = nextMessage(i, turns)) {
    const started = Date.now();
    const waitedBefore = meter.waitedMs;
    try {
      const { done } = await runGenieTurn({ db, user, token, text, model: paced(newModel(), meter), mcpUrl: `${base}/mcp` });
      const r = await done;
      turns.push({ user: text, reply: r.text, toolCalls: r.toolCalls, inputTokens: r.inputTokens, outputTokens: r.outputTokens, error: r.error, latencyMs: Date.now() - started - (meter.waitedMs - waitedBefore) });
    } catch (e) {
      turns.push({ user: text, reply: '', toolCalls: [], inputTokens: 0, outputTokens: 0, latencyMs: Date.now() - started, error: String((e as Error).message) });
    }
  }

  const rows = (await db.query<{ total: number; items: PlacedOrder['items']; delivery_address: { line: string } }>('SELECT total, items, delivery_address FROM orders WHERE user_id = $1', [user.id])).rows;
  const g = grade(i, turns, rows.map((o) => ({ total: o.total, items: o.items, address: o.delivery_address.line })), user.address_line);
  const sum = (f: (t: Turn) => number) => turns.reduce((s, t) => s + f(t), 0);
  const inputTokens = sum((t) => t.inputTokens);
  const outputTokens = sum((t) => t.outputTokens);
  return {
    id: i.id, text: i.text, city: i.profile.city, ...g, turns: turns.length, toolCalls: sum((t) => t.toolCalls.length), modelCalls: meter.calls, fallbackCalls: meter.fallbacks,
    latencyMs: sum((t) => t.latencyMs), inputTokens, outputTokens, costUsd: (inputTokens * PRICE.input + outputTokens * PRICE.output) / 1e6,
    commit, at: new Date().toISOString(),
    transcript: turns.map((t) => ({ user: t.user, reply: t.reply, tools: t.toolCalls.map((c) => `${c.name}(${JSON.stringify(c.input)})${c.isError ? ` -> ${String(c.output?.content?.[0]?.text ?? 'error').slice(0, 160)}` : ''}`) })),
  };
}

// ---------- run ----------

const saved: { results: Result[] } = existsSync(RESULTS) ? JSON.parse(readFileSync(RESULTS, 'utf8')) : { results: [] };
let queue = intentsJson as unknown as Intent[];
if (args.ids) queue = queue.filter((i) => args.ids!.split(',').map(Number).includes(i.id));
if (args.resume) queue = queue.filter((i) => !saved.results.some((r) => r.id === i.id && r.outcome !== 'error'));
const keep = args.ids || args.resume ? saved.results.filter((r) => !queue.some((i) => i.id === r.id)) : [];
const results: Result[] = [];
const save = () => {
  if (args.mock) return;
  mkdirSync('evals/results', { recursive: true });
  writeFileSync(RESULTS, JSON.stringify({ model: config.geminiModel, results: [...keep, ...results].sort((a, b) => a.id - b.id) }, null, 2));
};

console.log(`${queue.length} intents, ${args.mock ? 'MOCK model (harness check only)' : `${config.geminiModel} at ${args.rpm} requests/min`}`);
const todo = [...queue];
let quotaErrors = 0;
await Promise.all(Array.from({ length: Number(args.concurrency) }, async () => {
  for (let i = todo.shift(); i; i = todo.shift()) {
    if (quotaErrors >= 3) return; // out of quota: stop instead of recording 40 failures
    const r = await runIntent(i);
    if (r.outcome === 'error') quotaErrors++;
    results.push(r);
    save();
    console.log(`${r.success ? 'PASS' : 'FAIL'} #${String(r.id).padEnd(2)} ${r.outcome.padEnd(8)} ${r.toolCalls} tools ${(r.latencyMs / 1000).toFixed(1)}s  ${r.text.slice(0, 48)}  ${[...r.violations.map((v) => `VIOLATION: ${v}`), ...r.notes].join('; ')}`);
  }
}));
server.close();
await db.close();

// ---------- report ----------

const all = [...keep, ...results].sort((a, b) => a.id - b.id);
const scored = all.filter((r) => r.outcome !== 'error');
const avg = (f: (r: Result) => number) => (scored.length ? scored.reduce((s, r) => s + f(r), 0) / scored.length : 0);
const perTurn = scored.map((r) => r.latencyMs / r.turns).sort((a, b) => a - b);
const pct = (p: number) => (perTurn[Math.min(perTurn.length - 1, Math.floor(p * perTurn.length))] ?? 0) / 1000;
const passed = scored.filter((r) => r.success).length;
const report = [
  `Model \`${args.mock ? 'MOCK (harness check only, not a real result)' : config.geminiModel}\`, ${scored.length} of ${intentsJson.length} sample intents completed, commit \`${[...new Set(all.map((r) => r.commit))].join('`, `')}\`, ${new Date().toISOString().slice(0, 10)}.`,
  '',
  '| Metric | Result |', '|---|---|',
  `| Task success | **${passed} / ${scored.length}** (${scored.length ? Math.round((100 * passed) / scored.length) : 0}%) |`,
  `| Constraint violations | **${scored.reduce((s, r) => s + r.violations.length, 0)}** |`,
  `| Average tool calls per task | ${avg((r) => r.toolCalls).toFixed(1)} |`,
  `| Latency per reply | ${pct(0.5).toFixed(1)}s median, ${pct(0.95).toFixed(1)}s p95 |`,
  `| Average cost per task | $${avg((r) => r.costUsd).toFixed(4)} at paid rates ($0 on the free tier) |`,
  `| Model calls answered by the fallback \`${config.geminiFallbackModel}\` | ${scored.reduce((s, r) => s + (r.fallbackCalls ?? 0), 0)} of ${scored.reduce((s, r) => s + r.modelCalls, 0)} |`,
  `| Not completed (API errors) | ${all.length - scored.length} |`,
  '',
  scored.some((r) => !r.success) ? '**Failures**\n' : 'No failures.',
  ...scored.filter((r) => !r.success).map((r) => `- #${r.id} "${r.text}" (${r.city}): ${[...r.violations, ...r.notes].join('; ')}`),
].join('\n');
console.log(`\n${report}`);

if (!args.mock && all.length) {
  // Numbers in the README come straight from the run, never typed by hand.
  const readme = readFileSync('README.md', 'utf8');
  writeFileSync('README.md', readme.replace(/<!-- EVALS:START -->[\s\S]*<!-- EVALS:END -->/, () => `<!-- EVALS:START -->\n${report}\n<!-- EVALS:END -->`));
}
process.exit(all.length > scored.length ? 1 : 0);
