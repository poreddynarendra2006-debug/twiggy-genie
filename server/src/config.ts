import 'dotenv/config';

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

export const config = {
  port: num('PORT', 3000),
  // Render sets RENDER_EXTERNAL_URL itself, so the hosted service needs no PUBLIC_URL.
  publicUrl: (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${num('PORT', 3000)}`).replace(/\/$/, ''),
  // Render puts every service behind Cloudflare, which sets this header itself and overwrites
  // whatever the visitor sent. Anywhere else a visitor could fake it, so it is ignored.
  clientIpHeader: process.env.RENDER ? 'cf-connecting-ip' : '',
  databaseUrl: process.env.DATABASE_URL || '',
  pglitePath: process.env.PGLITE_PATH || './.pglite',
  geminiModel: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
  geminiFallbackModel: process.env.GEMINI_FALLBACK_MODEL ?? 'gemini-3.1-flash-lite',
  geminiTimeoutMs: num('GEMINI_TIMEOUT_MS', 12_000),
  simMinuteMs: num('SIM_MINUTE_MS', 3000),
  confirmationTtlSeconds: num('CONFIRMATION_TTL_SECONDS', 600),
  evalTokensEnabled: (process.env.EVAL_TOKENS_ENABLED ?? 'true') !== 'false',
  isProd: process.env.NODE_ENV === 'production',
  /** Orders above this always need a second, explicit confirmation (M5). */
  highValueThreshold: 2000,
  sessionTtlDays: 30,
  evalTokenTtlHours: 72,
};
