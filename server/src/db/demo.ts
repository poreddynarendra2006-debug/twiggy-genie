/**
 * Demo logins for reviewers (listed in the README, so the password is public on
 * purpose). They are ordinary accounts with no extra rights. Every restart puts
 * their profile and password back, in case someone edited them.
 */
import bcrypt from 'bcryptjs';
import { CITIES, type City } from '../domain/geo';
import type { Diet } from '../domain/diet';
import type { Queryable } from './client';

export const DEMO_PASSWORD = 'twiggy-demo';
export const DEMO_USERS: { email: string; name: string; diet: Diet; allergens: string[]; budget: number; city: City }[] = [
  { email: 'veg@twiggy.demo', name: 'Asha', diet: 'veg', allergens: ['peanut'], budget: 500, city: 'Bengaluru' },
  { email: 'jain@twiggy.demo', name: 'Jinal', diet: 'jain', allergens: [], budget: 400, city: 'Mumbai' },
  { email: 'nonveg@twiggy.demo', name: 'Imran', diet: 'nonveg', allergens: ['shellfish'], budget: 1000, city: 'Hyderabad' },
];

export async function seedDemoUsers(db: Queryable) {
  const hash = await bcrypt.hash(DEMO_PASSWORD, 10);
  for (const u of DEMO_USERS) {
    const c = CITIES[u.city];
    await db.query(
      `INSERT INTO users (email, password_hash, name, diet, allergens, budget, city, address_line, lat, lng)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash, name = EXCLUDED.name, diet = EXCLUDED.diet,
         allergens = EXCLUDED.allergens, budget = EXCLUDED.budget, city = EXCLUDED.city, address_line = EXCLUDED.address_line,
         lat = EXCLUDED.lat, lng = EXCLUDED.lng`,
      [u.email, hash, u.name, u.diet, u.allergens, u.budget, u.city, c.defaultAddress, c.lat, c.lng],
    );
  }
}
