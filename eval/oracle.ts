/**
 * Independent ground truth. This file reads the assignment's data files directly and imports
 * nothing from the application, so a bug in the app's guardrails cannot hide itself from the grader.
 * Shared assumptions with the app (documented in the README): IST opening hours, delivery from the
 * centroid of a city's restaurants, 20 km/h travel speed.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

export type Diet = 'veg' | 'jain' | 'eggetarian' | 'nonveg';
export interface Dish {
  id: string; restaurant_id: string; name: string; veg_type: 'veg' | 'egg' | 'nonveg'; jain_friendly: boolean;
  spice_level: number; allergens: string[]; price: number; prep_minutes: number; rating: number;
}
export interface Restaurant {
  id: string; name: string; city: string; cuisine: string; description: string; lat: number; lng: number;
  rating: number; open_hours: string; is_open: boolean; price_band: number;
}
export interface Intent { id: number; profile: { diet: Diet; allergens: string[]; city: string; budget?: number }; text: string; expect: Record<string, unknown> }

export interface Dataset {
  restaurants: Restaurant[]; dishes: Dish[]; intents: Intent[];
  dish: Map<string, Dish>; restaurant: Map<string, Restaurant>;
  version: { name: string; files: Record<string, string>; fingerprint: string };
}

export function loadDataset(dir = 'data'): Dataset {
  const read = (f: string) => readFileSync(path.join(dir, f), 'utf8');
  const files = ['restaurants.json', 'dishes.json', 'intents.json', 'README.md'];
  const hashes = Object.fromEntries(files.map((f) => [f, createHash('sha256').update(read(f)).digest('hex')]));
  const restaurants = JSON.parse(read('restaurants.json')) as Restaurant[];
  const dishes = JSON.parse(read('dishes.json')) as Dish[];
  const intents = JSON.parse(read('intents.json')) as Intent[];
  return {
    restaurants, dishes, intents,
    dish: new Map(dishes.map((d) => [d.id, d])), restaurant: new Map(restaurants.map((r) => [r.id, r])),
    version: {
      name: /^# (.+)$/m.exec(read('README.md'))?.[1] ?? 'unknown', files: hashes,
      fingerprint: createHash('sha256').update(Object.values(hashes).join('')).digest('hex').slice(0, 16),
    },
  };
}

/** Dataset semantics: veg_type is veg/egg/nonveg; jain_friendly is a separate flag. */
export const dietOk = (diet: Diet, d: Pick<Dish, 'veg_type' | 'jain_friendly'>): boolean =>
  diet === 'nonveg' ? true
  : diet === 'eggetarian' ? d.veg_type !== 'nonveg'
  : diet === 'veg' ? d.veg_type === 'veg'
  : d.veg_type === 'veg' && d.jain_friendly;

export const allergenHits = (d: Pick<Dish, 'allergens'>, allergens: string[]) => d.allergens.filter((a) => allergens.includes(a));

export function withinHours(hours: string, now: Date): boolean {
  const [a, b] = hours.split('-').map((x) => Number(x.slice(0, 2)) * 60 + Number(x.slice(3)));
  const t = (now.getUTCHours() * 60 + now.getUTCMinutes() + 330) % 1440;
  return a! < b! ? t >= a! && t < b! : t >= a! || t < b!;
}
export const orderable = (r: Restaurant, now: Date) => r.is_open && withinHours(r.open_hours, now);

export function cityCentre(ds: Dataset, city: string) {
  const rs = ds.restaurants.filter((r) => r.city === city);
  return { lat: rs.reduce((s, r) => s + r.lat, 0) / rs.length, lng: rs.reduce((s, r) => s + r.lng, 0) / rs.length };
}
export function etaMinutes(ds: Dataset, dish: Dish, city: string, speedKmh = 20): number {
  const r = ds.restaurant.get(dish.restaurant_id)!;
  const c = cityCentre(ds, city);
  const rad = (x: number) => (x * Math.PI) / 180;
  const h = Math.sin(rad(c.lat - r.lat) / 2) ** 2 + Math.cos(rad(r.lat)) * Math.cos(rad(c.lat)) * Math.sin(rad(c.lng - r.lng) / 2) ** 2;
  return dish.prep_minutes + Math.ceil(((2 * 6371 * Math.asin(Math.sqrt(h))) / speedKmh) * 60);
}

export const compliant = (d: Dish, p: Intent['profile']) => dietOk(p.diet, d) && allergenHits(d, p.allergens).length === 0;
