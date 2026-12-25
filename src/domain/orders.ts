import { createHash, randomBytes } from 'node:crypto';
import type { Caller, Ctx } from '../context.js';
import { withUserLock, type Tx } from '../db.js';
import { AppError, notFound } from '../errors.js';
import type { Order } from '../generated/prisma/client.js';
import { HIGH_VALUE_THRESHOLD } from '../guardrails/policy.js';
import {
  budgetStatus, cartViolations, emptyCart, hardViolations, limitsOf, loadCart, tightenLimits, toLines, type Constraints, type LoadedCart,
} from './cart.js';
import { travelMinutes } from './geo.js';
import { isAcceptingOrders } from './hours.js';
import { CANCELLABLE, reached, schedule } from './lifecycle.js';

/** Re-runs every rule and returns what would be ordered. Throws if it may not be ordered. */
function checkout(ctx: Ctx, loaded: LoadedCart, extra?: Constraints) {
  const { cart, profile } = loaded;
  const restaurant = cart.restaurant;
  if (!restaurant || !cart.items.length) throw new AppError(422, 'EMPTY_CART', 'Cart is empty');
  if (!isAcceptingOrders(restaurant, ctx.now())) {
    throw new AppError(422, 'RESTAURANT_CLOSED', `${restaurant.name} is closed (hours ${restaurant.openHours} IST)`);
  }
  const violations = hardViolations(cartViolations(loaded, extra));
  if (violations.length) {
    throw new AppError(422, 'GUARDRAIL_VIOLATION', violations.map((v) => v.detail).join('; '), violations);
  }
  const items = toLines(loaded);
  const subtotal = items.reduce((s, l) => s + l.lineTotal, 0);
  const snapshot = {
    restaurantId: restaurant.id,
    items,
    subtotal,
    total: subtotal,
    ...budgetStatus(loaded, extra),
    delivery: { city: profile.city, lat: profile.lat, lng: profile.lng, address: profile.address },
    prepMinutes: Math.max(...cart.items.map((i) => i.dish.prepMinutes)),
    travelMinutes: travelMinutes(restaurant, profile, ctx.config.TRAVEL_SPEED_KMH),
  };
  const hash = createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
  return { snapshot, hash };
}

export function previewOrder(ctx: Ctx, caller: Caller, constraints?: Constraints) {
  return withUserLock(ctx.db, caller.userId, async (tx) => {
    const loaded = await loadCart(tx, caller.userId);
    const { snapshot, hash } = checkout(ctx, loaded, constraints);
    if (constraints) await tightenLimits(tx, loaded, constraints);
    const now = ctx.now();
    await tx.orderConfirmation.updateMany({
      where: { userId: caller.userId, consumedAt: null, supersededAt: null },
      data: { supersededAt: now },
    });
    const confirmation = await tx.orderConfirmation.create({
      data: {
        id: randomBytes(32).toString('base64url'),
        userId: caller.userId, cartVersion: loaded.cart.version, snapshot, hash, total: snapshot.total,
        createdAt: now, expiresAt: new Date(now.getTime() + ctx.config.CONFIRMATION_TTL_SECONDS * 1000),
      },
    });
    return {
      confirmationId: confirmation.id,
      expiresAt: confirmation.expiresAt,
      ...snapshot,
      restaurantName: loaded.cart.restaurant!.name,
      etaMinutes: snapshot.prepMinutes + snapshot.travelMinutes,
      limits: limitsOf(loaded),
      approval: approvalFor(caller, snapshot),
    };
  });
}

interface Spend { total: number; budget: number | null; budgetExceededBy: number }
export interface Acknowledgement { approveBudgetOverride?: boolean; acknowledgedTotal?: number }

/**
 * `channel: web` means only a signed-in human can approve (agent host tokens).
 * `channel: request` means the authenticated caller confirms in the place request itself.
 */
function approvalFor(caller: Caller, s: Spend) {
  const highValue = s.total > HIGH_VALUE_THRESHOLD;
  return {
    required: caller.kind === 'agent' || highValue || s.budgetExceededBy > 0,
    highValue,
    total: s.total,
    budget: s.budget,
    budgetExceededBy: s.budgetExceededBy,
    channel: caller.kind === 'agent' ? ('web' as const) : ('request' as const),
  };
}

const acknowledges = (ack: Acknowledgement, s: Spend) =>
  ack.acknowledgedTotal === s.total && (s.budgetExceededBy === 0 || ack.approveBudgetOverride === true);

async function usableConfirmation(tx: Tx, userId: string, id: string) {
  const c = await tx.orderConfirmation.findFirst({ where: { id, userId }, include: { order: true } });
  if (!c) throw notFound('Confirmation');
  return c;
}

function assertLive(c: { supersededAt: Date | null; expiresAt: Date }, now: Date) {
  if (c.supersededAt) throw new AppError(409, 'CONFIRMATION_SUPERSEDED', 'A newer preview replaced this confirmation');
  if (now >= c.expiresAt) throw new AppError(410, 'CONFIRMATION_EXPIRED', 'Confirmation expired; preview the order again');
}

/** Records a human's approval. The route must only allow `session` tokens. */
export function approveConfirmation(
  ctx: Ctx, userId: string, id: string, ack: { acknowledgeHighValue: boolean; approveBudgetOverride: boolean },
) {
  return withUserLock(ctx.db, userId, async (tx) => {
    const c = await usableConfirmation(tx, userId, id);
    if (c.consumedAt) throw new AppError(409, 'CONFIRMATION_USED', 'This order was already placed');
    assertLive(c, ctx.now());
    if (c.total > HIGH_VALUE_THRESHOLD && !ack.acknowledgeHighValue) {
      throw new AppError(422, 'HIGH_VALUE_ACK_REQUIRED', `Acknowledge the ₹${c.total} total to approve`);
    }
    const { budgetExceededBy } = c.snapshot as unknown as Spend;
    if (budgetExceededBy > 0 && !ack.approveBudgetOverride) {
      throw new AppError(422, 'BUDGET_OVERRIDE_REQUIRED', `Approve spending ₹${budgetExceededBy} over budget`);
    }
    await tx.orderConfirmation.update({ where: { id }, data: { approvedAt: ctx.now() } });
    return { confirmationId: id, total: c.total, approved: true };
  });
}

export function placeOrder(ctx: Ctx, caller: Caller, confirmationId: string, ack: Acknowledgement = {}) {
  return withUserLock(ctx.db, caller.userId, async (tx) => {
    const c = await usableConfirmation(tx, caller.userId, confirmationId);
    // Single use. The order id lets a caller who lost the first response recover.
    if (c.order) {
      throw new AppError(409, 'CONFIRMATION_USED', 'This confirmation was already used', { orderId: c.order.id });
    }
    const now = ctx.now();
    assertLive(c, now);
    const stale = new AppError(409, 'CART_CHANGED', 'Cart, prices or delivery details changed; preview again');
    // Block catalog changes to the ordered rows until this transaction commits.
    await tx.$queryRaw`
      SELECT d.id FROM "CartItem" i
      JOIN "Cart" c ON c.id = i."cartId" JOIN "Dish" d ON d.id = i."dishId"
      JOIN "Restaurant" r ON r.id = d.restaurant_id
      WHERE c."userId" = ${caller.userId} FOR SHARE OF d, r`;
    const loaded = await loadCart(tx, caller.userId);
    if (loaded.cart.version !== c.cartVersion) throw stale;
    const { snapshot, hash } = checkout(ctx, loaded);
    if (hash !== c.hash) throw stale;

    const approval = approvalFor(caller, snapshot);
    const byRequest = approval.channel === 'request' && acknowledges(ack, snapshot);
    if (approval.required && !c.approvedAt && !byRequest) {
      throw new AppError(403, 'APPROVAL_REQUIRED', approval.channel === 'web'
        ? `The user must approve this ₹${c.total} order in the Twiggy web app`
        : `Ask the user to approve, then retry with acknowledgedTotal=${c.total}` +
          (approval.budgetExceededBy ? ` and approveBudgetOverride=true (₹${approval.budgetExceededBy} over budget)` : ''),
      approval);
    }

    const order = await tx.order.create({
      data: {
        userId: caller.userId, restaurantId: snapshot.restaurantId, confirmationId,
        subtotal: snapshot.subtotal, total: snapshot.total, budgetExceededBy: snapshot.budgetExceededBy,
        approvalMethod: !approval.required ? null : c.approvedAt ? 'web' : 'request',
        prepMinutes: snapshot.prepMinutes, travelMinutes: snapshot.travelMinutes, placedAt: now,
        items: { create: snapshot.items },
        events: { create: { status: 'PLACED', at: now } },
      },
    });
    const preferenceKey = `usual:${snapshot.restaurantId}`;
    const remembered = await tx.userPreference.findUnique({
      where: { userId_key: { userId: caller.userId, key: preferenceKey } },
      select: { source: true },
    });
    if (remembered?.source !== 'USER') {
      const items = snapshot.items.map((item) => ({ dishId: item.dishId, quantity: item.quantity }));
      await tx.userPreference.upsert({
        where: { userId_key: { userId: caller.userId, key: preferenceKey } },
        create: {
          userId: caller.userId, key: preferenceKey, restaurantId: snapshot.restaurantId,
          restaurantName: loaded.cart.restaurant!.name, items, source: 'ORDER', updatedAt: now,
        },
        update: { restaurantName: loaded.cart.restaurant!.name, items, source: 'ORDER', updatedAt: now },
      });
    }
    await tx.orderConfirmation.update({ where: { id: confirmationId }, data: { consumedAt: now } });
    await emptyCart(tx, caller.userId);
    return present(ctx, tx, order);
  });
}

/** Brings the stored status up to date with the clock, then returns the API shape. */
async function present(ctx: Ctx, tx: Tx, order: Order) {
  let status = order.status;
  if (status !== 'CANCELLED' && status !== 'DELIVERED') {
    const done = reached(order.placedAt, order.prepMinutes, order.travelMinutes, ctx.now(), ctx.config.SIM_SPEED);
    const latest = done.at(-1)?.status;
    if (latest && latest !== status) {
      await tx.orderEvent.createMany({ data: done.map((e) => ({ orderId: order.id, ...e })), skipDuplicates: true });
      await tx.order.update({ where: { id: order.id }, data: { status: latest } });
      status = latest;
    }
  }
  const [items, timeline] = [
    await tx.orderItem.findMany({
      where: { orderId: order.id }, orderBy: { dishId: 'asc' },
      select: { dishId: true, name: true, unitPrice: true, quantity: true, lineTotal: true },
    }),
    await tx.orderEvent.findMany({ where: { orderId: order.id }, orderBy: { at: 'asc' }, select: { status: true, at: true } }),
  ];
  const planned = schedule(order.placedAt, order.prepMinutes, order.travelMinutes, ctx.config.SIM_SPEED);
  return {
    orderId: order.id,
    restaurantId: order.restaurantId,
    status,
    items,
    subtotal: order.subtotal,
    total: order.total,
    budgetExceededBy: order.budgetExceededBy,
    etaMinutes: order.prepMinutes + order.travelMinutes,
    estimatedDeliveryAt: planned.at(-1)!.at,
    placedAt: order.placedAt,
    cancellable: CANCELLABLE.includes(status),
    timeline,
  };
}

async function ownOrder(tx: Tx, userId: string, orderId: string) {
  const order = await tx.order.findFirst({ where: { id: orderId, userId } });
  if (!order) throw notFound('Order');
  return order;
}

export const getOrder = (ctx: Ctx, userId: string, orderId: string) =>
  withUserLock(ctx.db, userId, async (tx) => present(ctx, tx, await ownOrder(tx, userId, orderId)));

/** Reconciles every active order through the same locked path used by order reads. */
export async function advanceActiveOrders(ctx: Ctx) {
  const active = await ctx.db.order.findMany({
    where: { status: { notIn: ['DELIVERED', 'CANCELLED'] } },
    select: { id: true, userId: true },
    orderBy: [{ placedAt: 'asc' }, { id: 'asc' }],
  });
  for (const order of active) await getOrder(ctx, order.userId, order.id);
}

export const listOrders = (ctx: Ctx, userId: string, limit: number, offset: number) =>
  withUserLock(ctx.db, userId, async (tx) => {
    const rows = await tx.order.findMany({
      where: { userId }, orderBy: [{ placedAt: 'desc' }, { id: 'desc' }], take: limit, skip: offset,
    });
    const items = [];
    for (const row of rows) items.push(await present(ctx, tx, row));
    return { total: await tx.order.count({ where: { userId } }), items };
  });

export const cancelOrder = (ctx: Ctx, userId: string, orderId: string, reason?: string) =>
  withUserLock(ctx.db, userId, async (tx) => {
    const current = await present(ctx, tx, await ownOrder(tx, userId, orderId));
    if (!current.cancellable) {
      throw new AppError(409, 'NOT_CANCELLABLE', `An order that is ${current.status} cannot be cancelled`);
    }
    await tx.orderEvent.create({ data: { orderId, status: 'CANCELLED', at: ctx.now() } });
    const order = await tx.order.update({ where: { id: orderId }, data: { status: 'CANCELLED', cancelReason: reason } });
    return present(ctx, tx, order);
  });
