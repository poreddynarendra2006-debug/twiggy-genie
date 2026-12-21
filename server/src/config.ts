import 'dotenv/config';

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

export const config = {
  port: num('PORT', 3000),
  publicUrl: (process.env.PUBLIC_URL || `http://localhost:${num('PORT', 3000)}`).replace(/\/$/, ''),
  databaseUrl: process.env.DATABASE_URL || '',
  pglitePath: process.env.PGLITE_PATH || './.pglite',
  geminiModel: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
  simMinuteMs: num('SIM_MINUTE_MS', 3000),
  confirmationTtlSeconds: num('CONFIRMATION_TTL_SECONDS', 600),
  evalTokensEnabled: (process.env.EVAL_TOKENS_ENABLED ?? 'true') !== 'false',
  isProd: process.env.NODE_ENV === 'production',
  /** Orders above this always need a second, explicit confirmation (M5). */
  highValueThreshold: 2000,
  sessionTtlDays: 30,
  evalTokenTtlHours: 72,
};
