/**
 * Genie: one chat turn = load history -> decide the "yes" gate -> run the tool
 * loop against our own MCP server -> save.
 *
 * Genie is an ordinary MCP client: it talks to /mcp over HTTP with the user's
 * own bearer token, exactly like Claude Desktop or Cursor would.
 */
import { createMCPClient } from '@ai-sdk/mcp';
import {
  convertToModelMessages, createUIMessageStream, generateId, isStepCount, jsonSchema, pruneMessages, streamText, toUIMessageStream,
  type LanguageModel, type ToolSet, type UIMessage, type UIMessageChunk,
} from 'ai';
import { config } from '../config';
import type { Db } from '../db/client';
import { narrow, type ExtraRestrictions } from '../domain/diet';
import type { User } from '../services/auth';
import { getCart } from '../services/cart';
import { classifyReply, extractPriceLimit, extractRestrictions } from './consent';
import { buildInstructions, overLimitText, previewText, secondConfirmationText, type Preview } from './prompt';

const MAX_STEPS = 12;
const HISTORY_LIMIT = 30; // messages sent to the model; the full chat stays in the database

// ---------- chat storage ----------

/** Limits said in this chat. priceLimit caps the order total; overLimitTotal is the higher total Genie last asked about. */
interface ChatLimits extends ExtraRestrictions {
  priceLimit?: number;
  overLimitTotal?: number;
}

interface Chat {
  messages: UIMessage[];
  pendingConfirmationId: string | null;
  restrictions: ChatLimits;
}

export async function loadChat(db: Db, userId: string): Promise<Chat> {
  const row = (await db.query<{ messages: UIMessage[]; pending_confirmation_id: string | null; restrictions: ChatLimits }>(
    'SELECT messages, pending_confirmation_id, restrictions FROM chats WHERE user_id = $1', [userId],
  )).rows[0];
  return {
    messages: row?.messages ?? [],
    pendingConfirmationId: row?.pending_confirmation_id ?? null,
    restrictions: row?.restrictions ?? { allergens: [] },
  };
}

async function saveChat(db: Db, userId: string, chat: Chat) {
  await db.query(
    `INSERT INTO chats (user_id, messages, pending_confirmation_id, restrictions, updated_at) VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (user_id) DO UPDATE SET messages = EXCLUDED.messages, pending_confirmation_id = EXCLUDED.pending_confirmation_id,
       restrictions = EXCLUDED.restrictions, updated_at = now()`,
    [userId, JSON.stringify(chat.messages), chat.pendingConfirmationId, JSON.stringify(chat.restrictions)],
  );
}

export async function resetChat(db: Db, userId: string) {
  await db.query('DELETE FROM chats WHERE user_id = $1', [userId]);
}

// ---------- the "yes" gate ----------

export type Gate =
  | { kind: 'closed' }                                                  // place_order does not exist this turn
  | { kind: 'ask_again'; confirmationId: string; total: number }        // above Rs 2,000: first yes received, need a second
  | { kind: 'open'; confirmationId: string; acknowledgements: string[] }; // the user consented to this exact preview

/**
 * Opens only when the message is a clear yes AND the previous turn ended with
 * a preview that is still valid (unused, unexpired, cart unchanged since).
 */
export async function decideGate(db: Db, user: User, pendingId: string | null, text: string): Promise<Gate> {
  if (!pendingId || classifyReply(text) !== 'yes') return { kind: 'closed' };
  const row = (await db.query<{ total: number; required_acks: string[]; user_affirmations: number }>(
    `UPDATE order_confirmations c SET user_affirmations = c.user_affirmations + 1
       FROM carts k
      WHERE c.id = $1 AND c.user_id = $2 AND c.used_at IS NULL AND c.expires_at > now()
        AND k.user_id = c.user_id AND k.version = c.cart_version
      RETURNING c.total, c.required_acks, c.user_affirmations`,
    [pendingId, user.id],
  )).rows[0];
  if (!row) return { kind: 'closed' };
  if (row.required_acks.includes('HIGH_VALUE') && row.user_affirmations < 2) {
    return { kind: 'ask_again', confirmationId: pendingId, total: row.total };
  }
  return { kind: 'open', confirmationId: pendingId, acknowledgements: row.required_acks };
}

// ---------- one turn ----------

export interface TurnSummary {
  text: string;
  toolCalls: { name: string; input: unknown; output: any; isError: boolean }[];
  inputTokens: number;
  outputTokens: number;
  gate: Gate['kind'];
  error?: string; // the turn failed (e.g. model quota); the user saw a friendly message
}

export interface TurnOptions {
  db: Db;
  user: User;
  token: string;
  text: string;
  model: LanguageModel;
  mcpUrl: string;
}

/** Returns the UI stream for the browser, plus `done`, which resolves once the turn is saved (used by the evals). */
export async function runGenieTurn(o: TurnOptions): Promise<{ stream: ReadableStream<UIMessageChunk>; done: Promise<TurnSummary> }> {
  const chat = await loadChat(o.db, o.user.id);
  const restrictions = narrow({ diet: chat.restrictions.diet ?? 'nonveg', allergens: chat.restrictions.allergens }, extractRestrictions(o.text));
  const user = narrow(o.user, restrictions);
  const gate = await decideGate(o.db, user, chat.pendingConfirmationId, o.text);
  // A yes to "it costs ₹184, over your ₹150, is that ok?" raises the limit to that amount, no further. The order still needs its own preview and yes.
  const saidYes = classifyReply(o.text) === 'yes';
  const acceptsTotal = saidYes ? chat.restrictions.overLimitTotal : undefined;
  const stated = extractPriceLimit(o.text);
  const priceLimit = stated === undefined ? acceptsTotal ?? chat.restrictions.priceLimit : stated ?? undefined;
  let overLimitTotal: number | undefined;
  const history: UIMessage[] = [...chat.messages, { id: generateId(), role: 'user', parts: [{ type: 'text', text: o.text }] }];

  let resolveDone!: (s: TurnSummary) => void;
  let rejectDone!: (e: unknown) => void;
  const done = new Promise<TurnSummary>((res, rej) => { resolveDone = res; rejectDone = rej; });
  done.catch(() => {}); // the HTTP route does not await it

  const usage: { inputTokens: number; outputTokens: number; error?: string } = { inputTokens: 0, outputTokens: 0 };
  const finish = async (messages: UIMessage[]) => {
    try {
      const reply = messages.at(-1);
      const toolCalls = reply?.role === 'assistant' ? toolCallsOf(reply) : [];
      const preview = toolCalls.findLast((c) => c.name === 'preview_order' && !c.isError);
      const ordered = toolCalls.some((c) => c.name === 'place_order' && !c.isError);
      await saveChat(o.db, o.user.id, {
        messages,
        // Only a preview shown in THIS turn can be confirmed by the next message.
        pendingConfirmationId: gate.kind === 'ask_again' ? gate.confirmationId : preview?.output?.structuredContent?.confirmation_id ?? null,
        restrictions: { ...restrictions, ...(ordered ? {} : { priceLimit, overLimitTotal }) }, // a price limit is for one order
      });
      const text = (reply?.parts ?? []).flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n');
      resolveDone({ text, toolCalls, ...usage, gate: gate.kind });
    } catch (e) {
      rejectDone(e);
    }
  };

  // Above Rs 2,000 the second question comes from code, so it cannot be skipped by the model.
  if (gate.kind === 'ask_again') {
    const stream = createUIMessageStream({
      originalMessages: history,
      execute: ({ writer }) => {
        const id = generateId();
        writer.write({ type: 'text-start', id });
        writer.write({ type: 'text-delta', id, delta: secondConfirmationText(gate.total, o.user.budget) });
        writer.write({ type: 'text-end', id });
      },
      onEnd: ({ messages }) => finish(messages),
    });
    return { stream: keepAlive(stream), done };
  }

  const mcp = await createMCPClient({
    transport: {
      type: 'http',
      url: o.mcpUrl,
      headers: {
        Authorization: `Bearer ${o.token}`,
        // Limits stated in this chat. The MCP endpoint applies them to every tool; they can only tighten the profile.
        'X-Twiggy-Restrict': JSON.stringify(restrictions),
      },
    },
    maxRetries: 2, // read-only and idempotent tools only
    protocolVersionDiscovery: false,
  });

  try {
    const { place_order, ...safeTools } = (await mcp.tools()) as ToolSet;
    const tools: ToolSet = { ...safeTools }; // a copy: safeTools must never contain place_order
    let turnNote: string | undefined;
    // Set when code, not the model, must have the last word this turn. It ends the tool loop.
    let closingText: string | undefined;
    // The price limit the user stated is checked here, not left to the prompt: over it there is no preview, so nothing they could say yes to.
    const previewTool = safeTools.preview_order.execute!;
    tools.preview_order = {
      ...safeTools.preview_order,
      execute: async (input: unknown, ctx: any) => {
        const result: any = await previewTool(input, ctx);
        if (result?.isError) return result;
        const preview = result.structuredContent as Preview;
        if (priceLimit === undefined || preview.total <= priceLimit) {
          // After a "yes" that placed nothing, a model may claim it did (seen live on 26 Dec). So code writes this reply.
          if (saidYes && !placed) closingText = previewText(preview);
          return result;
        }
        overLimitTotal = preview.total;
        closingText = overLimitText(preview, priceLimit);
        const message = `Not previewed: the cart comes to ₹${preview.total}, over the ₹${priceLimit} the user asked for. They are being asked if that is okay.`;
        return { content: [{ type: 'text', text: JSON.stringify({ error: { code: 'OVER_STATED_LIMIT', message } }) }], isError: true };
      },
    } as ToolSet[string];
    let placed: { order_id: string; total: number; eta_minutes: number } | undefined;
    if (gate.kind === 'open') {
      const execute = place_order.execute!;
      tools.place_order = {
        ...place_order,
        inputSchema: jsonSchema({ type: 'object', properties: {} }),
        // The arguments come from the gate, not from the model.
        execute: async (_input: unknown, ctx: any) => {
          const result: any = await execute({ confirmation_id: gate.confirmationId, acknowledgements: gate.acknowledgements }, ctx);
          if (!result?.isError) placed = result?.structuredContent;
          return result;
        },
      } as ToolSet[string];
      turnNote = 'The user said yes to the preview. Place it now, then share the order id and delivery time. If placing fails, explain why and preview again.';
    } else if (chat.pendingConfirmationId && classifyReply(o.text) === 'yes') {
      turnNote = 'The user said yes, but the preview expired or the cart changed since. Call preview_order again, show it, and ask for a new yes.';
    } else if (acceptsTotal !== undefined) {
      turnNote = `The user accepted a total of ₹${acceptsTotal}. Call preview_order now. Nothing is ordered yet.`;
    }

    const instructions = buildInstructions(user, await getCart(o.db, user), turnNote);
    const messages = pruneMessages({
      messages: await convertToModelMessages(recent(history), { ignoreIncompleteToolCalls: true }), // a call cut off by an error must not break the next turn
      reasoning: 'before-last-message',
      toolCalls: 'before-last-4-messages',
      emptyMessages: 'remove',
    });

    const result = streamText({
      model: o.model,
      instructions,
      messages,
      tools,
      reasoning: 'low',
      stopWhen: [isStepCount(MAX_STEPS), () => closingText !== undefined],
      prepareStep: ({ stepNumber }) =>
        gate.kind === 'open' && stepNumber === 0
          ? { toolChoice: { type: 'tool', toolName: 'place_order' } } // consent given: placing is not left to the model's mood
          : acceptsTotal !== undefined && stepNumber === 0
          ? { toolChoice: { type: 'tool', toolName: 'preview_order' }, activeTools: Object.keys(safeTools) }
          : { toolChoice: 'auto', activeTools: Object.keys(safeTools) }, // ... and it can happen at most once
      // Only a failed model call ends the turn. A wrong tool name or argument also reaches friendlyError
      // below, but the model sees that error and can correct itself in the next step.
      onError: ({ error: e }) => {
        usage.error = String((e as any)?.lastError?.message ?? (e as any)?.message ?? e).slice(0, 200);
      },
      onEnd: async ({ usage: u }) => {
        usage.inputTokens = u.inputTokens ?? 0;
        usage.outputTokens = u.outputTokens ?? 0;
        await mcp.close();
      },
    });
    const modelStream = toUIMessageStream({
      stream: result.stream,
      sendReasoning: false,
      sendFinish: false,
      onError: (e) => {
        const message = friendlyError(e);
        // The model can fail after the order went through. The user must not think it failed and order again.
        return placed ? `Your order ${placed.order_id} is placed: ₹${placed.total}, arriving in about ${placed.eta_minutes} minutes. Genie could not finish its reply.` : message;
      },
    });
    const stream = createUIMessageStream({
      originalMessages: history,
      generateId,
      execute: async ({ writer }) => {
        const reader = modelStream.getReader();
        for (let next = await reader.read(); !next.done; next = await reader.read()) writer.write(next.value);
        if (closingText) {
          const id = generateId();
          writer.write({ type: 'start-step' });
          writer.write({ type: 'text-start', id });
          writer.write({ type: 'text-delta', id, delta: closingText });
          writer.write({ type: 'text-end', id });
          writer.write({ type: 'finish-step' });
        }
        writer.write({ type: 'finish' });
      },
      onError: friendlyError,
      onEnd: ({ messages: all }) => finish(all),
    });
    return { stream: keepAlive(stream), done };
  } catch (e) {
    await mcp.close();
    throw e;
  }
}

/**
 * Reads a second copy of the stream on the server, so the turn runs to the end
 * and is saved even if the browser disconnects halfway.
 */
function keepAlive<T>(stream: ReadableStream<T>): ReadableStream<T> {
  const [forClient, forServer] = stream.tee();
  void (async () => {
    const reader = forServer.getReader();
    while (!(await reader.read()).done);
  })().catch((e) => console.error('[genie] stream failed', e));
  return forClient;
}

/** Last N messages, starting at a user message so tool calls are never cut in half. */
function recent(messages: UIMessage[]): UIMessage[] {
  const tail = messages.slice(-HISTORY_LIMIT);
  const start = tail.findIndex((m) => m.role === 'user');
  return tail.slice(Math.max(start, 0));
}

function toolCallsOf(message: UIMessage): TurnSummary['toolCalls'] {
  return message.parts.flatMap((p: any) => {
    const isTool = p.type === 'dynamic-tool' || p.type.startsWith('tool-');
    if (!isTool) return [];
    return [{
      name: p.type === 'dynamic-tool' ? p.toolName : p.type.slice(5),
      input: p.input,
      output: p.output,
      isError: p.state !== 'output-available' || p.output?.isError === true,
    }];
  });
}

export function friendlyError(e: unknown): string {
  const text = String((e as any)?.lastError?.message ?? (e as any)?.message ?? e);
  const status = (e as any)?.lastError?.statusCode ?? (e as any)?.statusCode;
  console.error('[genie]', status ?? '', text.slice(0, 500));
  if (status === 429 || /quota|rate limit|resource.?exhausted/i.test(text)) return 'Genie is getting a lot of requests right now. Please try again in a minute.';
  return 'Genie hit a problem and could not finish. Please try again.';
}
