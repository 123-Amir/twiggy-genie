/**
 * Deterministic safety rules. Pure functions: no I/O, no model input trusted.
 * Limits can only be combined so that the result is at least as strict as each input.
 */
export const DIETS = ['veg', 'jain', 'eggetarian', 'nonveg'] as const;
export type Diet = (typeof DIETS)[number];

export const ALLERGENS = ['dairy', 'egg', 'gluten', 'peanut', 'shellfish', 'soy', 'tree_nut'] as const;
export type Allergen = (typeof ALLERGENS)[number];

/** Spellings seen in menus map onto the dataset vocabulary. Anything else is unverifiable. */
const SYNONYMS: Record<string, Allergen> = {
  peanuts: 'peanut', groundnut: 'peanut', groundnuts: 'peanut',
  milk: 'dairy', lactose: 'dairy', cheese: 'dairy', butter: 'dairy', ghee: 'dairy', paneer: 'dairy', curd: 'dairy',
  wheat: 'gluten', eggs: 'egg', soya: 'soy', soybean: 'soy', soybeans: 'soy',
  tree_nuts: 'tree_nut', treenut: 'tree_nut', cashew: 'tree_nut', almond: 'tree_nut',
  walnut: 'tree_nut', pistachio: 'tree_nut', shrimp: 'shellfish', prawn: 'shellfish', prawns: 'shellfish',
  crab: 'shellfish', lobster: 'shellfish',
};

export function normalizeAllergen(tag: string): Allergen | null {
  const t = tag.trim().toLowerCase().replace(/[\s-]+/g, '_');
  return (ALLERGENS as readonly string[]).includes(t) ? (t as Allergen) : (SYNONYMS[t] ?? null);
}

export interface Limits {
  /** Every listed diet must be satisfied. */
  diets: Diet[];
  allergens: string[];
  /** Maximum order total in rupees. */
  budget: number | null;
}

export interface DishFacts {
  id: string;
  name: string;
  vegType: 'veg' | 'egg' | 'nonveg';
  jainFriendly: boolean;
  /** `null` means the data does not say. That is never treated as "no allergens". */
  allergens: string[] | null;
}

export interface Violation {
  rule: 'diet' | 'allergen' | 'unknown_data' | 'budget' | 'city' | 'closed';
  dishId?: string;
  detail: string;
}

export function dietAllows(diet: Diet, dish: Pick<DishFacts, 'vegType' | 'jainFriendly'>): boolean {
  switch (diet) {
    case 'jain':
      return dish.vegType === 'veg' && dish.jainFriendly;
    case 'veg':
      return dish.vegType === 'veg';
    case 'eggetarian':
      return dish.vegType !== 'nonveg';
    case 'nonveg':
      return true;
    default:
      return false; // unknown diet denies
  }
}

export function dishViolations(dish: DishFacts, limits: Limits): Violation[] {
  const out: Violation[] = [];
  for (const diet of limits.diets) {
    if (!dietAllows(diet, dish)) {
      out.push({ rule: 'diet', dishId: dish.id, detail: `${dish.name} is not suitable for a ${diet} diet` });
    }
  }
  if (!limits.allergens.length) return out;
  // Fail closed: missing data, or a tag we cannot map, blocks the dish for anyone with an allergy.
  const tags = dish.allergens?.map((t) => ({ raw: t, norm: normalizeAllergen(t) })) ?? null;
  if (tags === null || tags.some((t) => t.norm === null)) {
    out.push({ rule: 'unknown_data', dishId: dish.id, detail: `${dish.name} has allergen information that cannot be verified` });
    return out;
  }
  const hits = [...new Set(tags.map((t) => t.norm!).filter((a) => limits.allergens.includes(a)))];
  if (hits.length) {
    out.push({ rule: 'allergen', dishId: dish.id, detail: `${dish.name} contains ${hits.join(', ')}` });
  }
  return out;
}

/** Short, dish-independent reasons a dish is filtered for these limits, e.g. "allergen: shellfish". */
export function unsafeReasons(dish: DishFacts, limits: Limits): string[] {
  return dishViolations(dish, limits).map((v) => {
    if (v.rule === 'diet') return `diet: ${limits.diets.filter((d) => !dietAllows(d, dish)).join(', ')}`;
    if (v.rule === 'allergen') {
      const hits = (dish.allergens ?? []).map((a) => normalizeAllergen(a)).filter((a): a is Allergen => a !== null && limits.allergens.includes(a));
      return `allergen: ${[...new Set(hits)].join(', ')}`;
    }
    return 'allergen data unverifiable';
  });
}

export function budgetViolations(total: number, limits: Limits): Violation[] {
  return limits.budget !== null && total > limits.budget
    ? [{ rule: 'budget', detail: `Total ₹${total} exceeds the budget of ₹${limits.budget}` }]
    : [];
}

export function mergeLimits(...parts: Partial<Limits>[]): Limits {
  const budgets = parts.map((p) => p.budget).filter((b): b is number => typeof b === 'number');
  return {
    // `nonveg` restricts nothing, so it is never stored as a limit.
    diets: [...new Set(parts.flatMap((p) => p.diets ?? []))].filter((d) => d !== 'nonveg').sort(),
    allergens: [...new Set(parts.flatMap((p) => p.allergens ?? []))].sort(),
    budget: budgets.length ? Math.min(...budgets) : null,
  };
}

/** Totals strictly above this need explicit human approval. */
export const HIGH_VALUE_THRESHOLD = 2000;
