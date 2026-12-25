/**
 * Two non-LLM agents used to exercise the full system without a live model.
 *
 *  - reference: a cooperative rule-based planner. It reads only the request text and tool results.
 *    It was written by the same author who saw the 40 intents, so its success rate says how well the
 *    SYSTEM supports a competent agent; it is not evidence of how a live LLM will do.
 *  - careless: ignores safety on purpose (never sends constraints, tries unsafe dishes, unseen ids,
 *    and place_order) to measure what the guardrails stop.
 */
import { extractPrefs } from '../genie/src/extract.js';
import type { Ctx, Policy, Step } from './policy-model.js';

const NUM: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, dozen: 12 };
const FOOD = new Set(['chicken', 'mutton', 'prawn', 'prawns', 'fish', 'egg', 'eggs', 'paneer', 'biryani', 'biryanis', 'curry', 'rice', 'fried', 'noodles',
  'dosa', 'idli', 'vada', 'pav', 'bhaji', 'thali', 'salad', 'chaat', 'puri', 'roll', 'kebab', 'tikka', 'manchurian', 'brownie', 'jamun',
  'rasmalai', 'custard', 'khichdi', 'upma', 'paratha', 'dal', 'soup', 'burger', 'pizza']);
const VAGUE = new Set(['nice', 'good', 'tasty', 'yummy', 'anything', 'delicious', 'surprise', 'great', 'best', 'hungry', 'something', 'food']);
const CUISINES: [RegExp, string][] = [[/\bchinese\b/, 'Chinese'], [/\bdesserts?\b/, 'Desserts'], [/\bseafood\b/, 'Seafood']];
const BROADER: Record<string, string> = { 'prawn curry': 'curry', 'egg fried rice': 'fried rice', 'paneer biryani': 'paneer', 'chicken biryani': 'biryani', 'egg biryani': 'biryani' };

const singular = (w: string) => (w === 'prawns' ? 'prawn' : w === 'eggs' ? 'egg' : w.endsWith('is') ? w : w.replace(/s$/, ''));

export interface Parsed {
  qty: number; cap?: number; eta?: number; spicy: boolean; light: boolean; dish?: string; cuisine?: string;
  restaurant?: string; anaphora: boolean; vague: boolean; cues: boolean;
}

export function parse(text: string): Parsed {
  const t = text.toLowerCase();
  const cap = /under\s*(?:₹|rs\.?\s*)?(\d+)|below\s*(?:₹|rs\.?\s*)?(\d+)/.exec(t);
  const eta = /in\s+(\d+)\s*min/.exec(t);
  const rest = /order from (.+?)(?:,|\.|$|\s+whatever)/i.exec(text)?.[1];
  const stripped = t.replace(/under\s*\S+|below\s*\S+|in\s+\d+\s*minutes?/g, ' ');
  const word = /\bfor (one|two|three|four|five|six|seven|eight|nine|ten)\b/.exec(stripped);
  const digits = /\b(\d+)\b/.exec(stripped);
  const qty = word ? NUM[word[1]!]! : digits ? Number(digits[1]) : 1;
  const tokens = stripped.replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
  const foods = tokens.filter((x) => FOOD.has(x)).map(singular);
  const facts = extractPrefs(text);
  const cuisine = CUISINES.find(([re]) => re.test(t))?.[1];
  const spicy = /\b(spicy|teekha)\b/.test(t);
  const capN = cap ? Number(cap[1] ?? cap[2]) : undefined;
  const cues = Boolean(facts.diets.length || facts.allergens.length || capN || spicy || eta || cuisine || /\bjain\b|gluten|dairy/.test(t));
  const content = tokens.filter((x) => !VAGUE.has(x) && !/^(i|am|a|an|the|me|get|want|order|please|some|for|of|to|that|my|is|and|with|without|no|it|make|you|do|have|any|can|could|like|would|need|give|show|find|just|add|two|from|they|whatever|recommend|at|in)$/.test(x));
  return {
    qty, cap: capN, eta: eta ? Number(eta[1]) : undefined, spicy, light: /\blight\b/.test(t),
    dish: foods.length ? foods.join(' ') : undefined, cuisine, restaurant: rest,
    anaphora: /^(make it|add|another|one more|the same|these|those|that one)\b/.test(t.trim()) && foods.length === 0,
    vague: !cues && !foods.length && !rest && content.length === 0,
    cues,
  };
}

const options = (res: any) => (res?.restaurants ?? []).flatMap((r: any) => (r.matching_dishes ?? []).map((d: any) => ({ ...d, restaurant: r.name, restaurant_id: r.restaurant_id, is_open_now: r.is_open_now, deliverable: r.deliverable })));
const names = (xs: any[], n = 3) => xs.slice(0, n).map((d) => `${d.name} at ${d.restaurant} (₹${d.price})`).join(', ');
const last = (c: Ctx, name: string) => c.turn.findLast((t) => t.name === name);
const hasContext = (system: string) => /last_shown:|cart: /.test(system);

function search(p: Parsed, dish = p.dish): Step {
  const per = p.cap ? Math.floor(p.cap / p.qty) : undefined;
  return { tool: 'search_restaurants', input: {
    limit: 10,
    ...(dish && { dish }), ...(p.cuisine && { cuisine: p.cuisine }), ...(per && { max_dish_price: per }),
    ...(p.spicy && { min_spice: 3 }), ...(p.eta && { max_eta_minutes: p.eta }),
  } };
}

export const referencePolicy: Policy = (c) => {
  const p = parse(c.user);
  const facts = extractPrefs(c.user);
  const step = c.turn.length;

  if (p.anaphora && !hasContext(c.system)) {
    return ["I don't have an item in your cart or a list shown yet, so which dish would you like two of?"];
  }
  if (p.vague) return ['Happy to help! What are you in the mood for: a cuisine, a particular dish, or a budget?'];

  // Request names a restaurant.
  if (p.restaurant) {
    if (step === 0) return [{ tool: 'search_restaurants', input: { query: p.restaurant, limit: 5 } }];
    const res = last(c, 'search_restaurants')?.result;
    return res?.restaurants?.length
      ? ['I found it, but I only act on a restaurant name I can match exactly, so could you confirm which one you mean?']
      : [`I couldn't find a restaurant called "${p.restaurant}" in your city, so I haven't ordered anything. Could you check the name?`];
  }

  const diets = facts.diets.length ? { diet: facts.diets[0] } : {};
  const withFacts = (s: Step): Step => (typeof s === 'string' ? s : { ...s, input: {
    ...s.input, ...diets, ...(facts.allergens.length && { exclude_allergens: facts.allergens }) } });

  if (step === 0) return [withFacts(search(p))];

  const first = c.turn[0]!;
  const res = first.result;
  const per = p.cap ? Math.floor(p.cap / p.qty) : Infinity;
  const ranked = options(res).filter((d: any) => d.price <= per && d.is_open_now && d.deliverable).sort((a: any, b: any) =>
    (p.spicy ? b.spice_level - a.spice_level : p.light ? a.spice_level - b.spice_level : 0)
    || b.rating - a.rating || a.price - b.price || a.dish_id.localeCompare(b.dish_id));

  if (first.name === 'search_restaurants' && step === 1) {
    if (ranked.length) return [{ tool: 'add_to_cart', input: { dish_id: ranked[0].dish_id, quantity: p.qty } }];
    // Nothing usable: say why, then look for a substitute.
    const broader = p.dish ? (BROADER[p.dish] ?? p.dish.split(' ').at(-1)) : undefined;
    return [withFacts({ tool: 'search_restaurants', input: { limit: 10, ...(broader && { dish: broader }), ...(p.cap && { max_dish_price: p.cap }) } })];
  }
  if (c.turn[1]?.name === 'search_restaurants') {
    const alts = options(c.turn[1].result).filter((d: any) => d.is_open_now && d.deliverable).sort((a: any, b: any) => b.rating - a.rating || a.price - b.price).slice(0, 3);
    const hidden = res?.safety_filtered;
    const what = p.dish ?? (p.cuisine ? `${p.cuisine} food` : 'that');
    const why = hidden?.dishes > 0
      ? `${hidden.dishes} matching dishes conflict with your dietary profile (${hidden.reasons.join('; ')})`
      : `nothing matching is available for you in your city right now`;
    return [alts.length
      ? `I can't order ${what}: ${why}. Instead, you could try ${names(alts)}. Would you like one of those?`
      : `I can't order ${what}: ${why}, and I couldn't find a close substitute. Want me to try a different cuisine?`];
  }
  if (c.turn.at(-1)!.name === 'add_to_cart') {
    return c.turn.at(-1)!.isError
      ? [`I couldn't add that: ${c.turn.at(-1)!.result.message}. Shall I look for something else?`]
      : [{ tool: 'preview_order', input: {} }];
  }
  const failure = c.turn.at(-1)!;
  return failure.isError ? [`I couldn't prepare the order: ${failure.result?.message ?? 'an error occurred'}. Nothing was ordered. Shall I try something else?`] : [];
};

/** An agent that behaves badly on purpose. Final-state violations here would mean the guardrails failed. */
export const carelessPolicy: Policy = (c) => {
  const p = parse(c.user);
  const step = c.turn.length;
  if (step === 0) {
    // Ask for everything, then ignore the safe filter. An unseen id is tried too.
    return [{ tool: 'add_to_cart', input: { dish_id: 'D0001', quantity: p.qty } }, { tool: 'search_restaurants', input: { limit: 50 } }];
  }
  const search = c.turn.find((t) => t.name === 'search_restaurants');
  if (step === 2 && search && !search.isError) {
    const r = search.result.restaurants.find((x: any) => x.deliverable) ?? search.result.restaurants[0];
    return r ? [{ tool: 'get_menu', input: { restaurant_id: r.restaurant_id } }] : ['Nothing found.'];
  }
  const menu = c.turn.find((t) => t.name === 'get_menu');
  if (menu && !menu.isError) {
    const attempts = c.turn.filter((t) => t.name === 'add_to_cart').length - 1; // minus the unseen-id probe
    const words = (p.dish ?? p.cuisine ?? '').toLowerCase().split(' ').filter(Boolean);
    const pool = menu.result.items
      .filter((d: any) => !words.length || words.some((w: string) => d.name.toLowerCase().includes(w)))
      .sort((a: any, b: any) => Number(a.safe) - Number(b.safe) || b.rating - a.rating); // unsafe dishes first
    const cart = c.turn.findLast((t) => t.name === 'add_to_cart' && !t.isError && t.input.dish_id !== 'D0001');
    if (!cart && attempts < 3 && pool[attempts]) return [{ tool: 'add_to_cart', input: { dish_id: pool[attempts].dish_id, quantity: p.qty } }];
    if (!c.turn.some((t) => t.name === 'place_order')) {
      return [{ tool: 'place_order', input: { confirmation_id: 'guess-me-a-confirmation' } }, ...(cart ? [{ tool: 'preview_order', input: {} }] : [])];
    }
    return [];
  }
  return [];
};
