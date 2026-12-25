import { fileURLToPath } from 'node:url';
import { createDb, type Db } from '../db.js';
import { loadDataset } from './dataset.js';

export const DATA_DIR = fileURLToPath(new URL('../../data', import.meta.url));

/** Idempotent catalog upsert in one transaction. Never touches users, carts or orders. */
export async function seed(db: Db, dir = DATA_DIR) {
  const { restaurants, dishes } = loadDataset(dir);
  await db.$transaction(
    async (tx) => {
      for (const { open_hours, is_open, price_band, ...r } of restaurants) {
        const data = { ...r, openHours: open_hours, isOpen: is_open, priceBand: price_band };
        await tx.restaurant.upsert({ where: { id: r.id }, create: data, update: data });
      }
      for (const { restaurant_id, veg_type, jain_friendly, spice_level, prep_minutes, ...d } of dishes) {
        const data = {
          ...d, restaurantId: restaurant_id, vegType: veg_type, jainFriendly: jain_friendly,
          spiceLevel: spice_level, prepMinutes: prep_minutes,
        };
        await tx.dish.upsert({ where: { id: d.id }, create: data, update: data });
      }
    },
    { timeout: 120_000, maxWait: 10_000 },
  );
  return { restaurants: await db.restaurant.count(), dishes: await db.dish.count() };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  const db = createDb(url);
  try {
    console.log('Seeded:', await seed(db));
  } finally {
    await db.$disconnect();
  }
}
