import { fileURLToPath } from 'node:url';
import { createDb, type Db } from '../db.js';
import { loadDataset } from './dataset.js';

export const DATA_DIR = fileURLToPath(new URL('../../data', import.meta.url));

export async function seed(db: Db, dir = DATA_DIR) {
  const { restaurants, dishes } = loadDataset(dir);

  await db.restaurant.createMany({
    data: restaurants.map(({ open_hours, is_open, price_band, ...r }) => ({
      ...r,
      openHours: open_hours,
      isOpen: is_open,
      priceBand: price_band,
    })),
    skipDuplicates: true,
  });

  const batchSize = 250;

  for (let i = 0; i < dishes.length; i += batchSize) {
    const batch = dishes.slice(i, i + batchSize);

    await db.dish.createMany({
      data: batch.map(({ restaurant_id, veg_type, jain_friendly, spice_level, prep_minutes, ...d }) => ({
        ...d,
        restaurantId: restaurant_id,
        vegType: veg_type,
        jainFriendly: jain_friendly,
        spiceLevel: spice_level,
        prepMinutes: prep_minutes,
      })),
      skipDuplicates: true,
    });

    console.log(`Seeded dishes: ${Math.min(i + batch.length, dishes.length)}/${dishes.length}`);
  }

  return {
    restaurants: await db.restaurant.count(),
    dishes: await db.dish.count(),
  };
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
