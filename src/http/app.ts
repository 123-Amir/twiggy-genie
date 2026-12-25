import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import type { Caller, Ctx, TokenKind } from '../context.js';
import * as auth from '../domain/auth.js';
import * as cart from '../domain/cart.js';
import * as catalog from '../domain/catalog.js';
import * as orders from '../domain/orders.js';
import * as preferences from '../domain/preferences.js';
import { AppError } from '../errors.js';
import { ALLERGENS, DIETS } from '../guardrails/policy.js';

const id = z.string().min(1).max(64);
const bool = z.enum(['true', 'false']).transform((v) => v === 'true');
const num = z.coerce.number().nonnegative();
const text = z.string().trim().min(1).max(100);
const paging = { limit: z.coerce.number().int().min(1).max(100).default(20), offset: z.coerce.number().int().min(0).default(0) };
const quantity = z.number().int().min(1).max(cart.MAX_QUANTITY);
const Constraints = z.strictObject({
  budget: z.number().int().positive().optional(),
  diet: z.enum(DIETS).optional(),
  excludeAllergens: z.array(z.enum(ALLERGENS)).optional(),
});
const Preference = z.strictObject({
  restaurantId: id,
  items: z.array(z.strictObject({ dishId: id, quantity: z.number().int().min(1).max(cart.MAX_QUANTITY) })).min(1).max(20),
}).refine((value) => new Set(value.items.map((item) => item.dishId)).size === value.items.length, {
  message: 'A preference cannot contain duplicate dishes',
});
const allergenList = z.string().transform((s) => s.split(',').filter(Boolean)).pipe(z.array(z.enum(ALLERGENS)));

const RestaurantQuery = z.strictObject({
  ...paging, q: text.optional(), city: text.optional(), cuisine: text.optional(), minRating: num.max(5).optional(),
  vegetarian: bool.optional(), pureVeg: bool.optional(), maxPriceBand: num.int().min(1).max(4).optional(),
  maxDishPrice: num.int().optional(), openNow: bool.optional(), dish: text.optional(),
  diet: z.enum(DIETS).optional(), excludeAllergens: allergenList.optional(),
  minSpice: num.int().max(5).optional(), maxEtaMinutes: num.int().optional(),
});
const DishQuery = z.strictObject({
  ...paging, q: text.optional(), restaurantId: id.optional(), city: text.optional(), cuisine: text.optional(),
  vegetarian: bool.optional(), maxPrice: num.int().optional(), minRating: num.max(5).optional(),
  minSpice: num.int().max(5).optional(), maxSpice: num.int().max(5).optional(), maxEtaMinutes: num.int().optional(),
  openNow: bool.optional(), diet: z.enum(DIETS).optional(), excludeAllergens: allergenList.optional(),
});
const Credentials = { email: z.email().max(200), password: z.string().min(10).max(200) };

export function buildApp(ctx: Ctx, options: { logger?: boolean } = {}) {
  const app = Fastify({
    bodyLimit: 32 * 1024,
    logger: options.logger ? { redact: ['req.headers.authorization'] } : false,
  });

  app.setErrorHandler((error: Error & { statusCode?: number }, req, reply) => {
    if (error instanceof ZodError) {
      const details = error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
      return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: 'Invalid request', details } });
    }
    if (error instanceof AppError) {
      return reply.status(error.status).send({ error: { code: error.code, message: error.message, details: error.details } });
    }
    if (error.statusCode && error.statusCode < 500) {
      return reply.status(error.statusCode).send({ error: { code: 'BAD_REQUEST', message: error.message } });
    }
    req.log.error(error);
    return reply.status(500).send({ error: { code: 'INTERNAL', message: 'Something went wrong' } });
  });
  app.setNotFoundHandler((_req, reply) => reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Route not found' } }));
  app.addHook('onSend', async (_req, reply) => {
    reply.header('cache-control', 'no-store').header('x-content-type-options', 'nosniff');
  });

  // Fixed-window, per-instance limiter for the unauthenticated endpoints.
  const hits = new Map<string, { count: number; reset: number }>();
  const limited = async (req: FastifyRequest) => {
    const now = Date.now();
    if (hits.size > 10_000) hits.clear();
    const key = `${req.ip}:${req.routeOptions.url}`;
    const slot = hits.get(key);
    if (!slot || slot.reset <= now) hits.set(key, { count: 1, reset: now + 60_000 });
    else if (++slot.count > ctx.config.RATE_LIMIT_PER_MINUTE) {
      throw new AppError(429, 'RATE_LIMITED', 'Too many requests; try again shortly');
    }
  };

  async function caller(req: FastifyRequest, only?: TokenKind): Promise<Caller> {
    const [scheme, token] = (req.headers.authorization ?? '').split(' ');
    if (scheme?.toLowerCase() !== 'bearer' || !token) throw new AppError(401, 'UNAUTHORIZED', 'Bearer token required');
    const who = await auth.verifyToken(ctx, token);
    if (only && who.kind !== only) throw new AppError(403, 'FORBIDDEN', 'This action requires a signed-in web session');
    return who;
  }
  const userId = async (req: FastifyRequest) => (await caller(req)).userId;
  const created = (reply: FastifyReply, body: unknown) => reply.status(201).send(body);
  const param = (req: FastifyRequest, name: string) => id.parse((req.params as Record<string, string>)[name]);

  app.get('/healthz', async () => ({ ok: true }));
  app.get('/readyz', async () => {
    await ctx.db.$queryRaw`SELECT 1`;
    return { ok: true };
  });

  app.post('/api/auth/register', { preHandler: limited }, async (req, reply) => {
    const b = z.strictObject({ ...Credentials, profile: auth.RegistrationProfileInput }).parse(req.body);
    return created(reply, { token: await auth.register(ctx, b.email, b.password, b.profile) });
  });
  app.post('/api/auth/login', { preHandler: limited }, async (req) => {
    const b = z.strictObject(Credentials).parse(req.body);
    return { token: await auth.login(ctx, b.email, b.password) };
  });
  app.post('/api/auth/logout', async (req, reply) => {
    const who = await caller(req, 'session');
    await ctx.db.user.update({ where: { id: who.userId }, data: { tokenVersion: { increment: 1 } } });
    return reply.status(204).send();
  });
  if (ctx.config.EVAL_ENDPOINT_ENABLED) {
    app.post('/api/eval/token', { preHandler: limited }, async (req) => ({
      token: await auth.createEvalToken(ctx, auth.ProfileInput.parse(req.body)),
    }));
  }

  app.get('/api/auth/whoami', async (req) => caller(req));
  app.get('/api/me', async (req) => ctx.db.userProfile.findUniqueOrThrow({ where: { userId: await userId(req) } }));
  app.patch('/api/me', async (req) => {
    const who = await caller(req, 'session'); // tokens held by agents must not loosen safety settings
    const patch = z.strictObject({
      diet: z.enum(DIETS), allergens: z.array(z.enum(ALLERGENS)), city: text,
      budget: z.number().int().positive().nullable(), lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180), address: z.string().trim().min(5).max(300),
    }).partial().parse(req.body);
    return auth.updateProfile(ctx, who.userId, patch as Parameters<typeof auth.updateProfile>[2]);
  });
  app.post('/api/me/tokens', async (req, reply) => {
    const who = await caller(req, 'session');
    return created(reply, { token: await auth.issueToken(ctx, who.userId, 'mcp') });
  });
  app.get('/api/preferences', async (req) => preferences.listPreferences(ctx, await userId(req)));
  app.put('/api/preferences/usual', async (req) => {
    const owner = await userId(req);
    const input = Preference.parse(req.body);
    await preferences.savePreference(ctx, owner, input);
    const all = await preferences.listPreferences(ctx, owner);
    return all.items.find((item) => item.restaurant_id === input.restaurantId) ?? null;
  });
  app.delete('/api/preferences/usual/:restaurantId', async (req) =>
    preferences.forgetPreference(ctx, await userId(req), param(req, 'restaurantId')));

  app.get('/api/restaurants', async (req) => catalog.searchRestaurants(ctx, await userId(req), RestaurantQuery.parse(req.query)));
  app.get('/api/restaurants/:id', async (req) => catalog.getRestaurant(ctx, await userId(req), param(req, 'id')));
  app.get('/api/restaurants/:id/menu', async (req) => {
    const who = await userId(req);
    return catalog.getMenu(ctx, who, param(req, 'id'), DishQuery.parse({ limit: 100, ...(req.query as object) }));
  });
  app.get('/api/dishes', async (req) => catalog.searchDishes(ctx, await userId(req), DishQuery.parse(req.query)));

  app.get('/api/cart', async (req) => cart.getCart(ctx, await userId(req)));
  app.delete('/api/cart', async (req) => cart.clearCart(ctx, await userId(req)));
  app.put('/api/cart/constraints', async (req) => cart.addConstraints(ctx, await userId(req), Constraints.parse(req.body)));
  app.post('/api/cart/items', async (req) => {
    const who = await userId(req);
    const body = z.strictObject({ dishId: id, quantity, replaceCart: z.boolean().optional(), constraints: Constraints.optional() });
    return cart.addItem(ctx, who, body.parse(req.body));
  });
  app.patch('/api/cart/items/:dishId', async (req) => {
    const who = await userId(req);
    return cart.setQuantity(ctx, who, param(req, 'dishId'), z.strictObject({ quantity }).parse(req.body).quantity);
  });
  app.delete('/api/cart/items/:dishId', async (req) => cart.removeItem(ctx, await userId(req), param(req, 'dishId')));

  app.post('/api/orders/preview', async (req) => {
    const who = await caller(req);
    const body = z.strictObject({ constraints: Constraints.optional() }).parse(req.body ?? {});
    return orders.previewOrder(ctx, who, body.constraints);
  });
  app.post('/api/confirmations/:id/approve', async (req) => {
    const who = await caller(req, 'session');
    const body = z.strictObject({
      acknowledgeHighValue: z.boolean().default(false), approveBudgetOverride: z.boolean().default(false),
    }).parse(req.body ?? {});
    return orders.approveConfirmation(ctx, who.userId, param(req, 'id'), body);
  });
  app.post('/api/orders', async (req, reply) => {
    const who = await caller(req);
    const { confirmationId, ...ack } = z.strictObject({
      confirmationId: id, approveBudgetOverride: z.boolean().optional(), acknowledgedTotal: z.number().int().optional(),
    }).parse(req.body);
    return created(reply, await orders.placeOrder(ctx, who, confirmationId, ack));
  });
  app.get('/api/orders', async (req) => {
    const who = await userId(req);
    const q = z.strictObject(paging).parse(req.query);
    return orders.listOrders(ctx, who, q.limit, q.offset);
  });
  app.get('/api/orders/:id', async (req) => orders.getOrder(ctx, await userId(req), param(req, 'id')));
  app.get('/api/orders/:id/events', async (req, reply) => {
    const who = await caller(req);
    const orderId = param(req, 'id');
    const initial = await orders.getOrder(ctx, who.userId, orderId);
    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const send = (event: string, data: unknown) =>
      reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const terminal = (status: string) => status === 'DELIVERED' || status === 'CANCELLED';
    const seen = new Set(initial.timeline.map((item) => item.status));
    send('snapshot', {
      order_id: initial.orderId, status: initial.status, timeline: initial.timeline,
    });
    if (terminal(initial.status)) {
      reply.raw.end();
      return;
    }

    let closed = false;
    let timer: NodeJS.Timeout | undefined;
    const close = () => {
      closed = true;
      if (timer) clearTimeout(timer);
    };
    reply.raw.once('close', close);
    try {
      while (!closed) {
        await new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 1000);
          if (closed) { clearTimeout(timer); resolve(); }
        });
        if (closed) break;
        const current = await caller(req);
        if (current.userId !== who.userId) throw new AppError(401, 'UNAUTHORIZED', 'Order update authorization changed');
        const order = await orders.getOrder(ctx, who.userId, orderId);
        let changed = false;
        for (const item of order.timeline) {
          if (seen.has(item.status)) continue;
          seen.add(item.status);
          send('status', { order_id: order.orderId, status: item.status, at: item.at });
          changed = true;
        }
        if (!changed) reply.raw.write(': keepalive\n\n');
        if (terminal(order.status)) break;
      }
    } catch (error) {
      req.log.error(error);
      if (!closed) send('error', { message: 'Order updates are temporarily unavailable' });
    } finally {
      reply.raw.off('close', close);
      if (timer) clearTimeout(timer);
      if (!reply.raw.writableEnded) reply.raw.end();
    }
  });
  app.post('/api/orders/:id/cancel', async (req) => {
    const who = await userId(req);
    const body = z.strictObject({ reason: z.string().trim().max(300).optional() }).parse(req.body ?? {});
    return orders.cancelOrder(ctx, who, param(req, 'id'), body.reason);
  });

  return app;
}
