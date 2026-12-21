/**
 * Cities, distance and delivery ETA.
 * ETA (brief): prep time + distance-based travel time.
 * Travel model: straight-line (haversine) distance x 1.3 road factor, ridden at 25 km/h.
 */
export const CITIES = {
  Bengaluru: { lat: 12.9716, lng: 77.5946, defaultAddress: 'MG Road, Bengaluru' },
  Mumbai: { lat: 19.076, lng: 72.8777, defaultAddress: 'Bandra West, Mumbai' },
  Delhi: { lat: 28.6139, lng: 77.209, defaultAddress: 'Connaught Place, New Delhi' },
  Hyderabad: { lat: 17.385, lng: 78.4867, defaultAddress: 'Banjara Hills, Hyderabad' },
  Chennai: { lat: 13.0827, lng: 80.2707, defaultAddress: 'T. Nagar, Chennai' },
  Pune: { lat: 18.5204, lng: 73.8567, defaultAddress: 'Koregaon Park, Pune' },
} as const;
export type City = keyof typeof CITIES;
export const CITY_NAMES = Object.keys(CITIES) as City[];

export function normalizeCity(input: string | undefined | null): City | null {
  const v = (input ?? '').trim().toLowerCase();
  if (v === 'bangalore') return 'Bengaluru';
  if (v === 'bombay') return 'Mumbai';
  if (v === 'new delhi') return 'Delhi';
  if (v === 'madras') return 'Chennai';
  return CITY_NAMES.find((c) => c.toLowerCase() === v) ?? null;
}

export const ROAD_FACTOR = 1.3;
export const RIDER_KMPH = 25;

export function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export function travelMinutes(distanceKm: number): number {
  return Math.ceil(((distanceKm * ROAD_FACTOR) / RIDER_KMPH) * 60);
}

/** ETA for a set of dishes from one kitchen: the slowest dish sets the prep time. */
export function etaMinutes(prepMinutes: number[], distanceKm: number): { prep: number; travel: number; total: number } {
  const prep = prepMinutes.length ? Math.max(...prepMinutes) : 0;
  const travel = travelMinutes(distanceKm);
  return { prep, travel, total: prep + travel };
}

/** Is `now` inside "HH:MM-HH:MM" (handles windows past midnight such as 18:00-02:00), in IST? */
export function withinOpenHours(openHours: string, now = new Date()): boolean {
  const m = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(openHours);
  if (!m) return true;
  const ist = new Date(now.getTime() + 330 * 60_000);
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const open = +m[1] * 60 + +m[2];
  const close = +m[3] * 60 + +m[4];
  return open <= close ? mins >= open && mins < close : mins >= open || mins < close;
}
