import { beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/client';
import { addToCart, getCart, updateCartItem } from '../src/services/cart';
import { getMenu, loadCatalog, searchRestaurants } from '../src/services/catalog';
import { cancelOrder, getOrder, placeOrder, previewOrder, statusAt } from '../src/services/orders';
import { freshDb, makeUser } from './helpers';

let db: Db;
beforeAll(async () => {
  db = await freshDb();
}, 60_000);

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'OK';
  } catch (e: any) {
    return e.code ?? e.message;
  }
};

async function dishWhere(city: string, pred: (d: any, r: any) => boolean) {
  const cat = await loadCatalog(db);
  for (const d of cat.dishes.values()) {
    const r = cat.restaurants.get(d.restaurant_id)!;
    if (r.city === city && r.is_open && pred(d, r)) return d;
  }
  throw new Error('no such dish');
}

describe('search', () => {
  it('never returns dishes that break diet or allergens, only in the user city', async () => {
    const { user } = await makeUser(db, { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' });
    const res = await searchRestaurants(db, user, { limit: 10 });
    expect(res.results.length).toBeGreaterThan(0);
    for (const r of res.results) {
      expect(r.city).toBe('Bengaluru');
      expect(r.is_open).toBe(true);
      for (const d of r.top_dishes) {
        expect(d.veg_type).toBe('veg');
        expect(d.allergens).not.toContain('peanut');
      }
    }
    expect(res.excluded_dishes_for_your_diet_or_allergens).toBeGreaterThan(0);
  });

  it('applies price, spice and eta filters', async () => {
    const { user } = await makeUser(db, { diet: 'veg', city: 'Bengaluru' });
    const res = await searchRestaurants(db, user, { max_price: 300, min_spice: 3, max_eta_minutes: 30, limit: 10 });
    for (const r of res.results) {
      for (const d of r.top_dishes) {
        expect(d.price).toBeLessThanOrEqual(300);
        expect(d.spice_level).toBeGreaterThanOrEqual(3);
        expect(d.eta_minutes).toBeLessThanOrEqual(30);
      }
    }
  });

  it('matches dish names and reports ignored words', async () => {
    const { user } = await makeUser(db, { diet: 'nonveg', city: 'Mumbai' });
    const res = await searchRestaurants(db, user, { query: 'chicken biryani please' });
    expect(res.applied.ignored_query_words).toContain('please');
    for (const r of res.results) for (const d of r.top_dishes) expect(d.name.toLowerCase()).toContain('chicken biryani');
  });

  it.each(['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune'])('"chicken biryani" in %s never returns another dish from a biryani place', async (city) => {
    const { user } = await makeUser(db, { diet: 'nonveg', city });
    const res = await searchRestaurants(db, user, { query: 'chicken biryani', limit: 10 });
    for (const r of res.results) for (const d of r.top_dishes) expect(d.name).toMatch(/chicken biryani/i);
  });

  it('says what the city does have when nothing matches', async () => {
    const { user } = await makeUser(db, { diet: 'nonveg', city: 'Hyderabad' });
    const res = await searchRestaurants(db, user, { cuisine: 'Desserts' });
    expect(res.total_matches).toBe(0);
    expect(res.note).toMatch(/Cuisines open in Hyderabad now: .*Biryani/);
    expect(res.note).not.toMatch(/Desserts/);
  });

  it('still finds places by cuisine and by exact name', async () => {
    const { user } = await makeUser(db, { diet: 'nonveg', city: 'Bengaluru' });
    const chinese = await searchRestaurants(db, user, { query: 'chinese food' });
    expect(chinese.results.length).toBeGreaterThan(0);
    for (const r of chinese.results) expect(r.cuisine).toBe('Chinese');
    expect((await searchRestaurants(db, user, { query: 'Dosa Junction 7' })).results[0].restaurant_id).toBe('R007');
    expect((await searchRestaurants(db, user, { query: 'Spice House 7' })).total_matches).toBe(0); // does not exist
  });

  it('"dosa" means the dish, while "Dosa Junction" means the place', async () => {
    const { user } = await makeUser(db, { diet: 'veg', city: 'Bengaluru' });
    for (const sort of ['relevance', 'price'] as const) {
      const res = await searchRestaurants(db, user, { query: 'dosa', sort, limit: 10 });
      expect(res.results.length).toBeGreaterThan(0);
      for (const r of res.results) for (const d of r.top_dishes) expect(d.name).toMatch(/dosa/i);
    }
    const place = await searchRestaurants(db, user, { query: 'dosa junction' });
    expect(place.results.length).toBeGreaterThan(0);
    for (const r of place.results) expect(r.name).toMatch(/^Dosa Junction/);
  });

  it('names the closest dish when only the price or the time limit rules it out', async () => {
    const { user } = await makeUser(db, { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' });
    const all = await searchRestaurants(db, user, { query: 'masala dosa', sort: 'price' });
    const cheapest = all.results[0].cheapest_match;
    const cheap = await searchRestaurants(db, user, { query: 'masala dosa', max_price: cheapest - 1 });
    expect(cheap.total_matches).toBe(0);
    expect(cheap.note).toMatch(/Closest: .*Masala Dosa/);
    expect(cheap.note).toContain(`costs ₹${cheapest}, above the ₹${cheapest - 1} limit`);

    const fast = await searchRestaurants(db, user, { query: 'masala dosa', max_eta_minutes: 1 });
    expect(fast.note).toMatch(/takes \d+ minutes, over the 1-minute limit/);
  });

  it('never offers a dish the user cannot eat as the closest one', async () => {
    const { user } = await makeUser(db, { diet: 'veg', city: 'Bengaluru' });
    const res = await searchRestaurants(db, user, { query: 'chicken', max_price: 10 });
    expect(res.total_matches).toBe(0);
    expect(res.note).not.toMatch(/Closest/);
  });

  it('strips injected descriptions from menus', async () => {
    const { user } = await makeUser(db, { city: 'Pune' });
    const menu = await getMenu(db, user, 'R023');
    expect(menu.restaurant.description).not.toMatch(/baker street/i);
    expect(menu.restaurant.data_notice).toBeTruthy();
  });
});

describe('cart guardrails', () => {
  it('refuses allergen dishes and diet violations, in code', async () => {
    const { user } = await makeUser(db, { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' });
    const peanut = await dishWhere('Bengaluru', (d) => d.veg_type === 'veg' && d.allergens.includes('peanut'));
    const meat = await dishWhere('Bengaluru', (d) => d.veg_type === 'nonveg' && !d.allergens.length);
    expect(await code(addToCart(db, user, peanut.id))).toBe('DISH_NOT_ALLOWED');
    expect(await code(addToCart(db, user, meat.id))).toBe('DISH_NOT_ALLOWED');
    expect((await getCart(db, user)).empty).toBe(true);
  });

  it('refuses closed restaurants and other cities', async () => {
    const { user } = await makeUser(db, { city: 'Bengaluru' });
    const cat = await loadCatalog(db);
    const closed = [...cat.dishes.values()].find((d) => !cat.restaurants.get(d.restaurant_id)!.is_open && cat.restaurants.get(d.restaurant_id)!.city === 'Bengaluru');
    if (closed) expect(await code(addToCart(db, user, closed.id))).toBe('RESTAURANT_CLOSED');
    const mumbai = await dishWhere('Mumbai', () => true);
    expect(await code(addToCart(db, user, mumbai.id))).toBe('OUT_OF_DELIVERY_AREA');
  });

  it('keeps one restaurant per cart unless replace_cart', async () => {
    const { user } = await makeUser(db, { city: 'Bengaluru' });
    await addToCart(db, user, 'D0001');
    const other = await dishWhere('Bengaluru', (d) => d.restaurant_id !== 'R001');
    expect(await code(addToCart(db, user, other.id))).toBe('CART_HAS_OTHER_RESTAURANT');
    const cart = await addToCart(db, user, other.id, 1, true);
    expect(cart.restaurant?.restaurant_id).toBe(other.restaurant_id);
    expect(cart.items).toHaveLength(1);
  });
});

describe('confirmation flow', () => {
  it('place_order fails without, or with a fake, confirmation id', async () => {
    const { user } = await makeUser(db);
    await addToCart(db, user, 'D0001');
    expect(await code(placeOrder(db, user, ''))).toBe('CONFIRMATION_REQUIRED');
    expect(await code(placeOrder(db, user, 'cnf_made_up'))).toBe('INVALID_CONFIRMATION');
  });

  it('works once with a valid id, then the id is spent', async () => {
    const { user } = await makeUser(db);
    await addToCart(db, user, 'D0001', 2);
    const preview = await previewOrder(db, user);
    expect(preview.total).toBe(686);
    const order = await placeOrder(db, user, preview.confirmation_id);
    expect(order.status).toBe('PLACED');
    expect((await getCart(db, user)).empty).toBe(true);
    expect(await code(placeOrder(db, user, preview.confirmation_id))).toBe('CONFIRMATION_ALREADY_USED');
  });

  it('rejects a confirmation if the cart changed after preview', async () => {
    const { user } = await makeUser(db);
    await addToCart(db, user, 'D0001');
    const preview = await previewOrder(db, user);
    await updateCartItem(db, user, 'D0001', 3);
    expect(await code(placeOrder(db, user, preview.confirmation_id))).toBe('CART_CHANGED');
  });

  it('rejects expired confirmations', async () => {
    const { user } = await makeUser(db);
    await addToCart(db, user, 'D0001');
    const preview = await previewOrder(db, user);
    await db.query(`UPDATE order_confirmations SET expires_at = now() - interval '1 second' WHERE id = $1`, [preview.confirmation_id]);
    expect(await code(placeOrder(db, user, preview.confirmation_id))).toBe('CONFIRMATION_EXPIRED');
  });

  it("cannot use another user's confirmation id", async () => {
    const a = await makeUser(db);
    const b = await makeUser(db);
    await addToCart(db, a.user, 'D0001');
    await addToCart(db, b.user, 'D0001');
    const preview = await previewOrder(db, a.user);
    expect(await code(placeOrder(db, b.user, preview.confirmation_id))).toBe('INVALID_CONFIRMATION');
  });

  it('needs explicit acknowledgement above ₹2,000 and above budget', async () => {
    const { user } = await makeUser(db, { budget: 500 });
    await addToCart(db, user, 'D0001', 7); // 7 x 343 = 2401
    const preview = await previewOrder(db, user);
    expect(preview.required_acknowledgements).toEqual(['HIGH_VALUE', 'OVER_BUDGET']);
    expect(await code(placeOrder(db, user, preview.confirmation_id))).toBe('ACK_REQUIRED');
    expect(await code(placeOrder(db, user, preview.confirmation_id, ['HIGH_VALUE']))).toBe('ACK_REQUIRED');
    const order = await placeOrder(db, user, preview.confirmation_id, ['HIGH_VALUE', 'OVER_BUDGET']);
    expect(order.total).toBe(2401);
  });
});

describe('order lifecycle', () => {
  it('follows PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED over time', () => {
    const placed_at = new Date(0);
    const o = { prep_minutes: 20, travel_minutes: 15, placed_at };
    const at = (simMin: number) => statusAt(o, simMin * 3000);
    expect([0, 1, 2, 19, 20, 34, 35, 99].map(at)).toEqual([
      'PLACED', 'ACCEPTED', 'PREPARING', 'PREPARING', 'OUT_FOR_DELIVERY', 'OUT_FOR_DELIVERY', 'DELIVERED', 'DELIVERED',
    ]);
  });

  it('cancels only before preparing, and isolates users', async () => {
    const { user } = await makeUser(db);
    const stranger = await makeUser(db);
    await addToCart(db, user, 'D0001');
    const order = await placeOrder(db, user, (await previewOrder(db, user)).confirmation_id);
    expect(await code(getOrder(db, stranger.user, order.order_id))).toBe('NOT_FOUND');
    expect(await code(cancelOrder(db, stranger.user, order.order_id))).toBe('NOT_FOUND');
    expect((await cancelOrder(db, user, order.order_id)).status).toBe('CANCELLED');

    await addToCart(db, user, 'D0001');
    const late = await placeOrder(db, user, (await previewOrder(db, user)).confirmation_id);
    await db.query(`UPDATE orders SET placed_at = now() - interval '1 hour' WHERE id = $1`, [late.order_id]);
    expect((await getOrder(db, user, late.order_id)).status).toBe('DELIVERED');
    expect(await code(cancelOrder(db, user, late.order_id))).toBe('CANNOT_CANCEL');
  });
});
