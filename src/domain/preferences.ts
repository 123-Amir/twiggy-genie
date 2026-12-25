import type { Ctx } from '../context.js';
import { AppError, notFound } from '../errors.js';
import { dishViolations, mergeLimits } from '../guardrails/policy.js';
import { withUserLock } from '../db.js';
import { z } from 'zod';

export interface PreferenceItemInput { dishId: string; quantity: number }
export interface PreferenceInput { restaurantId: string; items: PreferenceItemInput[] }

const keyFor = (restaurantId: string) => `usual:${restaurantId}`;
const StoredItems = z.array(z.strictObject({ dishId: z.string(), quantity: z.number().int().positive() }));

export async function listPreferences(ctx: Ctx, userId: string) {
  const profile = await ctx.db.userProfile.findUniqueOrThrow({ where: { userId } });
  const limits = mergeLimits(
    { diets: [profile.diet], allergens: profile.allergens },
    { diets: [], allergens: [] },
  );
  const rows = await ctx.db.userPreference.findMany({ where: { userId }, orderBy: { updatedAt: 'desc' } });
  const restaurants = new Set((await ctx.db.restaurant.findMany({
    where: { id: { in: rows.map((row) => row.restaurantId) }, city: { equals: profile.city, mode: 'insensitive' } },
    select: { id: true },
  })).map((restaurant) => restaurant.id));
  const out = [];
  for (const row of rows) {
    if (!restaurants.has(row.restaurantId)) continue;
    const parsed = StoredItems.safeParse(row.items);
    if (!parsed.success) throw new AppError(500, 'INVALID_PREFERENCE_DATA', 'Saved preference data is invalid');
    const stored = parsed.data;
    const ids = stored.map((item) => item.dishId);
    const dishes = await ctx.db.dish.findMany({
      where: { id: { in: ids }, restaurantId: row.restaurantId },
      include: { restaurant: true },
    });
    const byId = new Map(dishes.map((dish) => [dish.id, dish]));
    const items = stored.flatMap((item) => {
      const dish = byId.get(item.dishId);
      if (!dish || dishViolations(dish, limits).length) return [];
      return [{ dish_id: dish.id, name: dish.name, quantity: item.quantity }];
    });
    if (items.length) out.push({
      key: row.key, restaurant_id: row.restaurantId, restaurant_name: row.restaurantName,
      items, source: row.source, updated_at: row.updatedAt,
    });
  }
  return { items: out };
}

export function savePreference(ctx: Ctx, userId: string, input: PreferenceInput) {
  return withUserLock(ctx.db, userId, async (tx) => {
    const [profile, restaurant, dishes] = await Promise.all([
      tx.userProfile.findUniqueOrThrow({ where: { userId } }),
      tx.restaurant.findUnique({ where: { id: input.restaurantId } }),
      tx.dish.findMany({ where: { id: { in: input.items.map((item) => item.dishId) }, restaurantId: input.restaurantId } }),
    ]);
    if (!restaurant) throw notFound('Restaurant');
    if (restaurant.city.toLowerCase() !== profile.city.toLowerCase()) {
      throw new AppError(422, 'PREFERENCE_CITY_MISMATCH', 'Saved usuals must be from your delivery city');
    }
    if (dishes.length !== new Set(input.items.map((item) => item.dishId)).size) throw notFound('Dish');
    const limits = mergeLimits(
      { diets: [profile.diet], allergens: profile.allergens },
      { diets: [], allergens: [] },
    );
    const violations = input.items.flatMap((item) => {
      const dish = dishes.find((row) => row.id === item.dishId)!;
      return dishViolations(dish, limits).map((violation) => `${dish.name}: ${violation.detail}`);
    });
    if (violations.length) throw new AppError(422, 'UNSAFE_PREFERENCE', violations.join('; '));

    const value = input.items.map((item) => ({ dishId: item.dishId, quantity: item.quantity }));
    return tx.userPreference.upsert({
      where: { userId_key: { userId, key: keyFor(input.restaurantId) } },
      create: {
        userId, key: keyFor(input.restaurantId), restaurantId: restaurant.id, restaurantName: restaurant.name,
        items: value, source: 'USER', updatedAt: ctx.now(),
      },
      update: { restaurantId: restaurant.id, restaurantName: restaurant.name, items: value, source: 'USER', updatedAt: ctx.now() },
    });
  });
}

export function forgetPreference(ctx: Ctx, userId: string, restaurantId: string) {
  return withUserLock(ctx.db, userId, async (tx) => {
    const result = await tx.userPreference.deleteMany({ where: { userId, key: keyFor(restaurantId) } });
    return { deleted: result.count > 0 };
  });
}
