/**
 * Deterministic reading of the user's own words. These functions never see model output,
 * so safety limits and order confirmation do not depend on the model understanding anything.
 */
export type Diet = 'veg' | 'jain' | 'eggetarian';
export const ALLERGEN_VOCAB = ['dairy', 'egg', 'gluten', 'peanut', 'shellfish', 'soy', 'tree_nut'] as const;
export type Allergen = (typeof ALLERGEN_VOCAB)[number];

export interface Prefs { diets: Diet[]; allergens: Allergen[]; budget?: number }
export interface Extracted extends Prefs {
  /** Allergies the menu data cannot verify (sesame, mushrooms...). */
  unverified: string[];
  veganAssumed: boolean;
}

const ALLERGEN_WORDS: [Allergen[], RegExp][] = [
  [['peanut'], /\b(peanuts?|groundnuts?|moongfali|mungfali|mungphali)\b/],
  [['tree_nut'], /\b(tree ?nuts?|cashews?|almonds?|walnuts?|pistachios?|kaju|badam|akhrot|pista|hazelnuts?)\b/],
  [['peanut', 'tree_nut'], /\b(nuts?|nut-free)\b/], // "nuts" is ambiguous, so both are excluded
  [['dairy'], /\b(dairy|milk|lactose|doodh|cheese|curd|dahi|ghee|paneer)\b/],
  [['gluten'], /\b(gluten|wheat|gehu|gehun|maida)\b/],
  [['egg'], /\b(eggs?|anda|ande)\b/],
  [['soy'], /\b(soy|soya|soybeans?)\b/],
  [['shellfish'], /\b(shellfish|prawns?|shrimps?|crabs?|lobsters?|jhinga)\b/],
];
const ALLERGY_CLAUSE = /(allerg|intoleran|can'?t (eat|have)|cannot (eat|have)|nahi (kha|khata|khati|kha sakta|kha sakti)|\b(no|without|avoid|skip|hold the)\b|-free\b|\bfree\b|se bachna)/;
const NEGATED_ALLERGY = /\b(not|no|nahi|nahin|n't|zero)\s+(a\s+|any\s+|known\s+)?allerg/;
const GENERIC_WORDS = new Set(['any', 'all', 'food', 'foods', 'anything', 'things', 'the', 'a', 'an', 'of', 'to', 'in', 'from', 'my', 'is', 'are', 'hai', 'hain', 'mujhe', 'mujhko', 'se', 'ki', 'ka', 'ko', 'bhi', 'very', 'severe', 'bad', 'badly', 'really', 'also', 'too', 'please']);

const clauses = (t: string) => t.split(/[.;!?\n]|,|\bbut\b|\bbut\b|\blekin\b|\bpar\b/).map((c) => c.trim()).filter(Boolean);
const lower = (t: string) => t.toLowerCase().replace(/[‘’]/g, "'");

export function extractPrefs(raw: string): Extracted {
  const text = lower(raw);
  const out: Extracted = { diets: [], allergens: [], unverified: [], veganAssumed: false };

  // Diets. "non veg" is removed first so it can never read as "veg".
  const noNonVeg = text.replace(/\bnon[\s-]?veg(etarian)?\b/g, ' ');
  const negatedVeg = /\b(not|nahi|nahin|n't)\s+(a\s+)?(pure\s+)?(veg|vegetarian)\b/.test(noNonVeg);
  if (/\bjain\b/.test(noNonVeg)) out.diets.push('jain');
  if (/\beggetarian\b/.test(noNonVeg)) out.diets.push('eggetarian');
  if (!negatedVeg && /\b(vegetarian|veggie|pure veg|shakahari|veg only|only veg|veg hoon|(i am|i'm|im) (a )?veg)\b/.test(noNonVeg)) out.diets.push('veg');
  if (/\bvegan\b/.test(noNonVeg)) {
    // The dataset has no vegan flag, so the nearest enforceable restriction is used and the user is told.
    out.diets.push('veg');
    out.allergens.push('dairy', 'egg');
    out.veganAssumed = true;
  }

  // Allergies and exclusions, one clause at a time.
  for (const clause of clauses(text)) {
    if (!ALLERGY_CLAUSE.test(clause) || NEGATED_ALLERGY.test(clause)) continue;
    let mapped = false;
    for (const [allergens, re] of ALLERGEN_WORDS) {
      if (re.test(clause)) { out.allergens.push(...allergens); mapped = true; }
    }
    // "allergic to X and Y": anything left over that we cannot map is reported, never ignored.
    const m = /(?:allergic to|allergy to|allergies to|intolerant to|allergic)\s+([^.;!?]+)/.exec(clause)
      ?? /([a-z ]+?)\s+(?:se|ki)\s+allergy/.exec(clause);
    if (m) {
      for (const item of m[1]!.split(/\s+(?:and|or|aur|&)\s+|\//)) {
        const words = item.split(/\s+/).filter((w) => w && !GENERIC_WORDS.has(w));
        const phrase = words.join(' ');
        if (phrase && !ALLERGEN_WORDS.some(([, re]) => re.test(phrase)) && phrase.length <= 30) out.unverified.push(phrase);
      }
    } else if (!mapped) {
      /* a clause like "no onions": a preference we cannot enforce, so the model is told via the summary */
    }
  }

  const budget = /\b(?:my )?budget\b[^0-9₹]{0,20}(?:₹|rs\.?|inr)?\s*(\d{2,6})|(?:₹|rs\.?|inr)\s*(\d{2,6})\s*(?:budget|total)|(?:total|budget)[^0-9]{0,15}(\d{2,6})/.exec(text);
  const amount = budget && Number(budget[1] ?? budget[2] ?? budget[3]);
  if (amount) out.budget = amount;

  out.diets = [...new Set(out.diets)];
  out.allergens = [...new Set(out.allergens)];
  out.unverified = [...new Set(out.unverified)];
  return out;
}

/** The strictest single diet that implies all of them (jain ⊂ veg ⊂ eggetarian). */
export function strictestDiet(diets: Diet[]): Diet | undefined {
  return (['jain', 'veg', 'eggetarian'] as const).find((d) => diets.includes(d));
}

const normalize = (t: string) => lower(t).replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();

const AFFIRM = /^(yes|y|yeah|yep|yup|ya|yess+|ok|okay|ok ok|sure|confirm|confirmed|go ahead|done|haan|han|haa|ha|haanji|ji haan|ji|theek hai|thik hai|kar do|kardo|karo|place it|place the order|place order|yes place it|yes place the order|yes confirm|haan kar do|haan karo|haan place karo|order kar do|place kar do|confirm kar do|bilkul)( (please|pls|plz|ji|thanks|thank you))?$/;
// A refusal is the whole message. "no wait, make it three" is a correction, not a refusal.
const DENY = /^(no|nope|nah|na|nahi|nahin|nai|cancel|stop|wait|hold on|ruko|ruk jao|mat karo|rehne do|dont|don t|do not|dont place|don t place|not now|abhi nahi)( (thanks|thank you|please|pls|ji|yaar|abhi))?$/;
const STARTS_AFFIRMATIVE = /^(yes|y|yeah|yep|ya|ok|okay|sure|confirm|confirmed|haan|han|ha|haanji|approve)\b/;
const PROCEED = /^(proceed|continue|go ahead|ok proceed|yes proceed|haan proceed|proceed anyway|yes continue|carry on|chalo)( anyway| please)?$/;

export type Reply = 'affirm' | 'deny' | 'other';
export const isAffirm = (t: string) => AFFIRM.test(normalize(t));
export const isDeny = (t: string) => DENY.test(normalize(t));
/** "yes override 3000": an attempt to confirm that may have the wrong amount. */
export const attemptsConfirmation = (t: string) => STARTS_AFFIRMATIVE.test(normalize(t)) && /\d/.test(t);
export const isProceed = (t: string) => PROCEED.test(normalize(t)) || isAffirm(t);
export const classify = (t: string): Reply => (isAffirm(t) ? 'affirm' : isDeny(t) ? 'deny' : 'other');

/** Extra confirmation: an affirmative word, plus the exact total, plus "override" when over budget. */
export function satisfiesExtra(text: string, need: { total?: number; override: boolean }): boolean {
  const t = lower(text).replace(/(\d),(\d)/g, '$1$2');
  const words = normalize(text).split(' ');
  const affirmative = words.some((w) => ['yes', 'y', 'confirm', 'confirmed', 'haan', 'ha', 'han', 'ok', 'okay', 'sure', 'approve', 'proceed', 'place'].includes(w))
    || /kar do|karo/.test(t);
  const hasTotal = need.total === undefined || (t.match(/\d+/g) ?? ([] as string[])).includes(String(need.total));
  const hasOverride = !need.override || /\b(override|overrid|exceed|over budget|approve)\b/.test(t);
  const negative = /\b(no|not|nahi|don'?t|cancel)\b/.test(t);
  return affirmative && hasTotal && hasOverride && !negative;
}

export const replaceIntent = (t: string) =>
  /\b(replace|switch|swap|change|start (a )?new|new cart|clear|instead|badal|naya|hata)\b/.test(lower(t));

export function detectLanguage(t: string): 'en' | 'hinglish' {
  return /\b(mujhe|chahiye|karo|kar do|hai|hain|nahi|haan|kya|aur|se kam|thoda|zyada|kam|dena|wala|wali|bhai|yaar|batao|dikhao|khana|mirchi|teekha|accha|acha|theek)\b/.test(lower(t)) ? 'hinglish' : 'en';
}
