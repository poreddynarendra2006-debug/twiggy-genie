/**
 * HTTP surface: REST API for the Genie web app, the eval-token contract,
 * SSE for live cart/order updates, and the MCP endpoint at /mcp.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import cookieParser from 'cookie-parser';
import express, { type NextFunction, type Request, type Response } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { config } from './config';
import type { Db } from './db/client';
import { DIETS, narrow } from './domain/diet';
import { AppError } from './domain/errors';
import { buildMcpServer } from './mcp/server';
import * as auth from './services/auth';
import { addToCart, clearCart, getCart, updateCartItem } from './services/cart';
import { getMenu, searchRestaurants } from './services/catalog';
import { subscribe } from './services/events';
import { cancelOrder, getOrder, listOrders, placeOrder, previewOrder, usuals } from './services/orders';

const SESSION_COOKIE = 'tg_session';

declare module 'express-serve-static-core' {
  interface Request {
    user?: auth.User;
    token?: string;
  }
}

type Handler = (req: Request, res: Response) => Promise<unknown>;
/** Wrap an async handler: JSON-encode the result, route errors to the error handler. */
const h = (fn: Handler) => (req: Request, res: Response, next: NextFunction) =>
  fn(req, res).then((data) => { if (!res.headersSent) res.json(data); }, next);

function bearer(req: Request): string | undefined {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '');
  return m?.[1].trim();
}

export function createApp(db: Db, opts: { mountChat?: (app: express.Express, requireUser: express.RequestHandler) => void } = {}) {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(express.json({ limit: '200kb' }));
  app.use(cookieParser());

  // On Render, req.ip is one of its proxies, so without the header all visitors would share one limit.
  const visitor = (req: Request) =>
    ipKeyGenerator((config.clientIpHeader && req.get(config.clientIpHeader)) || req.ip || 'unknown');
  const limiter = (max: number) => rateLimit({ windowMs: 60_000, limit: max, keyGenerator: visitor, standardHeaders: 'draft-8', legacyHeaders: false });

  /** Web app: session cookie or bearer. MCP: bearer only (no cookies, so no CSRF). */
  const requireUser = (allowCookie: boolean) => async (req: Request, res: Response, next: NextFunction) => {
    try {
      const token = bearer(req) ?? (allowCookie ? req.cookies?.[SESSION_COOKIE] : undefined);
      const user = await auth.userFromToken(db, token);
      if (!user) {
        res.setHeader('WWW-Authenticate', 'Bearer realm="twiggy"');
        res.status(401).json({ error: { code: 'UNAUTHENTICATED', message: 'Missing or invalid token. See README: POST /api/eval/token or sign in.' } });
        return;
      }
      req.user = user;
      req.token = token;
      next();
    } catch (e) {
      next(e);
    }
  };
  const webUser = requireUser(true);

  const setSession = (res: Response, token: string) =>
    res.cookie(SESSION_COOKIE, token, {
      httpOnly: true,
      secure: config.isProd,
      sameSite: 'lax',
      maxAge: config.sessionTtlDays * 86_400_000,
      path: '/',
    });

  app.get('/healthz', (_req, res) => res.json({ ok: true }));

  // ---------- auth ----------
  app.post('/api/auth/signup', limiter(20), h(async (req, res) => {
    const user = await auth.signup(db, req.body);
    setSession(res, await auth.issueToken(db, user.id, 'session', config.sessionTtlDays * 24));
    return { user: auth.publicProfile(user) };
  }));

  app.post('/api/auth/login', limiter(20), h(async (req, res) => {
    const user = await auth.login(db, req.body?.email, req.body?.password);
    setSession(res, await auth.issueToken(db, user.id, 'session', config.sessionTtlDays * 24));
    return { user: auth.publicProfile(user) };
  }));

  app.post('/api/auth/logout', h(async (req, res) => {
    const token = req.cookies?.[SESSION_COOKIE];
    if (token) await auth.revokeToken(db, token);
    res.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  }));

  app.get('/api/me', webUser, h(async (req) => ({ user: auth.publicProfile(req.user!), usuals: await usuals(db, req.user!) })));

  app.put('/api/me/profile', webUser, h(async (req) => ({ user: auth.publicProfile(await auth.updateProfile(db, req.user!.id, req.body)) })));

  /** Personal MCP token for Claude Desktop / Cursor. Shown once; only its hash is stored. */
  app.post('/api/me/mcp-token', webUser, limiter(10), h(async (req) => ({
    token: await auth.issueToken(db, req.user!.id, 'mcp', 24 * 90, String(req.body?.label ?? 'mcp').slice(0, 40)),
    mcp_url: `${config.publicUrl}/mcp`,
  })));

  // ---------- required contract: eval tokens ----------
  app.post('/api/eval/token', limiter(60), h(async (req) => {
    if (!config.evalTokensEnabled) throw new AppError('DISABLED', 'Eval tokens are disabled.', 403);
    const { token } = await auth.createEvalUser(db, req.body ?? {});
    return { token };
  }));

  // ---------- commerce REST API ----------
  const searchQuery = z.object({
    query: z.string().max(200).optional(),
    cuisine: z.string().max(50).optional(),
    max_price: z.coerce.number().positive().optional(),
    min_rating: z.coerce.number().min(0).max(5).optional(),
    max_eta_minutes: z.coerce.number().int().positive().optional(),
    min_spice: z.coerce.number().int().min(0).max(5).optional(),
    max_spice: z.coerce.number().int().min(0).max(5).optional(),
    include_closed: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
    sort: z.enum(['relevance', 'rating', 'eta', 'price']).optional(),
    limit: z.coerce.number().int().min(1).max(10).optional(),
  });
  app.get('/api/restaurants', webUser, h(async (req) => searchRestaurants(db, req.user!, searchQuery.parse(req.query))));
  app.get('/api/restaurants/:id/menu', webUser, h(async (req) => getMenu(db, req.user!, String(req.params.id))));

  app.get('/api/cart', webUser, h(async (req) => getCart(db, req.user!)));
  app.post('/api/cart/items', webUser, h(async (req) => {
    const b = z.object({ dish_id: z.string(), quantity: z.number().int().default(1), replace_cart: z.boolean().default(false) }).parse(req.body);
    return addToCart(db, req.user!, b.dish_id, b.quantity, b.replace_cart);
  }));
  app.patch('/api/cart/items/:dishId', webUser, h(async (req) =>
    updateCartItem(db, req.user!, String(req.params.dishId), z.number().int().parse(req.body?.quantity))));
  app.delete('/api/cart', webUser, h(async (req) => clearCart(db, req.user!)));

  app.post('/api/orders/preview', webUser, h(async (req) => previewOrder(db, req.user!)));
  app.post('/api/orders', webUser, h(async (req) => {
    const b = z.object({ confirmation_id: z.string(), acknowledgements: z.array(z.string()).default([]) }).parse(req.body);
    return placeOrder(db, req.user!, b.confirmation_id, b.acknowledgements);
  }));
  app.get('/api/orders', webUser, h(async (req) => ({ orders: await listOrders(db, req.user!, 20) })));
  app.get('/api/orders/:id', webUser, h(async (req) => getOrder(db, req.user!, String(req.params.id))));
  app.post('/api/orders/:id/cancel', webUser, h(async (req) => cancelOrder(db, req.user!, String(req.params.id))));

  // ---------- live updates (G3): server-sent events ----------
  app.get('/api/events', webUser, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write(': connected\n\n');
    const unsubscribe = subscribe(req.user!.id, (e) => res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`));
    const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
    req.on('close', () => {
      clearInterval(ping);
      unsubscribe();
    });
  });

  // ---------- Genie chat (mounted by the agent module) ----------
  opts.mountChat?.(app, webUser);

  // ---------- MCP: Streamable HTTP, stateless, bearer auth per user ----------
  const mcpLimiter = rateLimit({ windowMs: 60_000, limit: 300, keyGenerator: (req) => req.user!.id, standardHeaders: 'draft-8', legacyHeaders: false });
  /** Optional extra limits for this request. narrow() can only tighten the profile, so any caller may send it. */
  const restrictHeader = z.object({ diet: z.enum(DIETS).optional(), allergens: z.array(z.string().max(40)).max(30).default([]) });
  app.post('/mcp', requireUser(false), mcpLimiter, async (req, res, next) => {
    try {
      const raw = req.get('x-twiggy-restrict');
      let user = req.user!;
      if (raw) {
        try {
          user = narrow(user, restrictHeader.parse(JSON.parse(raw)));
        } catch {
          throw new AppError('BAD_RESTRICTIONS', 'X-Twiggy-Restrict must be JSON like {"diet":"veg","allergens":["peanut"]}.'); // fail closed
        }
      }
      const server = buildMcpServer(db, user);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => {
        transport.close();
        server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      next(e);
    }
  });
  const mcpMethodNotAllowed = (_req: Request, res: Response) =>
    res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed: this MCP server is stateless, use POST.' }, id: null });
  app.get('/mcp', mcpMethodNotAllowed);
  app.delete('/mcp', mcpMethodNotAllowed);

  // ---------- Genie web app (built SPA) ----------
  const dist = fileURLToPath(new URL('../../web/dist', import.meta.url));
  if (existsSync(dist)) {
    app.use(express.static(dist, { index: false, maxAge: '1h' }));
    app.get(/^\/(?!api\/|mcp).*/, (_req, res) => res.sendFile('index.html', { root: dist }));
  }

  // ---------- errors ----------
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) {
      res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
    } else if (err instanceof z.ZodError) {
      res.status(400).json({ error: { code: 'VALIDATION', message: err.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') } });
    } else if ((err as any)?.type === 'entity.parse.failed') {
      res.status(400).json({ error: { code: 'BAD_JSON', message: 'Request body is not valid JSON.' } });
    } else {
      console.error(err);
      res.status(500).json({ error: { code: 'INTERNAL', message: 'Internal error.' } });
    }
  });

  return app;
}
