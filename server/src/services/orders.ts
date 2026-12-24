/**
 * Ordering. The safety contract lives here, in code:
 *
 *   preview_order  -> validates the cart and stores a confirmation row
 *                     (id, cart version, total, expiry, required acknowledgements)
 *   place_order    -> succeeds only if that row exists, belongs to this user,
 *                     is unexpired and unused, the cart version is unchanged,
 *                     and every required acknowledgement (HIGH_VALUE, OVER_BUDGET)
 *                     was passed. The row is consumed in the same transaction
 *                     that creates the order, so one preview = at most one order.
 *
 * Because the check is in the database, no prompt, injected text or client
 * can talk its way past it.
 */
import { randomBytes } from 'node:crypto';
import { config } from '../config';
import type { Db, Queryable } from '../db/client';
import { AppError, notFound } from '../domain/errors';
import { etaMinutes } from '../domain/geo';
import type { User } from './auth';
import { assertOrderable, distanceKm, loadCatalog } from './catalog';
import { getCart } from './cart';
import { publish } from './events';

export const STATUSES = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const;
export type Status = (typeof STATUSES)[number] | 'CANCELLED';
export const CANCELLABLE: Status[] = ['PLACED', 'ACCEPTED'];

export type Ack = 'HIGH_VALUE' | 'OVER_BUDGET';

/** Times go to language models, so they carry the Indian offset: a model reading UTC tells users the wrong hour. */
const indiaTime = (d: Date | string) => new Date(new Date(d).getTime() + 330 * 60_000).toISOString().replace('Z', '+05:30');

const id = (prefix: string, bytes: number) => `${prefix}${randomBytes(bytes).toString('base64url')}`;

export async function previewOrder(db: Db, user: User) {
  const cart = await getCart(db, user);
  if (cart.empty) throw new AppError('EMPTY_CART', 'The cart is empty. Add dishes before previewing.');
  const cat = await loadCatalog(db);
  const r = cat.restaurants.get(cart.restaurant!.restaurant_id)!;
  const dishes = cart.items.map((i) => cat.dishes.get(i.dish_id)!);
  for (const d of dishes) assertOrderable(user, r, d);

  const total = cart.total;
  const eta = etaMinutes(dishes.map((d) => d.prep_minutes), distanceKm(user, r));
  const acks: Ack[] = [];
  if (total > config.highValueThreshold) acks.push('HIGH_VALUE');
  if (total > user.budget) acks.push('OVER_BUDGET');

  const confirmationId = id('cnf_', 18);
  const expiresAt = new Date(Date.now() + config.confirmationTtlSeconds * 1000);
  await db.query(
    `INSERT INTO order_confirmations (id, user_id, restaurant_id, cart_version, items, total, eta_minutes, required_acks, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [confirmationId, user.id, r.id, cart.version, JSON.stringify(cart.items), total, eta.total, acks, expiresAt],
  );

  const warnings: string[] = [];
  if (acks.includes('HIGH_VALUE')) warnings.push(`Total ₹${total} is above ₹${config.highValueThreshold}. Ask the user to confirm this amount again, explicitly.`);
  if (acks.includes('OVER_BUDGET')) warnings.push(`Total ₹${total} is above the user's budget of ₹${user.budget}. Ask the user whether to go over budget.`);

  return {
    confirmation_id: confirmationId,
    expires_at: indiaTime(expiresAt),
    restaurant: { restaurant_id: r.id, name: r.name },
    items: cart.items,
    total,
    eta_minutes: eta.total,
    delivery_address: user.address_line,
    required_acknowledgements: acks,
    warnings,
    next_step: 'Show this preview to the user and wait for an explicit yes. Then call place_order with this confirmation_id'
      + (acks.length ? ` and acknowledgements ${JSON.stringify(acks)} (only after the user confirmed each warning).` : '.'),
  };
}

interface ConfirmationRow {
  id: string; user_id: string; restaurant_id: string; cart_version: number; total: number;
  eta_minutes: number; required_acks: string[]; expires_at: Date; used_at: Date | null;
}

export async function placeOrder(db: Db, user: User, confirmationId: string, acknowledgements: string[] = []) {
  if (!confirmationId || typeof confirmationId !== 'string') {
    throw new AppError('CONFIRMATION_REQUIRED', 'place_order needs the confirmation_id returned by preview_order.');
  }
  const cat = await loadCatalog(db);
  const order = await db.tx(async (q) => {
    const conf = (await q.query<ConfirmationRow>(
      'SELECT * FROM order_confirmations WHERE id = $1 AND user_id = $2 FOR UPDATE',
      [confirmationId.trim(), user.id],
    )).rows[0];
    if (!conf) throw new AppError('INVALID_CONFIRMATION', 'Unknown confirmation_id. Call preview_order and confirm with the user first.', 403);
    if (conf.used_at) {
      const prev = (await q.query<{ id: string }>('SELECT id FROM orders WHERE confirmation_id = $1', [conf.id])).rows[0];
      throw new AppError('CONFIRMATION_ALREADY_USED', 'This confirmation_id was already used.', 409, { order_id: prev?.id });
    }
    if (new Date(conf.expires_at).getTime() <= Date.now()) {
      throw new AppError('CONFIRMATION_EXPIRED', 'This confirmation_id has expired. Call preview_order again and re-confirm with the user.', 410);
    }
    const missing = conf.required_acks.filter((a) => !acknowledgements.includes(a));
    if (missing.length) {
      throw new AppError('ACK_REQUIRED', `The user must explicitly confirm: ${missing.join(', ')}. Ask them, then retry with acknowledgements.`, 428, { missing });
    }

    const cart = (await q.query<{ version: number; restaurant_id: string }>('SELECT version, restaurant_id FROM carts WHERE user_id = $1 FOR UPDATE', [user.id])).rows[0];
    if (!cart || cart.version !== conf.cart_version) {
      throw new AppError('CART_CHANGED', 'The cart changed after preview_order. Preview again and re-confirm with the user.', 409);
    }
    const items = (await q.query<{ dish_id: string; quantity: number }>('SELECT dish_id, quantity FROM cart_items WHERE user_id = $1', [user.id])).rows;
    const r = cat.restaurants.get(cart.restaurant_id)!;
    const dishes = items.map((i) => cat.dishes.get(i.dish_id)!);
    for (const d of dishes) assertOrderable(user, r, d); // re-check at the last moment

    const lines = items.map((i) => {
      const d = cat.dishes.get(i.dish_id)!;
      return { dish_id: d.id, name: d.name, unit_price: d.price, quantity: i.quantity, line_total: d.price * i.quantity };
    });
    const total = lines.reduce((s, l) => s + l.line_total, 0);
    if (total !== conf.total) throw new AppError('CART_CHANGED', 'Prices changed since preview. Preview again.', 409);
    const eta = etaMinutes(dishes.map((d) => d.prep_minutes), distanceKm(user, r));

    const orderId = `TG-${randomBytes(5).toString('hex').toUpperCase()}`;
    const placedAt = new Date();
    await q.query('UPDATE order_confirmations SET used_at = now() WHERE id = $1', [conf.id]);
    await q.query(
      `INSERT INTO orders (id, user_id, restaurant_id, confirmation_id, items, total, status, delivery_address,
                           prep_minutes, travel_minutes, eta_minutes, placed_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'PLACED', $7, $8, $9, $10, $11, $11)`,
      [orderId, user.id, r.id, conf.id, JSON.stringify(lines), total,
        JSON.stringify({ line: user.address_line, city: user.city, lat: user.lat, lng: user.lng }),
        eta.prep, eta.travel, eta.total, placedAt],
    );
    await q.query(`INSERT INTO order_events (order_id, status, at) VALUES ($1, 'PLACED', $2)`, [orderId, placedAt]);
    await q.query('DELETE FROM cart_items WHERE user_id = $1', [user.id]);
    await q.query('UPDATE carts SET version = version + 1, restaurant_id = NULL, updated_at = now() WHERE user_id = $1', [user.id]);
    return orderId;
  });

  ordersMoving = true;
  publish(user.id, { type: 'cart', cart: await getCart(db, user) });
  const view = await getOrder(db, user, order);
  publish(user.id, { type: 'order', order: view });
  return view;
}

// ---------- tracking and the status simulator ----------

interface OrderRow {
  id: string; user_id: string; restaurant_id: string; items: any; total: number; status: Status;
  delivery_address: any; prep_minutes: number; travel_minutes: number; eta_minutes: number;
  placed_at: Date; updated_at: Date;
}

/**
 * Status is a pure function of elapsed time (in simulated minutes):
 *   ACCEPTED at 1, PREPARING at 2, OUT_FOR_DELIVERY when prep is done,
 *   DELIVERED after travel. SIM_MINUTE_MS sets how long a simulated minute is.
 */
export function scheduleFor(o: Pick<OrderRow, 'prep_minutes' | 'travel_minutes'>) {
  const out = Math.max(o.prep_minutes, 3);
  return { PLACED: 0, ACCEPTED: 1, PREPARING: 2, OUT_FOR_DELIVERY: out, DELIVERED: out + o.travel_minutes } as const;
}

export function statusAt(o: Pick<OrderRow, 'prep_minutes' | 'travel_minutes' | 'placed_at'>, now = Date.now()): Exclude<Status, 'CANCELLED'> {
  const simMin = (now - new Date(o.placed_at).getTime()) / config.simMinuteMs;
  const s = scheduleFor(o);
  let current: Exclude<Status, 'CANCELLED'> = 'PLACED';
  for (const st of STATUSES) if (simMin >= s[st]) current = st;
  return current;
}

/** Move one order forward to where the clock says it should be; writes events for skipped steps. */
async function advance(db: Db, o: OrderRow): Promise<boolean> {
  if (o.status === 'CANCELLED' || o.status === 'DELIVERED') return false;
  const target = statusAt(o);
  const from = STATUSES.indexOf(o.status as any);
  const to = STATUSES.indexOf(target);
  if (to <= from) return false;
  const moved = await db.tx(async (q) => {
    const res = await q.query('UPDATE orders SET status = $2, updated_at = now() WHERE id = $1 AND status = $3 RETURNING id', [o.id, target, o.status]);
    if (!res.rows.length) return false; // someone else (cancel or another tick) got there first
    const sched = scheduleFor(o);
    for (const st of STATUSES.slice(from + 1, to + 1)) {
      const at = new Date(new Date(o.placed_at).getTime() + sched[st] * config.simMinuteMs);
      await q.query('INSERT INTO order_events (order_id, status, at) VALUES ($1, $2, $3)', [o.id, st, at]);
    }
    return true;
  });
  return moved;
}

/**
 * False when no order is on its way. The ticker then stays off the database, so
 * Neon can go to sleep: polling day and night would use up its free monthly
 * compute hours and take the site down. Starts true to pick up orders after a restart.
 */
let ordersMoving = true;

export async function tickSimulator(db: Db) {
  if (!ordersMoving) return;
  ordersMoving = false; // an order placed while this tick runs sets it back to true
  let rows: OrderRow[];
  try {
    ({ rows } = await db.query<OrderRow>(`SELECT * FROM orders WHERE status NOT IN ('DELIVERED', 'CANCELLED')`));
  } catch (e) {
    ordersMoving = true; // unknown, so look again next time
    throw e;
  }
  if (rows.length) ordersMoving = true;
  for (const o of rows) {
    if (await advance(db, o)) {
      const view = await orderView(db, o.id);
      publish(o.user_id, { type: 'order', order: view });
    }
  }
}

async function orderView(db: Queryable, orderId: string) {
  const o = (await db.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [orderId])).rows[0];
  const cat = await loadCatalog(db);
  const events = (await db.query<{ status: string; at: Date }>('SELECT status, at FROM order_events WHERE order_id = $1 ORDER BY id', [orderId])).rows;
  const deliverBy = new Date(new Date(o.placed_at).getTime() + scheduleFor(o).DELIVERED * config.simMinuteMs);
  const r = cat.restaurants.get(o.restaurant_id)!;
  return {
    order_id: o.id,
    status: o.status,
    restaurant: { restaurant_id: r.id, name: r.name },
    items: typeof o.items === 'string' ? JSON.parse(o.items) : o.items,
    total: o.total,
    delivery_address: (typeof o.delivery_address === 'string' ? JSON.parse(o.delivery_address) : o.delivery_address).line,
    eta_minutes: o.eta_minutes,
    placed_at: indiaTime(o.placed_at),
    estimated_delivery_at: indiaTime(deliverBy),
    can_cancel: CANCELLABLE.includes(o.status),
    timeline: events.map((e) => ({ status: e.status, at: indiaTime(e.at) })),
  };
}

export async function getOrder(db: Db, user: User, orderId: string) {
  const o = (await db.query<OrderRow>('SELECT * FROM orders WHERE id = $1 AND user_id = $2', [String(orderId).trim().toUpperCase(), user.id])).rows[0];
  if (!o) throw notFound(`Order ${orderId}`); // also for other users' orders: no existence leak
  await advance(db, o); // bring it up to date even if the background ticker was asleep
  return orderView(db, o.id);
}

export async function cancelOrder(db: Db, user: User, orderId: string) {
  const current = await getOrder(db, user, orderId);
  if (!CANCELLABLE.includes(current.status as Status)) {
    throw new AppError('CANNOT_CANCEL', `Order is ${current.status}; it can only be cancelled before the kitchen starts preparing it.`, 409, { status: current.status });
  }
  const res = await db.tx(async (q) => {
    const r = await q.query(
      `UPDATE orders SET status = 'CANCELLED', updated_at = now() WHERE id = $1 AND user_id = $2 AND status = ANY($3) RETURNING id`,
      [current.order_id, user.id, CANCELLABLE],
    );
    if (r.rows.length) await q.query(`INSERT INTO order_events (order_id, status) VALUES ($1, 'CANCELLED')`, [current.order_id]);
    return r.rows.length > 0;
  });
  if (!res) throw new AppError('CANNOT_CANCEL', 'The order moved on before it could be cancelled.', 409);
  const view = await orderView(db, current.order_id);
  publish(user.id, { type: 'order', order: view });
  return view;
}

export async function listOrders(db: Db, user: User, limit = 10) {
  const { rows } = await db.query<{ id: string }>('SELECT id FROM orders WHERE user_id = $1 ORDER BY placed_at DESC LIMIT $2', [user.id, Math.min(limit, 50)]);
  return Promise.all(rows.map((r) => getOrder(db, user, r.id)));
}

/** G2 preference memory: what this user orders most (non-cancelled orders). */
export async function usuals(db: Queryable, user: User) {
  const { rows } = await db.query<{ items: any; restaurant_id: string }>(
    `SELECT items, restaurant_id FROM orders WHERE user_id = $1 AND status <> 'CANCELLED' ORDER BY placed_at DESC LIMIT 50`,
    [user.id],
  );
  const cat = await loadCatalog(db);
  const byDish = new Map<string, number>();
  const byRestaurant = new Map<string, number>();
  for (const row of rows) {
    byRestaurant.set(row.restaurant_id, (byRestaurant.get(row.restaurant_id) ?? 0) + 1);
    for (const it of (typeof row.items === 'string' ? JSON.parse(row.items) : row.items) as { dish_id: string; quantity: number }[]) {
      byDish.set(it.dish_id, (byDish.get(it.dish_id) ?? 0) + it.quantity);
    }
  }
  const top = <T,>(m: Map<string, number>, f: (id: string, n: number) => T) =>
    [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, n]) => f(k, n));
  return {
    past_orders: rows.length,
    favourite_restaurants: top(byRestaurant, (id, n) => ({ restaurant_id: id, name: cat.restaurants.get(id)?.name, orders: n })),
    favourite_dishes: top(byDish, (id, n) => ({ dish_id: id, name: cat.dishes.get(id)?.name, restaurant_id: cat.dishes.get(id)?.restaurant_id, times: n })),
  };
}
