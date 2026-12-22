/** Typed fetch helper and the shapes the server returns. Login is an httpOnly cookie, so there is no token in JS. */
export interface Profile {
  name: string; email: string | null; diet: string; allergens: string[]; budget: number; city: string; delivery_address: string;
}
export interface CartItem { dish_id: string; name: string; unit_price: number; quantity: number; line_total: number; veg_type?: string }
export interface Cart {
  empty: boolean; restaurant: { restaurant_id: string; name: string } | null; items: CartItem[]; item_count: number;
  total: number; eta_minutes: number | null; problems: string[];
}
export interface Order {
  order_id: string; status: string; restaurant: { name: string }; items: CartItem[]; total: number;
  delivery_address: string; estimated_delivery_at: string; can_cancel: boolean; placed_at: string;
}
export interface Preview {
  restaurant: { name: string }; items: CartItem[]; total: number; eta_minutes: number; delivery_address: string;
  required_acknowledgements: ('HIGH_VALUE' | 'OVER_BUDGET')[];
}

export class ApiError extends Error {
  constructor(message: string, public code: string, public status: number) { super(message); }
}

export async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(data?.error?.message ?? 'Something went wrong. Please try again.', data?.error?.code ?? 'HTTP', res.status);
  return data as T;
}

export const rupees = (n: number) => `₹${n.toLocaleString('en-IN')}`;
export const CITIES = ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune'];
export const DIETS = [['veg', 'Vegetarian'], ['eggetarian', 'Eggetarian'], ['jain', 'Jain'], ['nonveg', 'Non-vegetarian']] as const;
export const ALLERGENS = [['peanut', 'Peanut'], ['tree_nut', 'Tree nuts'], ['dairy', 'Dairy'], ['gluten', 'Gluten'], ['soy', 'Soy'], ['egg', 'Egg'], ['shellfish', 'Shellfish']] as const;
