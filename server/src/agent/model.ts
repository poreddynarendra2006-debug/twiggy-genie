/**
 * The Gemini model behind Genie, with a fallback: if the main model is
 * overloaded, out of quota or silent, the same request goes to the next one.
 */
import { createGoogle } from '@ai-sdk/google';
import { wrapLanguageModel, type LanguageModel } from 'ai';
import { config } from '../config';
import { AppError } from '../domain/errors';

type Model = Extract<LanguageModel, { specificationVersion: 'v4' }>;

/** Worth trying another model: quota (429), server trouble (5xx), or no HTTP answer at all. A 400 would fail there too. */
const isBusy = (e: any) => e?.statusCode === undefined || e.statusCode === 429 || e.statusCode >= 500;

export function withFallback(models: Model[], opts: { timeoutMs?: number; onUse?: (modelId: string) => void } = {}): LanguageModel {
  let current = 0; // stay with the model that worked for the rest of this turn
  return wrapLanguageModel({
    model: models[0],
    middleware: {
      wrapStream: async ({ params }) => {
        let lastError: unknown;
        for (let n = 0; n < models.length; n++) {
          const index = (current + n) % models.length;
          const model = models[index];
          // The time limit covers waiting for the reply to start, not the reply itself. The last option gets longer: nothing is left after it.
          const slow = new AbortController();
          const timer = setTimeout(() => slow.abort(new Error('no answer in time')), (opts.timeoutMs ?? config.geminiTimeoutMs) * (n === models.length - 1 ? 3 : 1));
          try {
            const result = await model.doStream({ ...params, abortSignal: params.abortSignal ? AbortSignal.any([params.abortSignal, slow.signal]) : slow.signal });
            current = index;
            opts.onUse?.(model.modelId);
            return result;
          } catch (e) {
            if (params.abortSignal?.aborted || !isBusy(e)) throw e;
            lastError = e;
            console.warn(`[genie] ${model.modelId} unavailable (${(e as any)?.statusCode ?? 'no answer'})`);
          } finally {
            clearTimeout(timer);
          }
        }
        throw lastError;
      },
    },
  });
}

/** One instance per turn. */
export function geminiModel(onUse?: (modelId: string) => void): LanguageModel {
  const apiKey = process.env.GOOGLE_GENERATIVE_AI_API_KEY;
  if (!apiKey) throw new AppError('NO_MODEL', 'Genie is not configured: set GOOGLE_GENERATIVE_AI_API_KEY on the server.', 503);
  const google = createGoogle({ apiKey });
  return withFallback([config.geminiModel, config.geminiFallbackModel].filter(Boolean).map((id) => google(id)), { onUse });
}
