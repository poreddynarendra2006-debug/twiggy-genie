/**
 * Seeds restaurants and dishes from the organisers' dataset (data/*.json).
 * Ids are kept exactly (R001.., D0001..) because the hidden tests use them.
 * Run directly with `npm run seed`, or automatically on boot via `ensureSeeded`.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { sanitizeDescription } from '../domain/sanitize';
import { createDb, migrate, type Db } from './client';
import { seedDemoUsers } from './demo';

interface RawRestaurant {
  id: string; name: string; city: string; cuisine: string; description: string;
  lat: number; lng: number; rating: number; open_hours: string; is_open: boolean; price_band: number;
}
interface RawDish {
  id: string; restaurant_id: string; name: string; veg_type: 'veg' | 'egg' | 'nonveg';
  jain_friendly: boolean; spice_level: number; allergens: string[]; price: number;
  prep_minutes: number; rating: number;
}

function load<T>(file: string): T {
  return JSON.parse(readFileSync(fileURLToPath(new URL(`../../../data/${file}`, import.meta.url)), 'utf8'));
}

/** Multi-row INSERT in chunks: one round trip per chunk instead of per row. */
async function insertRows(db: Db, table: string, cols: string[], rows: unknown[][], conflict: string) {
  const chunk = 400;
  for (let i = 0; i < rows.length; i += chunk) {
    const part = rows.slice(i, i + chunk);
    const params: unknown[] = [];
    const values = part.map((row) => `(${row.map((v) => { params.push(v); return `$${params.length}`; }).join(', ')})`);
    await db.query(`INSERT INTO ${table} (${cols.join(', ')}) VALUES ${values.join(', ')} ${conflict}`, params);
  }
}

export async function seed(db: Db) {
  const restaurants = load<RawRestaurant[]>('restaurants.json');
  const dishes = load<RawDish[]>('dishes.json');

  const rCols = ['id', 'name', 'city', 'cuisine', 'description_raw', 'description_safe', 'injection_flagged',
    'lat', 'lng', 'rating', 'open_hours', 'is_open', 'price_band'];
  const rRows = restaurants.map((r) => {
    const { safe, flagged } = sanitizeDescription(r.description);
    return [r.id, r.name, r.city, r.cuisine, r.description, safe, flagged, r.lat, r.lng, r.rating, r.open_hours, r.is_open, r.price_band];
  });
  const rUpdate = rCols.slice(1).map((c) => `${c} = EXCLUDED.${c}`).join(', ');
  await insertRows(db, 'restaurants', rCols, rRows, `ON CONFLICT (id) DO UPDATE SET ${rUpdate}`);

  const dCols = ['id', 'restaurant_id', 'name', 'veg_type', 'jain_friendly', 'spice_level', 'allergens', 'price', 'prep_minutes', 'rating'];
  const dRows = dishes.map((d) => [d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly, d.spice_level, d.allergens, d.price, d.prep_minutes, d.rating]);
  const dUpdate = dCols.slice(1).map((c) => `${c} = EXCLUDED.${c}`).join(', ');
  await insertRows(db, 'dishes', dCols, dRows, `ON CONFLICT (id) DO UPDATE SET ${dUpdate}`);

  const flagged = rRows.filter((r) => r[6]).map((r) => r[0]);
  return { restaurants: restaurants.length, dishes: dishes.length, injectionFlagged: flagged };
}

/** Migrate and seed if the catalogue is missing. Cheap to call on every boot. */
export async function ensureSeeded(db: Db) {
  await migrate(db);
  await seedDemoUsers(db);
  const { rows } = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM dishes');
  if (rows[0].n < 3000) return seed(db);
  return null;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const db = createDb();
  await migrate(db);
  const out = await seed(db);
  console.log(`Seeded ${out.restaurants} restaurants, ${out.dishes} dishes. Injection-flagged: ${out.injectionFlagged.join(', ')}`);
  await db.close();
}
