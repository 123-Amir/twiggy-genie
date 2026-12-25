import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { ALLERGENS } from '../guardrails/policy.js';
import { withinHours } from '../domain/hours.js';

const Restaurant = z.strictObject({
  id: z.string().regex(/^R\d{3}$/), name: z.string().min(1), city: z.string().min(1), cuisine: z.string().min(1),
  description: z.string(), lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180),
  rating: z.number().min(0).max(5),
  open_hours: z.string().refine((h) => { try { withinHours(h, new Date(0)); return true; } catch { return false; } }),
  is_open: z.boolean(), price_band: z.number().int().min(1).max(4),
});
const Dish = z.strictObject({
  id: z.string().regex(/^D\d{4}$/), restaurant_id: z.string(), name: z.string().min(1),
  veg_type: z.enum(['veg', 'egg', 'nonveg']), jain_friendly: z.boolean(),
  spice_level: z.number().int().min(0).max(5), allergens: z.array(z.enum(ALLERGENS)),
  price: z.number().int().positive(), prep_minutes: z.number().int().positive(), rating: z.number().min(0).max(5),
});

export function parseCsv(input: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [], cell = '', quoted = false;
  for (let i = 0; i < input.length; i++) {
    const c = input[i]!;
    if (quoted) {
      if (c === '"' && input[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (c !== '\r') cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const [header, ...body] = rows;
  return body.map((r) => Object.fromEntries(header!.map((h, i) => [h, r[i] ?? ''])));
}

function crossCheckCsv(name: string, json: Record<string, unknown>[], dir: string) {
  const csv = parseCsv(readFileSync(path.join(dir, `${name}.csv`), 'utf8'));
  if (csv.length !== json.length) throw new Error(`${name}: CSV and JSON row counts differ`);
  json.forEach((row, i) => {
    for (const [field, value] of Object.entries(row)) {
      const cell = csv[i]![field];
      const same =
        typeof value === 'number' ? Number(cell) === value
        : typeof value === 'boolean' ? cell?.toLowerCase() === String(value)
        : Array.isArray(value) ? cell === value.join(';')
        : cell === value;
      if (!same) throw new Error(`${name} row ${i + 1}: CSV and JSON disagree on "${field}"`);
    }
  });
}

/** Loads and fully validates the dataset. Throws before anything is written. */
export function loadDataset(dir: string) {
  const read = (file: string) => JSON.parse(readFileSync(path.join(dir, file), 'utf8')) as unknown;
  const restaurants = z.array(Restaurant).parse(read('restaurants.json'));
  const dishes = z.array(Dish).parse(read('dishes.json'));
  if (restaurants.length !== 120 || dishes.length !== 3000) {
    throw new Error(`Expected 120 restaurants and 3000 dishes, got ${restaurants.length} and ${dishes.length}`);
  }
  const restaurantIds = new Set(restaurants.map((r) => r.id));
  if (restaurantIds.size !== restaurants.length) throw new Error('Duplicate restaurant id');
  if (new Set(dishes.map((d) => d.id)).size !== dishes.length) throw new Error('Duplicate dish id');
  const orphan = dishes.find((d) => !restaurantIds.has(d.restaurant_id));
  if (orphan) throw new Error(`Dish ${orphan.id} references unknown restaurant ${orphan.restaurant_id}`);
  crossCheckCsv('restaurants', restaurants, dir);
  crossCheckCsv('dishes', dishes, dir);
  return { restaurants, dishes };
}
