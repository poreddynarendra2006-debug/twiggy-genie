import { createGoogle } from '@ai-sdk/google';
import { pipeUIMessageStreamToResponse, type LanguageModel } from 'ai';
import type { Express, RequestHandler } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { config } from '../config';
import type { Db } from '../db/client';
import { AppError } from '../domain/errors';
import { loadChat, resetChat, runGenieTurn } from './genie';

export function geminiModel(): LanguageModel {
  const apiKey = process.env.GOOGLE_GENERATIVE_AI_API_KEY;
  if (!apiKey) throw new AppError('NO_MODEL', 'Genie is not configured: set GOOGLE_GENERATIVE_AI_API_KEY on the server.', 503);
  return createGoogle({ apiKey })(config.geminiModel);
}

export function mountChat(db: Db, getModel: () => LanguageModel = geminiModel) {
  return (app: Express, requireUser: RequestHandler) => {
    const busy = new Set<string>(); // one turn at a time per user
    const limiter = rateLimit({ windowMs: 60_000, limit: 20, keyGenerator: (req) => req.user!.id, standardHeaders: 'draft-8', legacyHeaders: false,
      message: { error: { code: 'RATE_LIMITED', message: 'Too many messages. Please wait a minute.' } } });

    app.get('/api/chat', requireUser, async (req, res) => {
      res.json({ messages: (await loadChat(db, req.user!.id)).messages });
    });

    app.delete('/api/chat', requireUser, async (req, res) => {
      if (busy.has(req.user!.id)) throw new AppError('BUSY', 'Genie is still answering.', 409);
      await resetChat(db, req.user!.id);
      res.json({ ok: true });
    });

    /** The client sends only its new text; history and the pending preview live on the server. */
    app.post('/api/chat', requireUser, limiter, async (req, res) => {
      const { text } = z.object({ text: z.string().trim().min(1).max(1000) }).parse(req.body);
      const userId = req.user!.id;
      if (busy.has(userId)) throw new AppError('BUSY', 'Genie is still answering your last message.', 409);
      busy.add(userId);
      try {
        const { stream, done } = await runGenieTurn({
          db, user: req.user!, token: req.token!, text, model: getModel(),
          mcpUrl: `http://127.0.0.1:${req.socket.localPort}/mcp`, // our own MCP server, without leaving the machine
        });
        done.catch((e) => console.error('[genie] turn failed', e)).finally(() => busy.delete(userId));
        await pipeUIMessageStreamToResponse({ stream, response: res, headers: { 'X-Accel-Buffering': 'no' } });
      } catch (e) {
        busy.delete(userId);
        throw e;
      }
    });
  };
}
