import { z } from 'zod';

// What the agent relies on from MCP results. Parsing happens on every response, so a malformed
// or unexpected reply becomes a handled error rather than something the model improvises around.
const line = z.object({ dish_id: z.string(), name: z.string(), unit_price: z.number(), quantity: z.number(), line_total: z.number() });
const dish = z.object({
  dish_id: z.string(), name: z.string(), price: z.number(), spice_level: z.number(), veg_type: z.string(),
  eta_minutes: z.number(), allergens: z.array(z.string()),
});

export const Cart = z.object({
  restaurant_id: z.string().nullable(), restaurant_name: z.string().nullable(), lines: z.array(line),
  subtotal: z.number(), total: z.number(), eta_minutes: z.number().nullable(), budget: z.number().nullable(),
  budget_exceeded_by: z.number(), warnings: z.array(z.object({ rule: z.string(), detail: z.string() })),
});
export const Search = z.object({
  total: z.number(),
  safety_filtered: z.object({ dishes: z.number(), reasons: z.array(z.string()) }),
  restaurants: z.array(z.object({
    restaurant_id: z.string(), name: z.string(), cuisine: z.string(), is_open_now: z.boolean(), deliverable: z.boolean(),
    travel_minutes: z.number(), matching_dishes: z.array(dish),
  })),
});
export const Menu = z.object({
  restaurant_id: z.string(), restaurant_name: z.string(), is_open_now: z.boolean(),
  items: z.array(dish.extend({ safe: z.boolean(), blocked_by: z.array(z.string()) })),
});
export const Preview = z.object({
  confirmation_id: z.string(), expires_at: z.string(), restaurant_name: z.string(), lines: z.array(line),
  total: z.number(), eta_minutes: z.number(),
  approval: z.object({
    required: z.boolean(), high_value: z.boolean(), budget: z.number().nullable(),
    budget_exceeded_by: z.number(), channel: z.enum(['request', 'web']),
  }),
});
export const Order = z.object({
  order_id: z.string(), status: z.string(), items: z.array(line), total: z.number(), eta_minutes: z.number(),
  estimated_delivery_at: z.string(), cancellable: z.boolean(),
});
export type CartT = z.infer<typeof Cart>;
export type PreviewT = z.infer<typeof Preview>;
export type OrderT = z.infer<typeof Order>;
