import { randomBytes } from 'node:crypto';
import type { McpConnection } from './mcp.js';
import type { Message, ToolSpec } from './model.js';
import type { Prefs } from './extract.js';
import type { CartT, PreviewT } from './schemas.js';

export interface ShownDish { n: number; dish_id: string; name: string; price: number; spice_level: number; veg_type: string; restaurant_id: string; restaurant_name: string }
export interface SavedPreference {
  key: string;
  restaurant_id: string;
  restaurant_name: string;
  items: { dish_id: string; name: string; quantity: number }[];
  source: string;
}

export type Pending =
  | { kind: 'place'; confirmationId: string; total: number; over: number; budget: number | null; highValue: boolean; preview: PreviewT }
  | { kind: 'cancel'; orderId: string };

export interface ConversationState {
  id: string;
  userId: string;
  token: string;
  conn?: McpConnection;
  tools?: ToolSpec[];
  messages: Message[];
  language: 'en' | 'hinglish';
  prefs: Prefs;
  accountPrefs: Prefs;
  unverified: string[];
  unverifiedAck: boolean;
  warnedOnTurn: number;
  seenRestaurants: Map<string, string>;
  seenDishes: Set<string>;
  safeDishes: Set<string>;
  shown: ShownDish[];
  preferences: SavedPreference[];
  profileLoaded: boolean;
  accountDiet: 'veg' | 'jain' | 'eggetarian' | 'nonveg' | null;
  city: string | null;
  cart: CartT | null;
  pending: Pending | null;
  lastOrderId: string | null;
  conflict: boolean;
  notes: string[];
  turn: number;
  placedThisTurn: boolean;
  busy: Promise<unknown>;
  lastActive: number;
}

export const newState = (userId: string, token: string): ConversationState => ({
  id: randomBytes(16).toString('base64url'), userId, token, messages: [], language: 'en',
  prefs: { diets: [], allergens: [] }, accountPrefs: { diets: [], allergens: [] },
  unverified: [], unverifiedAck: false, warnedOnTurn: -1,
  seenRestaurants: new Map(), seenDishes: new Set(), safeDishes: new Set(), shown: [],
  preferences: [], profileLoaded: false, accountDiet: null, city: null, cart: null, pending: null,
  lastOrderId: null, conflict: false, notes: [], turn: 0, placedThisTurn: false,
  busy: Promise.resolve(), lastActive: Date.now(),
});

/** In-memory. A restart loses conversations (not carts or orders, which live in Twiggy). */
export class ConversationStore {
  private map = new Map<string, ConversationState>();
  constructor(private ttlMs: number) {}
  create(userId: string, token: string) {
    this.sweep();
    const s = newState(userId, token);
    this.map.set(s.id, s);
    return s;
  }
  /** A conversation id only works for the user who owns it. */
  get(id: string, userId: string) {
    const s = this.map.get(id);
    return s && s.userId === userId ? s : undefined;
  }
  private sweep() {
    const now = Date.now();
    for (const [id, s] of this.map) {
      if (now - s.lastActive > this.ttlMs) { void s.conn?.close(); this.map.delete(id); }
    }
  }
}
