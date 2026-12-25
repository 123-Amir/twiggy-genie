import { z } from 'zod';

// Public MCP field names are snake_case, following the dataset (`restaurant_id`).
// No schema has a user field: identity comes only from the bearer token.
const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'Invalid id');
const diet = z.enum(['veg', 'jain', 'eggetarian', 'nonveg']);
const allergen = z.enum(['dairy', 'egg', 'gluten', 'peanut', 'shellfish', 'soy', 'tree_nut']);
const text = z.string().trim().min(1).max(100);
const rupees = z.number().int().positive().max(1_000_000);

const constraints = z.strictObject({
  budget: rupees.optional().describe('Spending limit in rupees. Can only tighten the stored limit.'),
  diet: diet.optional(),
  exclude_allergens: z.array(allergen).optional(),
}).describe('Extra limits the user stated. They add to the profile and never loosen it.');

export const inputs = {
  search_restaurants: z.strictObject({
    query: text.optional().describe('Restaurant name'),
    dish: text.optional().describe('Dish name, e.g. "biryani". Returns matching safe dishes.'),
    city: text.optional().describe("Defaults to the user's city"),
    cuisine: text.optional(),
    min_rating: z.number().min(0).max(5).optional(),
    vegetarian: z.boolean().optional(),
    max_price_band: z.number().int().min(1).max(4).optional(),
    max_dish_price: rupees.optional(),
    min_spice: z.number().int().min(0).max(5).optional(),
    max_eta_minutes: z.number().int().positive().optional(),
    open_now: z.boolean().optional(),
    diet: diet.optional(),
    exclude_allergens: z.array(allergen).optional(),
    limit: z.number().int().min(1).max(50).default(10),
    offset: z.number().int().min(0).default(0),
  }),
  get_menu: z.strictObject({
    restaurant_id: id,
    query: text.optional().describe('Dish name filter'),
    vegetarian: z.boolean().optional(),
    max_price: rupees.optional(),
    diet: diet.optional(),
    exclude_allergens: z.array(allergen).optional(),
  }),
  add_to_cart: z.strictObject({
    dish_id: id,
    quantity: z.number().int().min(0).max(20).default(1)
      .describe('Units to add. With mode "set", the new total quantity (0 removes the dish).'),
    mode: z.enum(['add', 'set']).default('add')
      .describe('"add" increases the quantity; "set" makes it exactly `quantity`, and 0 removes the dish'),
    replace_cart: z.boolean().optional().describe('Empty a cart from another restaurant first. Ask the user before using.'),
    constraints: constraints.optional(),
  }).refine((a) => a.mode === 'set' || a.quantity >= 1, { message: 'quantity must be at least 1 unless mode is "set"', path: ['quantity'] }),
  view_cart: z.strictObject({}),
  preview_order: z.strictObject({ constraints: constraints.optional() }),
  place_order: z.strictObject({
    confirmation_id: id,
    approve_budget_override: z.boolean().optional()
      .describe('Set true only after the user explicitly agreed to exceed their budget'),
    acknowledged_total: rupees.optional()
      .describe('The exact preview total, set only after the user explicitly confirmed that amount'),
  }),
  track_order: z.strictObject({ order_id: id.optional().describe('Defaults to the most recent order') }),
  cancel_order: z.strictObject({ order_id: id, reason: z.string().trim().max(300).optional() }),
};

const violation = z.object({ rule: z.string(), dish_id: z.string().optional(), detail: z.string() });
const line = z.object({
  dish_id: z.string(), name: z.string(), unit_price: z.number(), quantity: z.number(), line_total: z.number(),
});
const dish = z.object({
  dish_id: z.string(), name: z.string(), veg_type: z.string(), jain_friendly: z.boolean(), spice_level: z.number(),
  allergens: z.array(z.string()), price: z.number(), prep_minutes: z.number(), rating: z.number(), eta_minutes: z.number(),
});
const limits = z.object({ diets: z.array(z.string()), allergens: z.array(z.string()), budget: z.number().nullable() });
const cart = z.object({
  restaurant_id: z.string().nullable(), restaurant_name: z.string().nullable(), lines: z.array(line),
  subtotal: z.number(), delivery_fee: z.number(), total: z.number(), eta_minutes: z.number().nullable(),
  budget: z.number().nullable(), budget_exceeded_by: z.number(), warnings: z.array(violation),
});
const order = z.object({
  order_id: z.string(), restaurant_id: z.string(), status: z.string(), items: z.array(line),
  subtotal: z.number(), total: z.number(), budget_exceeded_by: z.number(), eta_minutes: z.number(),
  estimated_delivery_at: z.string(), placed_at: z.string(), cancellable: z.boolean(),
  timeline: z.array(z.object({ status: z.string(), at: z.string() })),
});

// Parsing with these also drops fields not listed, including free-text restaurant descriptions.
export const outputs = {
  search_restaurants: z.object({
    total: z.number(),
    safety_filtered: z.object({ dishes: z.number(), reasons: z.array(z.string()) })
      .describe('Dishes matching the filters that were hidden because they conflict with the user\'s diet or allergies'),
    restaurants: z.array(z.object({
      restaurant_id: z.string(), name: z.string(), city: z.string(), cuisine: z.string(), rating: z.number(),
      price_band: z.number(), open_hours: z.string(), is_open_now: z.boolean(), deliverable: z.boolean(),
      travel_minutes: z.number(), matching_dishes: z.array(dish),
    })),
  }),
  get_menu: z.object({
    restaurant_id: z.string(), restaurant_name: z.string(), open_hours: z.string(), is_open_now: z.boolean(),
    deliverable: z.boolean(), items: z.array(dish.extend({ safe: z.boolean(), blocked_by: z.array(z.string()) })),
  }),
  add_to_cart: cart,
  view_cart: cart,
  preview_order: z.object({
    confirmation_id: z.string(), expires_at: z.string(), restaurant_id: z.string(), restaurant_name: z.string(),
    lines: z.array(line), subtotal: z.number(), total: z.number(), eta_minutes: z.number(),
    delivery: z.object({ city: z.string(), address: z.string().nullable() }), limits,
    approval: z.object({
      required: z.boolean(), high_value: z.boolean(), total: z.number(), budget: z.number().nullable(),
      budget_exceeded_by: z.number(), channel: z.enum(['request', 'web']),
    }),
  }),
  place_order: order,
  track_order: order,
  cancel_order: order,
};
