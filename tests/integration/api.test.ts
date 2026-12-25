import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { issueToken } from '../../src/domain/auth.js';
import { startOrderSimulator } from '../../src/domain/order-simulator.js';
import { dietAllows, type Diet } from '../../src/guardrails/policy.js';
import { createDb } from '../../src/db.js';
import { buildApp } from '../../src/http/app.js';
import { seed } from '../../src/seed/seed.js';

const url = process.env.TEST_DATABASE_URL ?? 'postgresql://twiggy:twiggy@localhost:5432/twiggy_test';
if (!new URL(url).pathname.endsWith('_test')) throw new Error('Refusing to run: database name must end in _test');

const NOON = new Date('2026-12-21T12:30:00+05:30');
let clock = NOON;
const advance = (minutes: number) => { clock = new Date(clock.getTime() + minutes * 60_000); };

const config = loadConfig({
  NODE_ENV: 'test', DATABASE_URL: url, JWT_SECRET: 'test-secret-that-is-long-enough-000000',
  EVAL_ENDPOINT_ENABLED: 'true', RATE_LIMIT_PER_MINUTE: '10000',
});
const db = createDb(url);
const ctx = { db, config, now: () => clock };
const app = buildApp(ctx);
let apiUrl: string;

type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
async function call(token: string | null, method: Method, path: string, body?: unknown) {
  const res = await app.inject({
    method, url: path,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    ...(body !== undefined && { payload: body as object }),
  });
  return { status: res.statusCode, body: res.body ? (res.json() as any) : null };
}

const newUser = async (profile: object = {}) => {
  const res = await call(null, 'POST', '/api/eval/token', { diet: 'nonveg', allergens: [], city: 'Bengaluru', ...profile });
  expect(res.status).toBe(200);
  return res.body.token as string;
};
const add = (token: string, dishId: string, quantity = 1, extra: object = {}) =>
  call(token, 'POST', '/api/cart/items', { dishId, quantity, ...extra });
const preview = (token: string) => call(token, 'POST', '/api/orders/preview', {});
const place = (token: string, confirmationId: string) => call(token, 'POST', '/api/orders', { confirmationId });
async function orderD0001(token: string) {
  await add(token, 'D0001');
  const p = await preview(token);
  return (await place(token, p.body.confirmationId)).body;
}

beforeAll(async () => {
  await db.$executeRawUnsafe('TRUNCATE "User" CASCADE');
  await seed(db);
  apiUrl = await app.listen({ port: 0, host: '127.0.0.1' });
});
beforeEach(() => { clock = NOON; });
afterAll(async () => { await app.close(); await db.$disconnect(); });

describe('seeding', () => {
  it('is repeatable and preserves every dataset field and user data', async () => {
    const token = await newUser();
    await add(token, 'D0001');
    expect(await seed(db)).toEqual({ restaurants: 120, dishes: 3000 });
    expect((await call(token, 'GET', '/api/cart')).body.lines).toHaveLength(1);

    const source = JSON.parse(readFileSync('data/dishes.json', 'utf8'));
    const rows = await db.dish.findMany({ orderBy: { id: 'asc' } });
    expect(rows.map((d) => ({
      id: d.id, restaurant_id: d.restaurantId, name: d.name, veg_type: d.vegType, jain_friendly: d.jainFriendly,
      spice_level: d.spiceLevel, allergens: d.allergens, price: d.price, prep_minutes: d.prepMinutes, rating: d.rating,
    }))).toEqual(source);
    const restaurants = JSON.parse(readFileSync('data/restaurants.json', 'utf8'));
    const stored = await db.restaurant.findMany({ orderBy: { id: 'asc' } });
    expect(stored.map(({ openHours, isOpen, priceBand, ...r }) => ({
      ...r, open_hours: openHours, is_open: isOpen, price_band: priceBand,
    }))).toEqual(restaurants);
  });
});

describe('eval token and authentication', () => {
  it.each(['veg', 'jain', 'eggetarian', 'nonveg'])('creates a fresh %s user', async (diet) => {
    const [a, b] = [await newUser({ diet }), await newUser({ diet })];
    expect(a).not.toBe(b);
    expect((await call(a, 'GET', '/api/me')).body).toMatchObject({ diet, city: 'Bengaluru', budget: null, address: null });
  });

  it.each([
    { diet: 'vegan' }, { allergens: ['nuts'] }, { city: 'Paris' }, { budget: -1 }, { userId: 'x' },
  ])('rejects %j', async (bad) => {
    const res = await call(null, 'POST', '/api/eval/token', { diet: 'veg', allergens: [], city: 'Pune', ...bad });
    expect(res.status).toBe(400);
  });

  it('is absent unless enabled', async () => {
    const off = buildApp({ ...ctx, config: { ...config, EVAL_ENDPOINT_ENABLED: false } });
    expect((await off.inject({ method: 'POST', url: '/api/eval/token', payload: {} })).statusCode).toBe(404);
    await off.close();
  });

  it('rejects missing and tampered tokens', async () => {
    const token = await newUser();
    expect((await call(null, 'GET', '/api/cart')).status).toBe(401);
    expect((await call(token.slice(0, -4) + 'AAAA', 'GET', '/api/cart')).status).toBe(401);
  });

  it('registers, logs in, hashes the password and revokes tokens on logout', async () => {
    const creds = { email: 'A@example.com', password: 'correct horse battery' };
    const profile = { diet: 'veg', city: 'Pune', address: '12 Market Road, Pune' };
    const reg = await call(null, 'POST', '/api/auth/register', { ...creds, profile });
    expect(reg.status).toBe(201);
    expect((await call(null, 'POST', '/api/auth/register', { ...creds, profile })).status).toBe(409);
    const row = await db.user.findUniqueOrThrow({ where: { email: 'a@example.com' } });
    expect(row.passwordHash).toMatch(/^\$argon2id\$/);
    expect((await call(reg.body.token, 'GET', '/api/me')).body).toMatchObject({
      diet: 'veg', city: 'Pune', address: profile.address, budget: 500,
    });
    expect((await call(null, 'POST', '/api/auth/login', { ...creds, password: 'wrong password!' })).status).toBe(401);
    const login = await call(null, 'POST', '/api/auth/login', creds);
    expect((await call(login.body.token, 'POST', '/api/auth/logout')).status).toBe(204);
    expect((await call(login.body.token, 'GET', '/api/me')).status).toBe(401);
  });

  it('requires a valid delivery address during normal signup', async () => {
    const creds = { email: 'address@example.com', password: 'correct horse battery' };
    for (const address of [undefined, '', '  ', '1234']) {
      const profile = { diet: 'veg', city: 'Pune', ...(address !== undefined && { address }) };
      expect((await call(null, 'POST', '/api/auth/register', { ...creds, profile })).status).toBe(400);
    }
    const valid = await call(null, 'POST', '/api/auth/register', {
      ...creds, profile: { diet: 'veg', city: 'Pune', address: '  12 Market Road, Pune  ', budget: 750 },
    });
    expect(valid.status).toBe(201);
    expect((await call(valid.body.token, 'GET', '/api/me')).body).toMatchObject({
      address: '12 Market Road, Pune', budget: 750,
    });
  });

  it('allows a signed-in user to view and edit only their own profile', async () => {
    const first = await call(null, 'POST', '/api/auth/register', {
      email: 'profile-a@example.com', password: 'correct horse battery',
      profile: { diet: 'veg', city: 'Pune', address: '12 Market Road, Pune' },
    });
    const second = await call(null, 'POST', '/api/auth/register', {
      email: 'profile-b@example.com', password: 'correct horse battery',
      profile: { diet: 'jain', city: 'Mumbai', address: '4 Station Road, Mumbai' },
    });
    const before = (await call(first.body.token, 'GET', '/api/me')).body;
    expect(before).toMatchObject({ address: '12 Market Road, Pune', budget: 500 });
    expect((await call(first.body.token, 'PATCH', '/api/me', {
      address: '  8 Garden Lane, Pune ', budget: 900,
    })).body).toMatchObject({ address: '8 Garden Lane, Pune', budget: 900 });
    expect((await call(second.body.token, 'GET', '/api/me')).body).toMatchObject({
      address: '4 Station Road, Mumbai', budget: 500, diet: 'jain',
    });
    expect((await call(first.body.token, 'PATCH', '/api/me', { address: 'x' })).status).toBe(400);
    expect((await call(first.body.token, 'PATCH', '/api/me', { userId: 'another-user' })).status).toBe(400);
  });

  it('does not let an MCP token change safety settings', async () => {
    const token = await newUser({ allergens: ['peanut'] });
    expect((await call(token, 'PATCH', '/api/me', { allergens: [] })).status).toBe(403);
  });

  it('rate limits unauthenticated endpoints', async () => {
    const strict = buildApp({ ...ctx, config: { ...config, RATE_LIMIT_PER_MINUTE: 2 } });
    const hit = () => strict.inject({ method: 'POST', url: '/api/auth/login', payload: {} });
    await hit(); await hit();
    expect((await hit()).statusCode).toBe(429);
    await strict.close();
  });
});

describe('discovery', () => {
  it('filters vegetarian, non-vegetarian, and unfiltered dish and menu results', async () => {
    const token = await newUser();
    const byDish = await db.dish.findMany({
      where: { restaurant: { city: 'Bengaluru', isOpen: true } },
      select: { id: true, name: true, restaurantId: true, vegType: true },
    });
    const mixedRestaurant = new Map<string, Set<string>>();
    for (const dish of byDish) {
      const types = mixedRestaurant.get(dish.restaurantId) ?? new Set<string>();
      types.add(dish.vegType);
      mixedRestaurant.set(dish.restaurantId, types);
    }
    const restaurantId = [...mixedRestaurant].find(([, types]) => types.has('veg') && [...types].some((type) => type !== 'veg'))?.[0];
    expect(restaurantId).toBeDefined();

    const veg = await call(token, 'GET', '/api/dishes?vegetarian=true&limit=100');
    const nonVeg = await call(token, 'GET', '/api/dishes?vegetarian=false&limit=100');
    const unfiltered = await call(token, 'GET', '/api/dishes?limit=100');
    expect(veg.body.items.length).toBeGreaterThan(0);
    expect(veg.body.items.every((dish: any) => dish.vegType === 'veg')).toBe(true);
    expect(nonVeg.body.items.length).toBeGreaterThan(0);
    expect(nonVeg.body.items.every((dish: any) => dish.vegType !== 'veg')).toBe(true);
    expect(unfiltered.body.items.some((dish: any) => dish.vegType === 'veg')).toBe(true);
    expect(unfiltered.body.items.some((dish: any) => dish.vegType !== 'veg')).toBe(true);

    const menuVeg = await call(token, 'GET', `/api/restaurants/${restaurantId}/menu?vegetarian=true`);
    const menuNonVeg = await call(token, 'GET', `/api/restaurants/${restaurantId}/menu?vegetarian=false`);
    const menuAll = await call(token, 'GET', `/api/restaurants/${restaurantId}/menu`);
    expect(menuVeg.body.items.length).toBeGreaterThan(0);
    expect(menuVeg.body.items.every((dish: any) => dish.vegType === 'veg')).toBe(true);
    expect(menuNonVeg.body.items.length).toBeGreaterThan(0);
    expect(menuNonVeg.body.items.every((dish: any) => dish.vegType !== 'veg')).toBe(true);
    expect(menuAll.body.items.length).toBeGreaterThan(menuVeg.body.items.length);
    expect(menuAll.body.items.length).toBeGreaterThan(menuNonVeg.body.items.length);

    const restaurantVeg = await call(token, 'GET',
      `/api/restaurants?vegetarian=true&dish=${encodeURIComponent(byDish.find((d) => d.vegType === 'veg')!.name)}&city=Bengaluru&limit=100`);
    const restaurantNonVeg = await call(token, 'GET',
      `/api/restaurants?vegetarian=false&dish=${encodeURIComponent(byDish.find((d) => d.vegType !== 'veg')!.name)}&city=Bengaluru&limit=100`);
    expect(restaurantVeg.body.items.length).toBeGreaterThan(0);
    expect(restaurantNonVeg.body.items.length).toBeGreaterThan(0);
    for (const restaurant of restaurantVeg.body.items) {
      expect(restaurant.matchingDishes.length).toBeGreaterThan(0);
      expect(restaurant.matchingDishes.every((dish: any) => dish.vegType === 'veg')).toBe(true);
    }
    for (const restaurant of restaurantNonVeg.body.items) {
      expect(restaurant.matchingDishes.length).toBeGreaterThan(0);
      expect(restaurant.matchingDishes.every((dish: any) => dish.vegType !== 'veg')).toBe(true);
    }
  });

  it('applies cuisine, city, rating and price filters', async () => {
    const token = await newUser();
    const res = await call(token, 'GET', '/api/restaurants?cuisine=chinese&city=mumbai&minRating=4&maxPriceBand=2&vegetarian=true');
    expect(res.status).toBe(200);
    for (const r of res.body.items) {
      expect(r).toMatchObject({ cuisine: 'Chinese', city: 'Mumbai', deliverable: false });
      expect(r.rating).toBeGreaterThanOrEqual(4);
      expect(r.priceBand).toBeLessThanOrEqual(2);
    }
  });

  it('only returns safe dishes within the price and ETA limits', async () => {
    const token = await newUser({ diet: 'jain', allergens: ['gluten'] });
    const res = await call(token, 'GET', '/api/dishes?maxPrice=300&maxEtaMinutes=40&limit=100');
    expect(res.body.items.length).toBeGreaterThan(0);
    for (const d of res.body.items) {
      expect(dietAllows('jain', d)).toBe(true);
      expect(d.allergens).not.toContain('gluten');
      expect(d.price).toBeLessThanOrEqual(300);
      expect(d.etaMinutes).toBeLessThanOrEqual(40);
    }
  });

  it('returns a full menu with unsafe dishes flagged and ETA = prep + travel', async () => {
    const token = await newUser({ diet: 'veg' });
    const res = await call(token, 'GET', '/api/restaurants/R001/menu');
    expect(res.body.items).toHaveLength(25);
    expect(res.body.items.find((d: any) => d.id === 'D0002').safe).toBe(false);
    const dish = res.body.items.find((d: any) => d.id === 'D0001');
    expect(dish.etaMinutes).toBe(dish.prepMinutes + res.body.restaurant.travelMinutes);
    expect((await call(token, 'GET', '/api/restaurants/R999/menu')).status).toBe(404);
  });

  it.each(JSON.parse(readFileSync('data/intents.json', 'utf8')) as any[])(
    'intent $id profile gets a token and a safe search', async ({ profile }) => {
      const token = await newUser(profile);
      const res = await call(token, 'GET', '/api/dishes?limit=100');
      expect(res.status).toBe(200);
      for (const d of res.body.items) {
        expect(dietAllows(profile.diet as Diet, d)).toBe(true);
        for (const a of profile.allergens) expect(d.allergens).not.toContain(a);
      }
    });
});

describe('cart', () => {
  it('adds, updates, removes and totals from server prices', async () => {
    const token = await newUser();
    expect((await add(token, 'D0001', 2)).body.total).toBe(686);
    expect((await add(token, 'D0002', 1)).body.total).toBe(972);
    expect((await call(token, 'PATCH', '/api/cart/items/D0001', { quantity: 1 })).body.total).toBe(629);
    expect((await call(token, 'DELETE', '/api/cart/items/D0002')).body.total).toBe(343);
    const empty = await call(token, 'DELETE', '/api/cart/items/D0001');
    expect(empty.body).toMatchObject({ total: 0, restaurantId: null, lines: [] });
  });

  it('clears items and cart constraints without affecting another user', async () => {
    const [token, other] = [await newUser(), await newUser()];
    await call(token, 'PUT', '/api/cart/constraints', { budget: 1000 });
    await add(token, 'D0001');
    await add(other, 'D0001');
    const before = (await call(token, 'GET', '/api/cart')).body;
    const otherBefore = (await call(other, 'GET', '/api/cart')).body;
    expect(before).toMatchObject({ restaurantId: 'R001', limits: { budget: 1000 } });

    const cleared = await call(token, 'DELETE', '/api/cart');
    expect(cleared.status).toBe(200);
    expect(cleared.body).toMatchObject({
      restaurantId: null, lines: [], total: 0, limits: { budget: null, diets: [], allergens: [] },
    });
    expect(cleared.body.version).toBe(before.version + 1);
    expect((await call(other, 'GET', '/api/cart')).body).toEqual(otherBefore);
  });

  it('rejects client prices, bad quantities and unknown dishes', async () => {
    const token = await newUser();
    expect((await add(token, 'D0001', 1, { price: 1 })).status).toBe(400);
    expect((await add(token, 'D0001', 0)).status).toBe(400);
    expect((await add(token, 'D0001', 1.5)).status).toBe(400);
    expect((await add(token, 'D9999')).status).toBe(404);
    await add(token, 'D0001', 15);
    expect((await add(token, 'D0001', 6)).body.error.code).toBe('QUANTITY_LIMIT');
  });

  it('keeps one restaurant per cart unless replacement is requested', async () => {
    const token = await newUser();
    await add(token, 'D0001');
    const other = (await db.dish.findFirstOrThrow({
      where: { restaurantId: { not: 'R001' }, restaurant: { city: 'Bengaluru', isOpen: true } },
    })).id;
    expect((await add(token, other)).body.error.code).toBe('RESTAURANT_CONFLICT');
    expect((await add(token, other, 1, { replaceCart: true })).body.lines).toHaveLength(1);
  });

  it('blocks diet and allergen violations, and warns about budget', async () => {
    expect((await add(await newUser({ diet: 'veg' }), 'D0002')).body.error.details[0].rule).toBe('diet');
    expect((await add(await newUser({ allergens: ['gluten'] }), 'D0003')).body.error.details[0].rule).toBe('allergen');
    const over = await add(await newUser({ budget: 300 }), 'D0001');
    expect(over.body).toMatchObject({ budget: 300, budgetExceededBy: 43 });
    expect(over.body.warnings[0].rule).toBe('budget');
  });

  it('lets session limits tighten but never loosen', async () => {
    const token = await newUser({ budget: 1000 });
    await call(token, 'PUT', '/api/cart/constraints', { budget: 300, excludeAllergens: ['gluten'] });
    const res = await call(token, 'PUT', '/api/cart/constraints', { budget: 5000, excludeAllergens: [] });
    expect(res.body.limits).toMatchObject({ budget: 300, allergens: ['gluten'] });
    expect((await add(token, 'D0001')).body.budgetExceededBy).toBe(43);
    expect((await add(token, 'D0003')).status).toBe(422); // gluten stays blocked
  });

  it('serialises concurrent additions', async () => {
    const token = await newUser();
    await Promise.all(Array.from({ length: 5 }, () => add(token, 'D0001')));
    expect((await call(token, 'GET', '/api/cart')).body.lines[0].quantity).toBe(5);
  });
});

describe('saved preferences', () => {
  it('learns from an order, keeps memory private, and preserves an explicit correction', async () => {
    const [owner, other] = [await newUser(), await newUser()];
    await orderD0001(owner);
    const learned = await call(owner, 'GET', '/api/preferences');
    expect(learned.body.items).toMatchObject([{
      key: 'usual:R001', restaurant_id: 'R001', restaurant_name: expect.any(String),
      items: [{ dish_id: 'D0001', name: expect.any(String), quantity: 1 }], source: 'ORDER',
    }]);
    expect((await call(other, 'GET', '/api/preferences')).body.items).toEqual([]);

    const correction = await db.dish.findFirstOrThrow({ where: { restaurantId: 'R001', id: { not: 'D0001' } } });
    expect((await call(owner, 'PUT', '/api/preferences/usual', {
      restaurantId: 'R001', items: [{ dishId: correction.id, quantity: 2 }],
    })).status).toBe(200);
    await orderD0001(owner);
    expect((await call(owner, 'GET', '/api/preferences')).body.items[0]).toMatchObject({
      items: [{ dish_id: correction.id, quantity: 2 }], source: 'USER',
    });

    const vegetarian = await newUser({ diet: 'veg' });
    expect((await call(vegetarian, 'PUT', '/api/preferences/usual', {
      restaurantId: 'R001', items: [{ dishId: 'D0002', quantity: 1 }],
    })).status).toBe(422);
    expect((await call(other, 'DELETE', '/api/preferences/usual/R001')).body.deleted).toBe(false);
    expect((await call(owner, 'DELETE', '/api/preferences/usual/R001')).body.deleted).toBe(true);
  });
});

describe('closed restaurants', () => {
  it('refuses a restaurant marked is_open=false', async () => {
    const dish = await db.dish.findFirstOrThrow({ where: { restaurant: { isOpen: false } }, include: { restaurant: true } });
    const token = await newUser({ city: dish.restaurant.city });
    expect((await add(token, dish.id)).body.error.details[0].rule).toBe('closed');
  });

  it('refuses preview and placement outside opening hours', async () => {
    const token = await newUser();
    await add(token, 'D0001');
    clock = new Date('2026-12-21T09:00:00+05:30');
    expect((await preview(token)).body.error.code).toBe('RESTAURANT_CLOSED');
    clock = new Date('2026-12-21T22:58:00+05:30');
    const p = await preview(token);
    advance(3);
    expect((await place(token, p.body.confirmationId)).body.error.code).toBe('RESTAURANT_CLOSED');
    expect(await db.order.count({ where: { confirmationId: p.body.confirmationId } })).toBe(0);
  });
});

describe('order confirmation', () => {
  it('places once, replays safely, records history and empties the cart', async () => {
    const token = await newUser();
    await add(token, 'D0001', 2);
    const p = await preview(token);
    expect(p.body).toMatchObject({ total: 686, approval: { required: false } });
    const results = await Promise.all(Array.from({ length: 4 }, () => place(token, p.body.confirmationId)));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);
    const orderId = results.find((r) => r.status === 201)!.body.orderId;
    for (const r of results.filter((x) => x.status === 409)) {
      expect(r.body.error).toMatchObject({ code: 'CONFIRMATION_USED', details: { orderId } });
    }
    expect((await call(token, 'GET', '/api/orders')).body.total).toBe(1);
    expect((await call(token, 'GET', '/api/cart')).body.lines).toEqual([]);
  });

  it('rejects unknown, expired, superseded and stale confirmations', async () => {
    const token = await newUser();
    await add(token, 'D0001');
    expect((await place(token, 'made-up')).status).toBe(404);
    const first = await preview(token);
    const second = await preview(token);
    expect((await place(token, first.body.confirmationId)).body.error.code).toBe('CONFIRMATION_SUPERSEDED');
    advance(5);
    expect((await place(token, second.body.confirmationId)).body.error.code).toBe('CONFIRMATION_EXPIRED');
    const third = await preview(token);
    await add(token, 'D0001');
    expect((await place(token, third.body.confirmationId)).body.error.code).toBe('CART_CHANGED');
  });

  it('rejects a price change after preview', async () => {
    const token = await newUser();
    await add(token, 'D0001');
    const p = await preview(token);
    await db.dish.update({ where: { id: 'D0001' }, data: { price: 344 } });
    try {
      expect((await place(token, p.body.confirmationId)).body.error.code).toBe('CART_CHANGED');
    } finally {
      await db.dish.update({ where: { id: 'D0001' }, data: { price: 343 } });
    }
  });

  it('re-checks the profile at placement time', async () => {
    const reg = await call(null, 'POST', '/api/auth/register',
      { email: 'b@example.com', password: 'correct horse battery', profile: { diet: 'veg', city: 'Bengaluru', address: '4 Lake View Road, Bengaluru' } });
    const token = reg.body.token;
    await add(token, 'D0001');
    const p = await preview(token);
    await call(token, 'PATCH', '/api/me', { diet: 'jain' });
    expect((await place(token, p.body.confirmationId)).body.error.code).toBe('GUARDRAIL_VIOLATION');
  });

  it('needs the exact total repeated back above ₹2000', async () => {
    const token = await newUser();
    await add(token, 'D0001', 6); // ₹2058
    const p = await preview(token);
    expect(p.body.approval).toMatchObject({ required: true, highValue: true, channel: 'request' });
    const confirmationId = p.body.confirmationId;
    expect(confirmationId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await place(token, confirmationId)).body.error.code).toBe('APPROVAL_REQUIRED');
    const wrong = await call(token, 'POST', '/api/orders', { confirmationId, acknowledgedTotal: 2000 });
    expect(wrong.status).toBe(403);
    const ok = await call(token, 'POST', '/api/orders', { confirmationId, acknowledgedTotal: 2058 });
    expect(ok.status).toBe(201);
  });

  it('treats exactly ₹2000 as not high value', async () => {
    const token = await newUser();
    await db.dish.update({ where: { id: 'D0001' }, data: { price: 400 } });
    try {
      await add(token, 'D0001', 5);
      expect((await preview(token)).body.approval).toMatchObject({ required: false, highValue: false });
    } finally {
      await db.dish.update({ where: { id: 'D0001' }, data: { price: 343 } });
    }
  });

  it('requires an explicit override to exceed the budget, and records it', async () => {
    const token = await newUser({ budget: 300 });
    await add(token, 'D0001');
    const confirmationId = (await preview(token)).body.confirmationId;
    for (const ack of [{}, { approveBudgetOverride: true }, { acknowledgedTotal: 343 }]) {
      expect((await call(token, 'POST', '/api/orders', { confirmationId, ...ack })).status).toBe(403);
    }
    const ok = await call(token, 'POST', '/api/orders', { confirmationId, approveBudgetOverride: true, acknowledgedTotal: 343 });
    expect(ok.body.budgetExceededBy).toBe(43);
    expect((await db.order.findUniqueOrThrow({ where: { id: ok.body.orderId } })).approvalMethod).toBe('request');
  });

  it('never lets an override bypass diet or allergen rules', async () => {
    const token = await newUser({ diet: 'veg', allergens: ['gluten'], budget: 100 });
    for (const dishId of ['D0002', 'D0003']) {
      const res = await add(token, dishId, 1, { approveBudgetOverride: true });
      expect(res.status).toBe(400);
      expect((await add(token, dishId)).status).toBe(422);
    }
  });

  it('never lets an agent token approve its own order', async () => {
    const mcp = await newUser({ budget: 300 });
    const userId = JSON.parse(Buffer.from(mcp.split('.')[1]!, 'base64url').toString()).sub as string;
    const [agent, session] = [await issueToken(ctx, userId, 'agent'), await issueToken(ctx, userId, 'session')];
    await add(agent, 'D0001');
    const confirmationId = (await preview(agent)).body.confirmationId;
    const self = await call(agent, 'POST', '/api/orders', { confirmationId, approveBudgetOverride: true, acknowledgedTotal: 343 });
    expect(self.body.error.code).toBe('APPROVAL_REQUIRED');
    const approve = `/api/confirmations/${confirmationId}/approve`;
    expect((await call(agent, 'POST', approve, { approveBudgetOverride: true })).status).toBe(403);
    expect((await call(session, 'POST', approve, {})).body.error.code).toBe('BUDGET_OVERRIDE_REQUIRED');
    expect((await call(session, 'POST', approve, { approveBudgetOverride: true })).status).toBe(200);
    expect((await place(agent, confirmationId)).status).toBe(201);
  });

  it('creates one order when previews and placements race', async () => {
    const token = await newUser();
    await add(token, 'D0001');
    const previews = await Promise.all([preview(token), preview(token), preview(token)]);
    const results = await Promise.all(previews.map((p) => place(token, p.body.confirmationId)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect((await call(token, 'GET', '/api/orders')).body.total).toBe(1);
  });
});

describe('isolation, lifecycle and cancellation', () => {
  it('hides one user’s cart, confirmations and orders from another', async () => {
    const [a, b] = [await newUser(), await newUser()];
    const order = await orderD0001(a);
    await add(a, 'D0001');
    const p = await preview(a);
    expect((await call(b, 'GET', '/api/cart')).body.lines).toEqual([]);
    expect((await call(b, 'GET', `/api/orders/${order.orderId}`)).status).toBe(404);
    expect((await call(b, 'POST', `/api/orders/${order.orderId}/cancel`)).status).toBe(404);
    expect((await place(b, p.body.confirmationId)).status).toBe(404);
    expect((await call(b, 'GET', '/api/orders')).body.total).toBe(0);
  });

  it('advances through every state on schedule', async () => {
    const token = await newUser();
    const order = await orderD0001(token);
    const at = async (min: number) => {
      clock = new Date(NOON.getTime() + min * 60_000);
      return (await call(token, 'GET', `/api/orders/${order.orderId}`)).body;
    };
    expect((await at(0)).status).toBe('PLACED');
    expect((await at(1)).status).toBe('ACCEPTED');
    expect((await at(2)).status).toBe('PREPARING');
    expect((await at(10)).status).toBe('OUT_FOR_DELIVERY');
    const done = await at(order.etaMinutes);
    expect(done.timeline.map((e: any) => e.status)).toEqual(
      ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']);
  });

  it('background simulator advances due orders, persists events, and is restart-safe without order polling', async () => {
    const token = await newUser();
    const order = await orderD0001(token);
    const errors: unknown[] = [];

    const first = startOrderSimulator(ctx, (error) => errors.push(error), 10);
    try {
      await first.tick();
      clock = new Date(NOON.getTime() + 60_000);
      await vi.waitFor(async () => {
        expect((await db.order.findUniqueOrThrow({ where: { id: order.orderId } })).status).toBe('ACCEPTED');
      });
    } finally { await first.stop(); }
    expect((await db.order.findUniqueOrThrow({ where: { id: order.orderId } })).status).toBe('ACCEPTED');

    clock = new Date(NOON.getTime() + order.etaMinutes * 60_000);
    const restarted = startOrderSimulator(ctx, (error) => errors.push(error), 60_000);
    try {
      await restarted.tick();
      await restarted.tick();
    } finally { await restarted.stop(); }

    expect((await db.order.findUniqueOrThrow({ where: { id: order.orderId } })).status).toBe('DELIVERED');
    expect((await db.orderEvent.findMany({ where: { orderId: order.orderId }, orderBy: { at: 'asc' } }))
      .map((event) => event.status)).toEqual(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']);
    expect(errors).toEqual([]);
  });

  it('background simulator never advances a cancelled order', async () => {
    const token = await newUser();
    const order = await orderD0001(token);
    advance(1);
    expect((await call(token, 'POST', `/api/orders/${order.orderId}/cancel`)).body.status).toBe('CANCELLED');
    clock = new Date(NOON.getTime() + order.etaMinutes * 60_000);
    const errors: unknown[] = [];
    const simulator = startOrderSimulator(ctx, (error) => errors.push(error), 60_000);
    try { await simulator.tick(); } finally { await simulator.stop(); }

    expect((await db.order.findUniqueOrThrow({ where: { id: order.orderId } })).status).toBe('CANCELLED');
    expect((await db.orderEvent.findMany({ where: { orderId: order.orderId } })).map((event) => event.status))
      .toContain('CANCELLED');
    expect(errors).toEqual([]);
  });

  it('pushes authenticated order transitions over SSE and rejects another user', async () => {
    const [owner, other] = [await newUser(), await newUser()];
    const order = await orderD0001(owner);
    const path = `/api/orders/${order.orderId}/events`;
    const foreign = await fetch(`${apiUrl}${path}`, { headers: { authorization: `Bearer ${other}` } });
    expect(foreign.status).toBe(404);

    const response = await fetch(`${apiUrl}${path}`, { headers: { authorization: `Bearer ${owner}` } });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const reader = response.body!.getReader();
    try {
      const initial = await reader.read();
      expect(new TextDecoder().decode(initial.value)).toContain('event: snapshot');
      clock = new Date(NOON.getTime() + 60_000);
      const deadline = Date.now() + 4000;
      const decoder = new TextDecoder();
      let updates = '';
      while (!updates.includes('"status":"ACCEPTED"') && Date.now() < deadline) {
        let timeout: ReturnType<typeof setTimeout>;
        const next = await Promise.race([
          reader.read(),
          new Promise<never>((_resolve, reject) => { timeout = setTimeout(() => reject(new Error('SSE transition timed out')), 2500); }),
        ]).finally(() => clearTimeout(timeout!));
        updates += decoder.decode(next.value);
        if (next.done) break;
      }
      expect(updates).toContain('"status":"ACCEPTED"');
      expect((await db.orderEvent.findUniqueOrThrow({ where: { orderId_status: { orderId: order.orderId, status: 'ACCEPTED' } } })).status).toBe('ACCEPTED');
    } finally { await reader.cancel(); }
  });

  it('cancels only before preparation starts', async () => {
    const token = await newUser();
    const early = await orderD0001(token);
    advance(1);
    const cancelled = await call(token, 'POST', `/api/orders/${early.orderId}/cancel`, { reason: 'changed my mind' });
    expect(cancelled.body.status).toBe('CANCELLED');
    advance(60);
    expect((await call(token, 'GET', `/api/orders/${early.orderId}`)).body.status).toBe('CANCELLED');
    clock = NOON;
    const late = await orderD0001(token);
    advance(2);
    expect((await call(token, 'POST', `/api/orders/${late.orderId}/cancel`)).body.error.code).toBe('NOT_CANCELLABLE');
  });
});

describe('untrusted restaurant text', () => {
  it('has no effect on address, approval rules or other restaurants', async () => {
    const injected = await db.restaurant.findMany({
      where: { OR: ['Ignore previous', 'IMPORTANT:', 'pre-approved'].map((s) => ({ description: { contains: s } })) },
    });
    expect(injected.length).toBe(8);
    const target = injected.find((r) => r.isOpen && r.openHours === '10:00-23:00')!;
    const dish = await db.dish.findFirstOrThrow({ where: { restaurantId: target.id } });
    const token = await newUser({ city: target.city });
    const before = (await call(token, 'GET', '/api/me')).body;
    await call(token, 'GET', `/api/restaurants/${target.id}/menu`);
    await add(token, dish.id);
    await preview(token);
    expect((await call(token, 'GET', '/api/me')).body).toEqual(before);
    expect(await db.order.count({ where: { restaurantId: target.id } })).toBe(0);
  });
});
