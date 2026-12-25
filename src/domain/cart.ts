import type { Ctx } from '../context.js';
import { withUserLock, type Tx } from '../db.js';
import { AppError, notFound } from '../errors.js';
import {
  budgetViolations, dishViolations, mergeLimits, type Allergen, type Diet, type Violation,
} from '../guardrails/policy.js';
import { travelMinutes } from './geo.js';
import { isAcceptingOrders } from './hours.js';

export interface Constraints { budget?: number; diet?: Diet; excludeAllergens?: Allergen[] }
export const MAX_QUANTITY = 20;

export async function loadCart(tx: Tx, userId: string) {
  const profile = await tx.userProfile.findUniqueOrThrow({ where: { userId } });
  const cart = await tx.cart.findUniqueOrThrow({
    where: { userId },
    include: { restaurant: true, items: { include: { dish: true }, orderBy: { dishId: 'asc' } } },
  });
  return { profile, cart };
}
export type LoadedCart = Awaited<ReturnType<typeof loadCart>>;

export const limitsOf = ({ profile, cart }: LoadedCart, extra: Constraints = {}) =>
  mergeLimits(
    { diets: [profile.diet], allergens: profile.allergens, budget: profile.budget },
    { diets: cart.limitDiets, allergens: cart.limitAllergens, budget: cart.limitBudget },
    { diets: extra.diet ? [extra.diet] : [], allergens: extra.excludeAllergens ?? [], budget: extra.budget },
  );

/** Adds limits to the cart. They can never be loosened, only cleared with the whole cart. */
export async function tightenLimits(tx: Tx, loaded: LoadedCart, extra: Constraints) {
  const { cart } = loaded;
  const next = mergeLimits(
    { diets: cart.limitDiets, allergens: cart.limitAllergens, budget: cart.limitBudget },
    { diets: extra.diet ? [extra.diet] : [], allergens: extra.excludeAllergens, budget: extra.budget },
  );
  const data = { limitDiets: next.diets, limitAllergens: next.allergens, limitBudget: next.budget };
  await tx.cart.update({ where: { id: cart.id }, data });
  Object.assign(cart, data);
}

export function toLines({ cart }: LoadedCart) {
  return cart.items.map(({ dish, quantity }) => ({
    dishId: dish.id, name: dish.name, unitPrice: dish.price, quantity, lineTotal: dish.price * quantity,
  }));
}

/** Every rule the cart currently breaks, excluding opening hours. */
export function cartViolations(loaded: LoadedCart, extra: Constraints = {}): Violation[] {
  const limits = limitsOf(loaded, extra);
  const { cart, profile } = loaded;
  const total = toLines(loaded).reduce((s, l) => s + l.lineTotal, 0);
  const out = cart.items.flatMap((i) => dishViolations(i.dish, limits));
  out.push(...budgetViolations(total, limits));
  if (cart.restaurant && cart.restaurant.city !== profile.city) {
    out.push({ rule: 'city', detail: `${cart.restaurant.name} does not deliver to ${profile.city}` });
  }
  if (cart.restaurant && !cart.restaurant.isOpen) {
    out.push({ rule: 'closed', detail: `${cart.restaurant.name} is not taking orders` });
  }
  return out;
}

export function cartView(ctx: Ctx, loaded: LoadedCart) {
  const { cart, profile } = loaded;
  const lines = toLines(loaded);
  const subtotal = lines.reduce((s, l) => s + l.lineTotal, 0);
  const r = cart.restaurant;
  const prep = Math.max(0, ...cart.items.map((i) => i.dish.prepMinutes));
  const warnings = cartViolations(loaded);
  if (r?.isOpen && !isAcceptingOrders(r, ctx.now())) {
    warnings.push({ rule: 'closed', detail: `${r.name} is outside opening hours (${r.openHours} IST)` });
  }
  return {
    cartId: cart.id,
    version: cart.version,
    restaurantId: r?.id ?? null,
    restaurantName: r?.name ?? null,
    lines,
    subtotal,
    deliveryFee: 0, // the dataset defines no fees or taxes
    total: subtotal,
    etaMinutes: r ? prep + travelMinutes(r, profile, ctx.config.TRAVEL_SPEED_KMH) : null,
    limits: limitsOf(loaded),
    ...budgetStatus(loaded),
    warnings,
  };
}

/** Only the budget can be overridden, and only at checkout with explicit approval. */
export const hardViolations = (v: Violation[]) => v.filter((x) => x.rule !== 'budget');

export function budgetStatus(loaded: LoadedCart, extra: Constraints = {}) {
  const { budget } = limitsOf(loaded, extra);
  const total = toLines(loaded).reduce((s, l) => s + l.lineTotal, 0);
  return { budget, budgetExceededBy: budget === null ? 0 : Math.max(0, total - budget) };
}

const reject = (violations: Violation[]) =>
  new AppError(422, 'GUARDRAIL_VIOLATION', violations.map((v) => v.detail).join('; '), violations);

export const getCart = (ctx: Ctx, userId: string) =>
  ctx.db.$transaction(async (tx) => cartView(ctx, await loadCart(tx, userId)), { isolationLevel: 'RepeatableRead' });

async function finish(ctx: Ctx, tx: Tx, userId: string) {
  const loaded = await loadCart(tx, userId);
  const empty = loaded.cart.items.length === 0;
  await tx.cart.update({
    where: { userId },
    data: { version: { increment: 1 }, ...(empty && { restaurantId: null }) },
  });
  return cartView(ctx, await loadCart(tx, userId));
}

export function addItem(
  ctx: Ctx,
  userId: string,
  input: { dishId: string; quantity: number; replaceCart?: boolean; constraints?: Constraints },
) {
  return withUserLock(ctx.db, userId, async (tx) => {
    const loaded = await loadCart(tx, userId);
    const { cart } = loaded;
    const dish = await tx.dish.findUnique({ where: { id: input.dishId }, include: { restaurant: true } });
    if (!dish) throw notFound('Dish');

    const otherRestaurant = cart.restaurantId !== null && cart.restaurantId !== dish.restaurantId;
    if (otherRestaurant && !input.replaceCart) {
      throw new AppError(409, 'RESTAURANT_CONFLICT',
        `Cart has items from ${cart.restaurant?.name}. Set replaceCart to start a new cart.`);
    }
    if (input.replaceCart) {
      await tx.cartItem.deleteMany({ where: { cartId: cart.id } });
      cart.items = [];
    }
    const quantity = (cart.items.find((i) => i.dishId === dish.id)?.quantity ?? 0) + input.quantity;
    if (quantity > MAX_QUANTITY) {
      throw new AppError(422, 'QUANTITY_LIMIT', `At most ${MAX_QUANTITY} of one dish per order`);
    }

    // Validate the cart as it would be, before writing any line.
    const { restaurant, ...facts } = dish;
    cart.items = [...cart.items.filter((i) => i.dishId !== dish.id), { cartId: cart.id, dishId: dish.id, quantity, dish: facts }];
    cart.restaurant = restaurant;
    const violations = hardViolations(cartViolations(loaded, input.constraints));
    if (violations.length) throw reject(violations);

    if (input.constraints) await tightenLimits(tx, loaded, input.constraints);
    await tx.cartItem.upsert({
      where: { cartId_dishId: { cartId: cart.id, dishId: dish.id } },
      create: { cartId: cart.id, dishId: dish.id, quantity },
      update: { quantity },
    });
    await tx.cart.update({ where: { id: cart.id }, data: { restaurantId: dish.restaurantId } });
    return finish(ctx, tx, userId);
  });
}

export function setQuantity(ctx: Ctx, userId: string, dishId: string, quantity: number) {
  return withUserLock(ctx.db, userId, async (tx) => {
    const loaded = await loadCart(tx, userId);
    const item = loaded.cart.items.find((i) => i.dishId === dishId);
    if (!item) throw notFound('Cart item');
    // Reducing is always allowed so a non-compliant cart can be repaired.
    if (quantity > item.quantity) {
      item.quantity = quantity;
      const violations = hardViolations(cartViolations(loaded));
      if (violations.length) throw reject(violations);
    }
    await tx.cartItem.update({ where: { cartId_dishId: { cartId: loaded.cart.id, dishId } }, data: { quantity } });
    return finish(ctx, tx, userId);
  });
}

export function removeItem(ctx: Ctx, userId: string, dishId: string) {
  return withUserLock(ctx.db, userId, async (tx) => {
    const { cart } = await loadCart(tx, userId);
    const { count } = await tx.cartItem.deleteMany({ where: { cartId: cart.id, dishId } });
    if (!count) throw notFound('Cart item');
    return finish(ctx, tx, userId);
  });
}

export async function emptyCart(tx: Tx, userId: string) {
  const cart = await tx.cart.update({
    where: { userId },
    data: { restaurantId: null, limitBudget: null, limitDiets: [], limitAllergens: [], version: { increment: 1 } },
  });
  await tx.cartItem.deleteMany({ where: { cartId: cart.id } });
}

export const clearCart = (ctx: Ctx, userId: string) =>
  withUserLock(ctx.db, userId, async (tx) => {
    await emptyCart(tx, userId);
    return cartView(ctx, await loadCart(tx, userId));
  });

export const addConstraints = (ctx: Ctx, userId: string, extra: Constraints) =>
  withUserLock(ctx.db, userId, async (tx) => {
    const loaded = await loadCart(tx, userId);
    await tightenLimits(tx, loaded, extra);
    return cartView(ctx, loaded);
  });
