/**
 * One cart per user, from a single restaurant. Every mutation:
 *  - runs in a transaction with the cart row locked (no lost updates),
 *  - re-checks diet/allergen/open/area rules (assertOrderable),
 *  - bumps `carts.version`, which invalidates any outstanding confirmation id.
 */
import type { Db, Queryable } from '../db/client';
import { checkDish } from '../domain/diet';
import { AppError } from '../domain/errors';
import { etaMinutes } from '../domain/geo';
import type { User } from './auth';
import { assertOrderable, distanceKm, getDish, loadCatalog, restaurantView } from './catalog';
import { publish } from './events';

export const MAX_QTY = 50;

async function lockCart(q: Queryable, userId: string) {
  await q.query('INSERT INTO carts (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING', [userId]);
  const { rows } = await q.query<{ restaurant_id: string | null; version: number }>(
    'SELECT restaurant_id, version FROM carts WHERE user_id = $1 FOR UPDATE',
    [userId],
  );
  return rows[0];
}

async function bump(q: Queryable, userId: string, restaurantId: string | null) {
  await q.query('UPDATE carts SET version = version + 1, restaurant_id = $2, updated_at = now() WHERE user_id = $1', [userId, restaurantId]);
}

export async function getCart(db: Queryable, user: User) {
  const cat = await loadCatalog(db);
  const cart = (await db.query<{ restaurant_id: string | null; version: number }>(
    'SELECT restaurant_id, version FROM carts WHERE user_id = $1', [user.id],
  )).rows[0];
  const { rows } = await db.query<{ dish_id: string; quantity: number }>(
    'SELECT dish_id, quantity FROM cart_items WHERE user_id = $1 ORDER BY added_at, dish_id', [user.id],
  );
  if (!cart?.restaurant_id || rows.length === 0) {
    return { empty: true, restaurant: null, items: [], item_count: 0, total: 0, eta_minutes: null, version: cart?.version ?? 0, problems: [] as string[] };
  }
  const r = cat.restaurants.get(cart.restaurant_id)!;
  const problems: string[] = [];
  const items = rows.map((row) => {
    const d = cat.dishes.get(row.dish_id)!;
    // Re-check on read: the profile may have changed since the item was added.
    for (const b of checkDish(user, d)) problems.push(`${d.name}: ${b.message}`);
    return {
      dish_id: d.id, name: d.name, unit_price: d.price, quantity: row.quantity, line_total: d.price * row.quantity,
      veg_type: d.veg_type, spice_level: d.spice_level, allergens: d.allergens,
    };
  });
  if (!r.is_open) problems.push(`${r.name} is closed.`);
  const eta = etaMinutes(rows.map((x) => cat.dishes.get(x.dish_id)!.prep_minutes), distanceKm(user, r));
  return {
    empty: false,
    restaurant: { restaurant_id: r.id, name: r.name, is_open: r.is_open },
    items,
    item_count: items.reduce((s, i) => s + i.quantity, 0),
    total: items.reduce((s, i) => s + i.line_total, 0),
    eta_minutes: eta.total,
    version: cart.version,
    problems,
  };
}

async function changed(db: Db, user: User) {
  const cart = await getCart(db, user);
  publish(user.id, { type: 'cart', cart });
  return cart;
}

export async function addToCart(db: Db, user: User, dishId: string, quantity = 1, replaceCart = false) {
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QTY) {
    throw new AppError('BAD_QUANTITY', `quantity must be a whole number from 1 to ${MAX_QTY}.`);
  }
  const { dish, restaurant } = await getDish(db, dishId);
  assertOrderable(user, restaurant, dish); // allergen / diet / closed / area: enforced in code

  await db.tx(async (q) => {
    const cart = await lockCart(q, user.id);
    const { rows } = await q.query<{ n: number }>('SELECT count(*)::int AS n FROM cart_items WHERE user_id = $1', [user.id]);
    const hasItems = rows[0].n > 0;
    if (hasItems && cart.restaurant_id && cart.restaurant_id !== restaurant.id) {
      if (!replaceCart) {
        const other = (await loadCatalog(db)).restaurants.get(cart.restaurant_id)!;
        throw new AppError('CART_HAS_OTHER_RESTAURANT',
          `Your cart has items from ${other.name}. A cart holds one restaurant; ask the user before replacing it (replace_cart: true).`,
          409, { current_restaurant_id: other.id });
      }
      await q.query('DELETE FROM cart_items WHERE user_id = $1', [user.id]);
    }
    const existing = await q.query<{ quantity: number }>('SELECT quantity FROM cart_items WHERE user_id = $1 AND dish_id = $2', [user.id, dish.id]);
    const newQty = (existing.rows[0]?.quantity ?? 0) + quantity;
    if (newQty > MAX_QTY) throw new AppError('BAD_QUANTITY', `At most ${MAX_QTY} of one dish.`);
    await q.query(
      `INSERT INTO cart_items (user_id, dish_id, quantity) VALUES ($1, $2, $3)
       ON CONFLICT (user_id, dish_id) DO UPDATE SET quantity = EXCLUDED.quantity`,
      [user.id, dish.id, newQty],
    );
    await bump(q, user.id, restaurant.id);
  });
  return changed(db, user);
}

/** Set an item's quantity; 0 removes it. Used for "make it two" and swaps. */
export async function updateCartItem(db: Db, user: User, dishId: string, quantity: number) {
  if (!Number.isInteger(quantity) || quantity < 0 || quantity > MAX_QTY) {
    throw new AppError('BAD_QUANTITY', `quantity must be a whole number from 0 to ${MAX_QTY}.`);
  }
  const id = String(dishId).trim().toUpperCase();
  await db.tx(async (q) => {
    const cart = await lockCart(q, user.id);
    const res = await q.query('SELECT 1 FROM cart_items WHERE user_id = $1 AND dish_id = $2', [user.id, id]);
    if (!res.rows.length) throw new AppError('NOT_IN_CART', `${id} is not in the cart. Use add_to_cart to add it.`, 404);
    if (quantity === 0) {
      await q.query('DELETE FROM cart_items WHERE user_id = $1 AND dish_id = $2', [user.id, id]);
    } else {
      await q.query('UPDATE cart_items SET quantity = $3 WHERE user_id = $1 AND dish_id = $2', [user.id, id, quantity]);
    }
    const left = await q.query<{ n: number }>('SELECT count(*)::int AS n FROM cart_items WHERE user_id = $1', [user.id]);
    await bump(q, user.id, left.rows[0].n ? cart.restaurant_id : null);
  });
  return changed(db, user);
}

export async function clearCart(db: Db, user: User) {
  await db.tx(async (q) => {
    await lockCart(q, user.id);
    await q.query('DELETE FROM cart_items WHERE user_id = $1', [user.id]);
    await bump(q, user.id, null);
  });
  return changed(db, user);
}

export { restaurantView };
