import { z } from 'zod';
import type { SavedPreference } from './state.js';
import { redact } from './redact.js';

const PreferenceList = z.object({
  items: z.array(z.object({
    key: z.string(),
    restaurant_id: z.string(),
    restaurant_name: z.string(),
    items: z.array(z.object({ dish_id: z.string(), name: z.string(), quantity: z.number().int().positive() })),
    source: z.string(),
    updated_at: z.string().or(z.date()),
  })),
});
const Profile = z.object({
  diet: z.enum(['veg', 'jain', 'eggetarian', 'nonveg']),
  allergens: z.array(z.enum(['dairy', 'egg', 'gluten', 'peanut', 'shellfish', 'soy', 'tree_nut'])),
  city: z.string(),
  budget: z.number().int().positive().nullable(),
});

export function createPreferenceStore(commerceApiUrl: string) {
  async function request(token: string, path: string, init: RequestInit = {}) {
    const response = await fetch(new URL(path, commerceApiUrl), {
      ...init,
      headers: { authorization: `Bearer ${token}`, ...(init.body && { 'content-type': 'application/json' }), ...init.headers },
      signal: AbortSignal.timeout(8000),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(redact(`Commerce preference request failed (${response.status}): ${text.slice(0, 300)}`, [token]));
    return text ? JSON.parse(text) as unknown : undefined;
  }

  return {
    async loadProfile(token: string) {
      const parsed = Profile.safeParse(await request(token, '/api/me'));
      if (!parsed.success) throw new Error('Commerce returned an invalid account profile');
      return parsed.data;
    },
    async load(token: string): Promise<SavedPreference[]> {
      const parsed = PreferenceList.safeParse(await request(token, '/api/preferences'));
      if (!parsed.success) throw new Error('Commerce returned invalid saved preferences');
      return parsed.data.items.map((item) => ({
        ...item,
        updated_at: item.updated_at instanceof Date ? item.updated_at.toISOString() : item.updated_at,
      }));
    },
    async save(token: string, value: { restaurant_id: string; items: { dish_id: string; quantity: number }[] }) {
      await request(token, '/api/preferences/usual', {
        method: 'PUT',
        body: JSON.stringify({ restaurantId: value.restaurant_id, items: value.items.map((item) => ({ dishId: item.dish_id, quantity: item.quantity })) }),
      });
    },
    async forget(token: string, restaurantId: string) {
      await request(token, `/api/preferences/usual/${encodeURIComponent(restaurantId)}`, { method: 'DELETE' });
    },
  };
}
