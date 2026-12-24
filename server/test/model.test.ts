/** The model fallback: a busy Gemini model must not take Genie down. */
import { simulateReadableStream, streamText } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { withFallback } from '../src/agent/model';

const error = (statusCode: number) => Object.assign(new Error(`HTTP ${statusCode}`), { statusCode });
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };

function model(modelId: string, behave: 'ok' | 'silent' | number) {
  let calls = 0;
  const m = new MockLanguageModelV4({
    modelId,
    doStream: async (o: any) => {
      calls++;
      if (typeof behave === 'number') throw error(behave);
      if (behave === 'silent') await new Promise((_, reject) => o.abortSignal.addEventListener('abort', () => reject(o.abortSignal.reason)));
      return { stream: simulateReadableStream({ chunks: [
        { type: 'stream-start', warnings: [] }, { type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: modelId }, { type: 'text-end', id: 't' },
        { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage },
      ] as any[] }) };
    },
  });
  return { m, calls: () => calls };
}
const say = (m: ReturnType<typeof withFallback>) => streamText({ model: m, prompt: 'hi', maxRetries: 0, onError: () => {} }).text;

describe('model fallback', () => {
  it.each([[503], [429], ['silent']] as const)('uses the second model when the first is: %s', async (state) => {
    const used: string[] = [];
    const [a, b] = [model('main', state), model('backup', 'ok')];
    const m = withFallback([a.m, b.m], { timeoutMs: 50, onUse: (id) => used.push(id) });
    expect(await say(m)).toBe('backup');
    expect(await say(m)).toBe('backup');
    expect(a.calls()).toBe(1); // stays with the one that works
    expect(used).toEqual(['backup', 'backup']);
  });
  it('does not hide a bad request behind the fallback', async () => {
    const [a, b] = [model('main', 400), model('backup', 'ok')];
    await expect(say(withFallback([a.m, b.m]))).rejects.toThrow();
    expect(b.calls()).toBe(0);
  });
  it('fails when every model is down', async () => {
    await expect(say(withFallback([model('main', 503).m, model('backup', 503).m]))).rejects.toThrow();
  });
});
