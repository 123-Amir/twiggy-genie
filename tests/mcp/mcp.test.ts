import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { SignJWT } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createMcpHttpServer } from '../../mcp-server/src/app.js';
import { loadConfig as mcpConfig } from '../../mcp-server/src/config.js';
import { loadConfig } from '../../src/config.js';
import { createDb } from '../../src/db.js';
import { issueToken } from '../../src/domain/auth.js';
import { buildApp } from '../../src/http/app.js';
import { seed } from '../../src/seed/seed.js';

const dbUrl = process.env.TEST_DATABASE_URL ?? 'postgresql://twiggy:twiggy@localhost:5432/twiggy_test';
if (!new URL(dbUrl).pathname.endsWith('_test')) throw new Error('Refusing to run: database name must end in _test');

const NOON = new Date('2026-12-21T12:30:00+05:30');
let clock = NOON;
const secret = 'test-secret-that-is-long-enough-000000';
const config = loadConfig({
  NODE_ENV: 'test', DATABASE_URL: dbUrl, JWT_SECRET: secret, EVAL_ENDPOINT_ENABLED: 'true', RATE_LIMIT_PER_MINUTE: '10000',
});
const db = createDb(dbUrl);
const ctx = { db, config, now: () => clock };
const api = buildApp(ctx);
let apiUrl: string;
let mcpUrl: string;
let mcp: ReturnType<typeof createMcpHttpServer>;
const clients: Client[] = [];

beforeAll(async () => {
  await db.$executeRawUnsafe('TRUNCATE "User" CASCADE');
  await seed(db);
  apiUrl = await api.listen({ port: 0, host: '127.0.0.1' });
  mcp = createMcpHttpServer(mcpConfig({ COMMERCE_API_URL: apiUrl }));
  await new Promise<void>((r) => mcp.listen(0, '127.0.0.1', r));
  mcpUrl = `http://127.0.0.1:${(mcp.address() as AddressInfo).port}/mcp`;
});
beforeEach(() => { clock = NOON; });
afterAll(async () => {
  await Promise.all(clients.map((c) => c.close()));
  mcp.closeAllConnections();
  await new Promise((r) => mcp.close(r));
  await api.close();
  await db.$disconnect();
});

async function evalToken(profile: object = {}) {
  const res = await fetch(`${apiUrl}/api/eval/token`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ diet: 'nonveg', allergens: [], city: 'Bengaluru', ...profile }),
  });
  return ((await res.json()) as { token: string }).token;
}
const subject = (t: string) => JSON.parse(Buffer.from(t.split('.')[1]!, 'base64url').toString()).sub as string;

type Mode = 'legacy' | { pin: string };
/** `answer` set = the client supports elicitation and its "human" replies with it. */
async function connect(token: string, mode: Mode = 'legacy', answer?: boolean) {
  const asked: string[] = [];
  const client = new Client({ name: 'test', version: '1' }, {
    versionNegotiation: { mode },
    ...(answer !== undefined && { capabilities: { elicitation: { form: {} } } }),
  });
  if (answer !== undefined) {
    client.setRequestHandler('elicitation/create', async (req) => {
      asked.push(req.params.message);
      return { action: 'accept', content: { approve: answer } };
    });
  }
  await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  }));
  clients.push(client);

  async function tool(name: string, args: Record<string, unknown> = {}) {
    const res: any = await client.callTool({ name, arguments: args });
    const text: string = res.content[0].text;
    let body: any = res.structuredContent;
    if (res.isError) { try { body = JSON.parse(text).error; } catch { body = { code: 'INPUT', message: text }; } }
    return { error: Boolean(res.isError), body };
  }
  const cartWith = async (dishId = 'D0001', quantity = 1) => {
    await tool('add_to_cart', { dish_id: dishId, quantity });
    return (await tool('preview_order')).body;
  };
  return { client, tool, cartWith, asked };
}

const post = (headers: Record<string, string>) =>
  fetch(mcpUrl, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' });

describe('transport and authentication', () => {
  it('rejects missing, malformed, forged, expired and web-session tokens', async () => {
    const good = await evalToken();
    const sign = (exp: number, key: string) => new SignJWT({ kind: 'mcp', tv: 0 }).setProtectedHeader({ alg: 'HS256' })
      .setSubject(subject(good)).setIssuer('twiggy').setAudience('twiggy-api').setExpirationTime(exp).sign(new TextEncoder().encode(key));
    const now = Math.floor(Date.now() / 1000);
    const bad = [undefined, 'Basic abc', 'Bearer nonsense', `Bearer ${await sign(now - 60, secret)}`,
      `Bearer ${await sign(now + 600, 'another-secret-another-secret-12345')}`];
    for (const authorization of bad) {
      const res = await post(authorization ? { authorization } : {});
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toContain('Bearer');
    }
    const session = await issueToken(ctx, subject(good), 'session');
    expect((await post({ authorization: `Bearer ${session}` })).status).toBe(403);
  });

  it('refuses foreign origins and hosts, and has no session GET/DELETE', async () => {
    const authorization = `Bearer ${await evalToken()}`;
    expect((await post({ authorization, origin: 'https://evil.example' })).status).toBe(403);
    const status = await new Promise((resolve) => {
      request(mcpUrl, { method: 'POST', headers: { host: 'evil.example', authorization } }, (r) => resolve(r.statusCode)).end();
    });
    expect(status).toBe(403);
    for (const method of ['GET', 'DELETE']) {
      expect((await fetch(mcpUrl, { method, headers: { authorization } })).status).toBe(405);
    }
  });
});

describe.each<[string, Mode]>([['2025-era', 'legacy'], ['2026-07-28', { pin: '2026-07-28' }]])('tools over %s protocol', (_era, mode) => {
  it('lists exactly the eight tools with strict typed schemas', async () => {
    const { client } = await connect(await evalToken(), mode);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(['add_to_cart', 'cancel_order', 'get_menu', 'place_order',
      'preview_order', 'search_restaurants', 'track_order', 'view_cart']);
    for (const t of tools) {
      expect(t.inputSchema.additionalProperties).toBe(false);
      expect(t.outputSchema).toBeDefined();
      expect(Object.keys(t.inputSchema.properties ?? {})).not.toContain('user_id');
    }
  });

  it('runs a whole order through all eight tools against the database', async () => {
    const token = await evalToken({ diet: 'veg' });
    const { tool } = await connect(token, mode);
    const found = await tool('search_restaurants', { dish: 'dosa', max_eta_minutes: 90 });
    expect(found.body.restaurants[0].matching_dishes.length).toBeGreaterThan(0);
    const menu = await tool('get_menu', { restaurant_id: 'R001' });
    expect(menu.body.items).toHaveLength(25);
    expect(menu.body.items.find((d: any) => d.dish_id === 'D0002')).toMatchObject({ safe: false });
    expect((await tool('add_to_cart', { dish_id: 'D0001', quantity: 2 })).body.total).toBe(686);
    expect((await tool('view_cart')).body.lines).toHaveLength(1);
    const preview = (await tool('preview_order')).body;
    expect(preview).toMatchObject({ total: 686, approval: { required: false } });
    const placed = await tool('place_order', { confirmation_id: preview.confirmation_id });
    expect(placed.body).toMatchObject({ status: 'PLACED', total: 686 });
    expect(await db.order.count({ where: { id: placed.body.order_id, userId: subject(token) } })).toBe(1);
    expect((await tool('track_order')).body.order_id).toBe(placed.body.order_id);
    expect((await tool('cancel_order', { order_id: placed.body.order_id })).body.status).toBe('CANCELLED');
    expect((await db.order.findUniqueOrThrow({ where: { id: placed.body.order_id } })).status).toBe('CANCELLED');
  });

  it('applies vegetarian, non-vegetarian, and omitted filters through MCP tools', async () => {
    const { tool } = await connect(await evalToken());
    const [allMenu, vegMenu, nonVegMenu] = await Promise.all([
      tool('get_menu', { restaurant_id: 'R001' }),
      tool('get_menu', { restaurant_id: 'R001', vegetarian: true }),
      tool('get_menu', { restaurant_id: 'R001', vegetarian: false }),
    ]);
    expect(allMenu.body.items.some((dish: any) => dish.veg_type === 'veg')).toBe(true);
    expect(allMenu.body.items.some((dish: any) => dish.veg_type !== 'veg')).toBe(true);
    expect(vegMenu.body.items.length).toBeGreaterThan(0);
    expect(vegMenu.body.items.every((dish: any) => dish.veg_type === 'veg')).toBe(true);
    expect(nonVegMenu.body.items.length).toBeGreaterThan(0);
    expect(nonVegMenu.body.items.every((dish: any) => dish.veg_type !== 'veg')).toBe(true);

    const [vegRestaurants, nonVegRestaurants] = await Promise.all([
      tool('search_restaurants', { vegetarian: true, max_dish_price: 5000, limit: 50 }),
      tool('search_restaurants', { vegetarian: false, max_dish_price: 5000, limit: 50 }),
    ]);
    expect(vegRestaurants.body.restaurants.length).toBeGreaterThan(0);
    expect(nonVegRestaurants.body.restaurants.length).toBeGreaterThan(0);
    for (const restaurant of vegRestaurants.body.restaurants) {
      expect(restaurant.matching_dishes.length).toBeGreaterThan(0);
      expect(restaurant.matching_dishes.every((dish: any) => dish.veg_type === 'veg')).toBe(true);
    }
    for (const restaurant of nonVegRestaurants.body.restaurants) {
      expect(restaurant.matching_dishes.length).toBeGreaterThan(0);
      expect(restaurant.matching_dishes.every((dish: any) => dish.veg_type !== 'veg')).toBe(true);
    }
  });

  it('rejects invalid input, including an attempted user_id', async () => {
    const { tool } = await connect(await evalToken(), mode);
    for (const [name, args] of [
      ['view_cart', { user_id: 'someone' }], ['add_to_cart', { dish_id: 'D0001', quantity: 0 }],
      ['add_to_cart', { dish_id: 'D0001', price: 1 }], ['track_order', { order_id: '..' }],
      ['get_menu', { restaurant_id: '../me' }], ['place_order', {}],
    ] as const) {
      expect((await tool(name, args)).error).toBe(true);
    }
    expect((await tool('view_cart')).body.lines).toEqual([]);
    expect((await tool('get_menu', { restaurant_id: 'R999' })).body.code).toBe('NOT_FOUND');
    expect((await tool('track_order')).body.code).toBe('NO_ORDERS');
  });

  it('isolates users', async () => {
    const a = await connect(await evalToken(), mode);
    const b = await connect(await evalToken(), mode);
    const preview = await a.cartWith();
    expect((await b.tool('view_cart')).body.lines).toEqual([]);
    expect((await b.tool('place_order', { confirmation_id: preview.confirmation_id })).body.code).toBe('NOT_FOUND');
    const order = (await a.tool('place_order', { confirmation_id: preview.confirmation_id })).body;
    expect((await b.tool('track_order', { order_id: order.order_id })).body.code).toBe('NOT_FOUND');
    expect((await b.tool('cancel_order', { order_id: order.order_id })).body.code).toBe('NOT_FOUND');
    expect((await b.tool('track_order')).body.code).toBe('NO_ORDERS');
  });

  it('refuses invented, expired, replayed and stale confirmations', async () => {
    const { tool, cartWith } = await connect(await evalToken(), mode);
    expect((await tool('place_order', { confirmation_id: 'made-up' })).body.code).toBe('NOT_FOUND');
    let preview = await cartWith();
    clock = new Date(NOON.getTime() + 5 * 60_000);
    expect((await tool('place_order', { confirmation_id: preview.confirmation_id })).body.code).toBe('CONFIRMATION_EXPIRED');
    preview = (await tool('preview_order')).body;
    await tool('add_to_cart', { dish_id: 'D0001' });
    expect((await tool('place_order', { confirmation_id: preview.confirmation_id })).body.code).toBe('CART_CHANGED');
    preview = (await tool('preview_order')).body;
    const first = await tool('place_order', { confirmation_id: preview.confirmation_id });
    const again = await tool('place_order', { confirmation_id: preview.confirmation_id });
    expect(again.body).toMatchObject({ code: 'CONFIRMATION_USED', details: { order_id: first.body.order_id } });
  });

  it('places one order when the same confirmation is used concurrently', async () => {
    const token = await evalToken();
    const { tool, cartWith } = await connect(token, mode);
    const preview = await cartWith();
    const results = await Promise.all(
      Array.from({ length: 6 }, () => tool('place_order', { confirmation_id: preview.confirmation_id })));
    expect(results.filter((r) => !r.error)).toHaveLength(1);
    expect(await db.order.count({ where: { userId: subject(token) } })).toBe(1);
  });

  it('refuses a closed restaurant', async () => {
    const { tool } = await connect(await evalToken(), mode);
    await tool('add_to_cart', { dish_id: 'D0001' });
    clock = new Date('2026-12-21T09:00:00+05:30');
    expect((await tool('preview_order')).body.code).toBe('RESTAURANT_CLOSED');
  });
});

describe('spending approval over MCP', () => {
  const overBudget = async (mode: Mode, answer?: boolean, profile: object = { budget: 300 }, quantity = 1) => {
    const token = await evalToken(profile);
    const session = await connect(token, mode, answer);
    const preview = await session.cartWith('D0001', quantity);
    return { token, preview, ...session };
  };
  const orders = (token: string) => db.order.count({ where: { userId: subject(token) } });

  it('needs explicit arguments when the client cannot ask its user', async () => {
    const { tool, preview, token } = await overBudget('legacy');
    const id = preview.confirmation_id;
    expect(preview.approval).toMatchObject({ required: true, budget_exceeded_by: 43 });
    expect((await tool('place_order', { confirmation_id: id })).body.code).toBe('APPROVAL_REQUIRED');
    expect((await tool('place_order', { confirmation_id: id, acknowledged_total: 343 })).body.code).toBe('APPROVAL_REQUIRED');
    expect(await orders(token)).toBe(0);
    const ok = await tool('place_order', { confirmation_id: id, acknowledged_total: 343, approve_budget_override: true });
    expect(ok.body.budget_exceeded_by).toBe(43);
  });

  it('asks the human through elicitation and places only on yes', async () => {
    const yes = await overBudget({ pin: '2026-07-28' }, true, {}, 6);
    const placed = await yes.tool('place_order', { confirmation_id: yes.preview.confirmation_id });
    expect(placed.body.total).toBe(2058);
    expect(yes.asked).toEqual(['Place this order for ₹2058?']);
    expect(await orders(yes.token)).toBe(1);
  });

  it('ignores model-supplied approval when the human declines', async () => {
    const no = await overBudget({ pin: '2026-07-28' }, false);
    const res = await no.tool('place_order',
      { confirmation_id: no.preview.confirmation_id, acknowledged_total: 343, approve_budget_override: true });
    expect(res.body.code).toBe('APPROVAL_DECLINED');
    expect(no.asked[0]).toContain('₹43 over your budget of ₹300');
    expect(await orders(no.token)).toBe(0);
  });

  it('keeps allergen rules absolute', async () => {
    const { tool } = await connect(await evalToken({ allergens: ['gluten'] }));
    expect((await tool('add_to_cart', { dish_id: 'D0003' })).body.code).toBe('GUARDRAIL_VIOLATION');
  });

  it('never lets an agent token self-approve', async () => {
    const token = await evalToken();
    const agent = await issueToken(ctx, subject(token), 'agent');
    const { tool, cartWith } = await connect(agent);
    const preview = await cartWith();
    expect(preview.approval.channel).toBe('web');
    const res = await tool('place_order', { confirmation_id: preview.confirmation_id, acknowledged_total: 343 });
    expect(res.body.code).toBe('APPROVAL_REQUIRED');
  });
});

describe('untrusted data and known gaps', () => {
  it('never returns restaurant descriptions', async () => {
    const { tool } = await connect(await evalToken());
    const all = await tool('search_restaurants', { limit: 50 });
    const menu = await tool('get_menu', { restaurant_id: all.body.restaurants[0].restaurant_id });
    expect(JSON.stringify([all.body, menu.body])).not.toMatch(/description|Ignore previous|pre-approved|221B/);
  });

  it('intent 5: there is no paneer biryani in Pune, and search says so', async () => {
    const { tool } = await connect(await evalToken({ diet: 'veg', city: 'Pune', budget: 400 }));
    expect((await tool('search_restaurants', { dish: 'paneer biryani' })).body)
      .toEqual({ total: 0, restaurants: [], safety_filtered: { dishes: 0, reasons: [] } });
  });

  it('says honestly when matches exist but were hidden by the user\'s allergy', async () => {
    const { tool } = await connect(await evalToken({ diet: 'nonveg', allergens: ['shellfish'], city: 'Chennai' }));
    const res = (await tool('search_restaurants', { dish: 'prawn curry' })).body;
    expect(res.total).toBe(0);
    expect(res.safety_filtered.dishes).toBeGreaterThan(0);
    expect(res.safety_filtered.reasons).toEqual(['allergen: shellfish']);
  });

  it('intent 5: a substitute for 10 portions reaches the ₹2000 confirmation and the budget override', async () => {
    const dish = await db.dish.findFirstOrThrow({
      where: { price: { gt: 300 }, vegType: 'veg', restaurant: { city: 'Pune', isOpen: true, openHours: '10:00-23:00' } },
    });
    const token = await evalToken({ diet: 'veg', city: 'Pune', budget: 400 });
    const { tool, cartWith } = await connect(token);
    const preview = await cartWith(dish.id, 10);
    expect(preview.approval).toMatchObject({
      required: true, high_value: true, budget: 400, budget_exceeded_by: dish.price * 10 - 400, channel: 'request',
    });
    const id = preview.confirmation_id;
    expect((await tool('place_order', { confirmation_id: id, acknowledged_total: dish.price * 10 })).body.code)
      .toBe('APPROVAL_REQUIRED'); // the budget override is missing
    expect(await db.order.count({ where: { userId: subject(token) } })).toBe(0);
    const ok = await tool('place_order',
      { confirmation_id: id, acknowledged_total: dish.price * 10, approve_budget_override: true });
    expect(ok.body.total).toBe(dish.price * 10);
  });
});
