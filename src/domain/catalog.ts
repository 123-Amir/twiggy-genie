import type { Ctx } from '../context.js';
import { notFound } from '../errors.js';
import type { Prisma } from '../generated/prisma/client.js';
import { dishViolations, mergeLimits, unsafeReasons, type Allergen, type Diet, type Limits } from '../guardrails/policy.js';
import { distanceKm, travelMinutes } from './geo.js';
import { isAcceptingOrders } from './hours.js';

export interface Page { limit: number; offset: number }
const page = <T>(items: T[], { limit, offset }: Page) => ({ total: items.length, items: items.slice(offset, offset + limit) });

const profileOf = (ctx: Ctx, userId: string) => ctx.db.userProfile.findUniqueOrThrow({ where: { userId } });
type Profile = Awaited<ReturnType<typeof profileOf>>;

/** Profile limits plus the limits already stored on the user's cart, so browsing matches what checkout enforces. */
async function storedLimits(ctx: Ctx, userId: string, profile: Profile) {
  const cart = await ctx.db.cart.findUnique({ where: { userId } });
  return mergeLimits(
    { diets: [profile.diet], allergens: profile.allergens },
    { diets: cart?.limitDiets ?? [], allergens: cart?.limitAllergens ?? [] },
  );
}

function delivery(ctx: Ctx, profile: Profile, r: { city: string; lat: number; lng: number; isOpen: boolean; openHours: string }) {
  const deliverable = r.city === profile.city;
  return {
    isOpenNow: isAcceptingOrders(r, ctx.now()),
    deliverable,
    distanceKm: Math.round(distanceKm(r, profile) * 10) / 10,
    travelMinutes: travelMinutes(r, profile, ctx.config.TRAVEL_SPEED_KMH),
  };
}

export interface RestaurantFilters extends Page {
  q?: string; city?: string; cuisine?: string; minRating?: number; vegetarian?: boolean; pureVeg?: boolean;
  maxPriceBand?: number; maxDishPrice?: number; openNow?: boolean;
  /** Any of these narrows results to restaurants with a matching dish that is safe for the user. */
  dish?: string; minSpice?: number; maxEtaMinutes?: number;
  diet?: Diet; excludeAllergens?: Allergen[];
}

type MatchingDish = Prisma.DishGetPayload<object> & { etaMinutes: number };

export async function searchRestaurants(ctx: Ctx, userId: string, f: RestaurantFilters) {
  const profile = await profileOf(ctx, userId);
  const and: Prisma.RestaurantWhereInput[] = [];
  if (f.vegetarian !== undefined || f.maxDishPrice !== undefined) {
    and.push({ dishes: { some: {
      vegType: f.vegetarian === undefined ? undefined : f.vegetarian ? 'veg' : { not: 'veg' },
      price: { lte: f.maxDishPrice },
    } } });
  }
  if (f.pureVeg) and.push({ dishes: { every: { vegType: 'veg' } } });
  const wantsDishes = Boolean(f.dish || f.vegetarian !== undefined || f.maxDishPrice !== undefined
    || f.minSpice !== undefined || f.maxEtaMinutes !== undefined || f.diet || f.excludeAllergens?.length);
  const rows = await ctx.db.restaurant.findMany({
    where: {
      // Matching dishes are meant to be ordered, so restaurants that cannot take orders are never offered.
      isOpen: wantsDishes ? true : undefined,
      city: { equals: f.city ?? profile.city, mode: 'insensitive' },
      cuisine: f.cuisine ? { equals: f.cuisine, mode: 'insensitive' } : undefined,
      name: f.q ? { contains: f.q, mode: 'insensitive' } : undefined,
      rating: { gte: f.minRating },
      priceBand: { lte: f.maxPriceBand },
      AND: and,
    },
    orderBy: [{ rating: 'desc' }, { id: 'asc' }],
  });
  let enriched = rows.map((r) => ({ ...r, ...delivery(ctx, profile, r), matchingDishes: [] as MatchingDish[] }));
  /** Dishes that matched every filter except safety, so an agent can explain an empty result honestly. */
  const safetyFiltered = { dishes: 0, reasons: new Set<string>() };
  if (wantsDishes) {
    const dishes = await ctx.db.dish.findMany({
      where: {
        ...dishWhere({ ...f, q: f.dish, minRating: undefined, maxPrice: f.maxDishPrice }),
        restaurantId: { in: rows.map((r) => r.id) },
      },
      orderBy: [{ rating: 'desc' }, { id: 'asc' }],
    });
    const limits = limitsFor(await storedLimits(ctx, userId, profile), f);
    enriched = enriched.flatMap((r) => {
      const candidates = dishes
        .filter((d) => d.restaurantId === r.id)
        .map((d) => ({ ...d, etaMinutes: d.prepMinutes + r.travelMinutes }))
        .filter((d) => f.maxEtaMinutes === undefined || (r.deliverable && d.etaMinutes <= f.maxEtaMinutes));
      const matches = candidates.filter((d) => !dishViolations(d, limits).length);
      for (const d of candidates) {
        const why = unsafeReasons(d, limits);
        if (why.length) { safetyFiltered.dishes++; why.forEach((x) => safetyFiltered.reasons.add(x)); }
      }
      return matches.length ? [{ ...r, matchingDishes: matches.slice(0, 5) }] : [];
    });
  }
  return {
    ...page(f.openNow ? enriched.filter((r) => r.isOpenNow) : enriched, f),
    safetyFiltered: { dishes: safetyFiltered.dishes, reasons: [...safetyFiltered.reasons].sort() },
  };
}

export async function getRestaurant(ctx: Ctx, userId: string, id: string) {
  const r = await ctx.db.restaurant.findUnique({ where: { id } });
  if (!r) throw notFound('Restaurant');
  return { ...r, ...delivery(ctx, await profileOf(ctx, userId), r) };
}

export interface DishFilters extends Page {
  q?: string; restaurantId?: string; city?: string; cuisine?: string; vegetarian?: boolean; maxPrice?: number;
  minRating?: number; minSpice?: number; maxSpice?: number; maxEtaMinutes?: number; openNow?: boolean;
  diet?: Diet; excludeAllergens?: Allergen[];
}

const dishWhere = (f: DishFilters): Prisma.DishWhereInput => ({
  name: f.q ? { contains: f.q, mode: 'insensitive' } : undefined,
  vegType: f.vegetarian === undefined ? undefined : f.vegetarian ? 'veg' : { not: 'veg' },
  price: { lte: f.maxPrice },
  rating: { gte: f.minRating },
  spiceLevel: { gte: f.minSpice, lte: f.maxSpice },
});

/** Request filters only add to the profile's limits. */
const limitsFor = (base: Limits, f: Pick<DishFilters, 'diet' | 'excludeAllergens'>) =>
  mergeLimits(base, { diets: f.diet ? [f.diet] : [], allergens: f.excludeAllergens ?? [] });

/** Cross-restaurant search. Returns only dishes that are safe for this user. */
export async function searchDishes(ctx: Ctx, userId: string, f: DishFilters) {
  const profile = await profileOf(ctx, userId);
  const rows = await ctx.db.dish.findMany({
    where: {
      ...dishWhere(f),
      restaurantId: f.restaurantId,
      restaurant: {
        isOpen: true,
        city: { equals: f.city ?? profile.city, mode: 'insensitive' },
        cuisine: f.cuisine ? { equals: f.cuisine, mode: 'insensitive' } : undefined,
      },
    },
    include: { restaurant: true },
    orderBy: [{ rating: 'desc' }, { id: 'asc' }],
  });
  const limits = limitsFor(await storedLimits(ctx, userId, profile), f);
  const items = rows.flatMap(({ restaurant, ...dish }) => {
    const d = delivery(ctx, profile, restaurant);
    const etaMinutes = dish.prepMinutes + d.travelMinutes;
    if (dishViolations(dish, limits).length) return [];
    if (f.openNow && !d.isOpenNow) return [];
    if (f.maxEtaMinutes !== undefined && (!d.deliverable || etaMinutes > f.maxEtaMinutes)) return [];
    return [{ ...dish, restaurantName: restaurant.name, etaMinutes, isOpenNow: d.isOpenNow }];
  });
  return page(items, f);
}

/** Full menu; unsafe dishes are included but flagged so callers can explain why. */
export async function getMenu(ctx: Ctx, userId: string, restaurantId: string, f: DishFilters) {
  const restaurant = await getRestaurant(ctx, userId, restaurantId);
  const profile = await profileOf(ctx, userId);
  const limits = limitsFor(await storedLimits(ctx, userId, profile), f);
  const dishes = await ctx.db.dish.findMany({ where: { ...dishWhere(f), restaurantId }, orderBy: { id: 'asc' } });
  const items = dishes.map((dish) => {
    const blockedBy = dishViolations(dish, limits);
    return { ...dish, etaMinutes: dish.prepMinutes + restaurant.travelMinutes, safe: !blockedBy.length, blockedBy };
  });
  return { restaurant, ...page(items.filter((i) => f.maxEtaMinutes === undefined || i.etaMinutes <= f.maxEtaMinutes), f) };
}
