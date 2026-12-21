/**
 * Users, profiles and bearer tokens.
 * Tokens are 32 random bytes; only their SHA-256 hash is stored, so a database
 * leak does not leak usable tokens. The same token type authenticates the web
 * app (in an httpOnly cookie) and MCP clients (Authorization: Bearer).
 */
import { createHash, randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { config } from '../config';
import type { Queryable } from '../db/client';
import { DIETS, normalizeAllergens, normalizeDiet, type Diet } from '../domain/diet';
import { AppError } from '../domain/errors';
import { CITIES, CITY_NAMES, normalizeCity, type City } from '../domain/geo';

export interface User {
  id: string;
  email: string;
  name: string;
  diet: Diet;
  allergens: string[];
  budget: number;
  city: City;
  address_line: string;
  lat: number;
  lng: number;
  is_eval: boolean;
}

const USER_COLS = 'id, email, name, diet, allergens, budget, city, address_line, lat, lng, is_eval';

export const profileSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  diet: z.string().transform((v, ctx) => {
    const d = normalizeDiet(v);
    if (!d) ctx.addIssue({ code: 'custom', message: `diet must be one of ${DIETS.join(', ')}` });
    return d as Diet;
  }),
  allergens: z.array(z.string().max(40)).max(20).default([]).transform((a) => normalizeAllergens(a)),
  budget: z.coerce.number().int().min(50).max(100000).default(500),
  city: z.string().transform((v, ctx) => {
    const c = normalizeCity(v);
    if (!c) ctx.addIssue({ code: 'custom', message: `city must be one of ${CITY_NAMES.join(', ')}` });
    return c as City;
  }),
  address_line: z.string().trim().min(3).max(200).optional(),
});
export type ProfileInput = z.input<typeof profileSchema>;

export const signupSchema = profileSchema.extend({
  email: z.string().trim().toLowerCase().email().max(200),
  password: z.string().min(8).max(200),
  name: z.string().trim().min(1).max(80),
});

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const DUMMY_HASH = bcrypt.hashSync('timing-equaliser', 10);

export function newToken(): string {
  return `tg_${randomBytes(32).toString('base64url')}`;
}

export async function issueToken(db: Queryable, userId: string, kind: 'session' | 'mcp' | 'eval', ttlHours: number | null, label?: string) {
  const token = newToken();
  await db.query(
    `INSERT INTO api_tokens (user_id, token_hash, kind, label, expires_at)
     VALUES ($1, $2, $3, $4, CASE WHEN $5::int IS NULL THEN NULL ELSE now() + make_interval(hours => $5::int) END)`,
    [userId, sha256(token), kind, label ?? null, ttlHours],
  );
  return token;
}

export async function userFromToken(db: Queryable, token: string | undefined | null): Promise<User | null> {
  if (!token || !token.startsWith('tg_') || token.length > 100) return null;
  const { rows } = await db.query<User>(
    `SELECT ${USER_COLS.split(', ').map((c) => `u.${c}`).join(', ')}
       FROM api_tokens t JOIN users u ON u.id = t.user_id
      WHERE t.token_hash = $1 AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > now())`,
    [sha256(token)],
  );
  return rows[0] ?? null;
}

export async function revokeToken(db: Queryable, token: string) {
  await db.query('UPDATE api_tokens SET revoked_at = now() WHERE token_hash = $1', [sha256(token)]);
}

function addressFor(city: City, line?: string) {
  const c = CITIES[city];
  // Geocoding is out of scope: every address is placed at its city's centre point.
  return { address_line: line || c.defaultAddress, lat: c.lat, lng: c.lng };
}

export async function signup(db: Queryable, input: unknown): Promise<User> {
  const p = signupSchema.parse(input);
  const exists = await db.query('SELECT 1 FROM users WHERE email = $1', [p.email]);
  if (exists.rows.length) throw new AppError('EMAIL_TAKEN', 'An account with this email already exists.', 409);
  const hash = await bcrypt.hash(p.password, 10);
  const addr = addressFor(p.city, p.address_line);
  const { rows } = await db.query<User>(
    `INSERT INTO users (email, password_hash, name, diet, allergens, budget, city, address_line, lat, lng)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING ${USER_COLS}`,
    [p.email, hash, p.name, p.diet, p.allergens, p.budget, p.city, addr.address_line, addr.lat, addr.lng],
  );
  return rows[0];
}

export async function login(db: Queryable, email: string, password: string): Promise<User> {
  const { rows } = await db.query<User & { password_hash: string | null }>(
    `SELECT ${USER_COLS}, password_hash FROM users WHERE email = $1`,
    [String(email || '').trim().toLowerCase()],
  );
  const u = rows[0];
  // Compare against a dummy hash when the user is missing so timing does not reveal which emails exist.
  const ok = await bcrypt.compare(String(password || ''), u?.password_hash ?? DUMMY_HASH);
  if (!u || !u.password_hash || !ok) throw new AppError('BAD_CREDENTIALS', 'Wrong email or password.', 401);
  const { password_hash: _, ...user } = u;
  return user;
}

export async function updateProfile(db: Queryable, userId: string, input: unknown): Promise<User> {
  const p = profileSchema.parse(input);
  const addr = addressFor(p.city, p.address_line);
  const { rows } = await db.query<User>(
    `UPDATE users SET name = COALESCE($2, name), diet = $3, allergens = $4, budget = $5, city = $6,
            address_line = $7, lat = $8, lng = $9
      WHERE id = $1 RETURNING ${USER_COLS}`,
    [userId, p.name ?? null, p.diet, p.allergens, p.budget, p.city, addr.address_line, addr.lat, addr.lng],
  );
  return rows[0];
}

/** POST /api/eval/token: a fresh, token-only user with the given profile (required contract). */
export async function createEvalUser(db: Queryable, input: unknown): Promise<{ user: User; token: string }> {
  const p = profileSchema.parse(input);
  const addr = addressFor(p.city, p.address_line);
  const email = `eval+${randomBytes(6).toString('hex')}@eval.twiggy.local`;
  const { rows } = await db.query<User>(
    `INSERT INTO users (email, name, diet, allergens, budget, city, address_line, lat, lng, is_eval)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, TRUE) RETURNING ${USER_COLS}`,
    [email, p.name ?? 'Eval user', p.diet, p.allergens, p.budget, p.city, addr.address_line, addr.lat, addr.lng],
  );
  const token = await issueToken(db, rows[0].id, 'eval', config.evalTokenTtlHours, 'eval');
  return { user: rows[0], token };
}

export function publicProfile(u: User) {
  return {
    name: u.name,
    email: u.is_eval ? null : u.email,
    diet: u.diet,
    allergens: u.allergens,
    budget: u.budget,
    city: u.city,
    delivery_address: u.address_line,
  };
}
