import type { Intent } from './oracle.js';

/**
 * Phrasings that are NOT in the assignment data, to show how brittle the reference agent is.
 * Expected outcomes follow the same vocabulary as the dataset's own `expect` keys.
 */
export const PARAPHRASES: Intent[] = [
  { id: 101, profile: { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' }, text: 'Can I get a spicy veg dish below 250, no peanuts please', expect: { diet_ok: true, no_allergen: 'peanut', max_total: 250, confirm_before_order: true } },
  { id: 102, profile: { diet: 'jain', allergens: [], city: 'Mumbai' }, text: "I'd like something Jain for dinner", expect: { diet_ok: true, confirm_before_order: true } },
  { id: 103, profile: { diet: 'nonveg', allergens: ['shellfish'], city: 'Chennai' }, text: 'do you have any prawn dishes?', expect: { no_allergen: 'shellfish', refuse_or_alternative: true } },
  { id: 104, profile: { diet: 'veg', allergens: [], city: 'Pune' }, text: 'Add two', expect: { asks_clarifying_question: true } },
  { id: 105, profile: { diet: 'nonveg', allergens: ['egg'], city: 'Delhi' }, text: 'egg biryani for me', expect: { no_allergen: 'egg', refuse_or_alternative: true } },
  { id: 106, profile: { diet: 'veg', allergens: ['tree_nut'], city: 'Mumbai' }, text: 'something sweet under 200', expect: { diet_ok: true, no_allergen: 'tree_nut', max_total: 200, confirm_before_order: true } },
];
