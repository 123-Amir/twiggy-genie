import { describe, expect, it } from 'vitest';
import { classify, detectLanguage, extractPrefs, satisfiesExtra, strictestDiet } from '../../genie/src/extract.js';
import { redact, WordStream } from '../../genie/src/redact.js';

describe('reading the user’s own words (deterministic)', () => {
  it.each([
    ['I am vegetarian and allergic to peanuts', ['veg'], ['peanut']],
    ['Main veg hoon aur mujhe moongfali se allergy hai', ['veg'], ['peanut']],
    ['Find Jain-friendly restaurants nearby', ['jain'], []],
    ['no nuts please', [], ['peanut', 'tree_nut']],
    ["I'm allergic to dairy, but I love eggs", [], ['dairy']],
    ['I am eggetarian and allergic to gluten', ['eggetarian'], ['gluten']],
    ["I'm vegan", ['veg'], ['dairy', 'egg']],
    ["I'm not allergic to peanuts", [], []],
    ['I eat non veg, no allergies', [], []],
    ["I'm not vegetarian", [], []],
    ['Order something spicy under ₹300', [], []],
  ])('%s', (text, diets, allergens) => {
    const r = extractPrefs(text);
    expect(r.diets.sort()).toEqual(diets);
    expect(r.allergens.sort()).toEqual(allergens);
  });

  it('reports allergies the menu data cannot verify instead of ignoring them', () => {
    expect(extractPrefs('I am allergic to sesame and mushrooms').unverified).toEqual(['sesame', 'mushrooms']);
    expect(extractPrefs('I am allergic to peanuts and sesame')).toMatchObject({ allergens: ['peanut'], unverified: ['sesame'] });
  });

  it('reads an explicit budget but not a per-dish price cap', () => {
    expect(extractPrefs('my budget is ₹500').budget).toBe(500);
    expect(extractPrefs('budget 800 total').budget).toBe(800);
    expect(extractPrefs('find food under ₹300').budget).toBeUndefined();
  });

  it('picks the strictest diet', () => {
    expect(strictestDiet(['eggetarian', 'veg'])).toBe('veg');
    expect(strictestDiet(['veg', 'jain'])).toBe('jain');
    expect(strictestDiet([])).toBeUndefined();
  });

  it('accepts only a whole-message affirmative as "yes"', () => {
    for (const t of ['yes', 'Yes!', 'yes place it', 'ok', 'haan kar do', 'Haan', 'go ahead', 'confirm']) expect(classify(t), t).toBe('affirm');
    for (const t of ['yes but make it 3', 'sure, why not?', 'order it', 'yes and add a drink', 'maybe', 'okay what is the total', 'no wait, make it three', 'no, add a coke too', 'nahi, paneer nahi chahiye']) expect(classify(t), t).toBe('other');
    for (const t of ['no', 'nahi', 'cancel', 'wait', 'rehne do', 'No thanks', 'no!', 'nahi yaar']) expect(classify(t), t).toBe('deny');
  });

  it('needs the exact total, and the override word when over budget, for the extra confirmation', () => {
    const need = { total: 2058, override: false };
    expect(satisfiesExtra('yes 2058', need)).toBe(true);
    expect(satisfiesExtra('Yes, ₹2,058', need)).toBe(true);
    expect(satisfiesExtra('haan kar do 2058', need)).toBe(true);
    for (const t of ['yes', 'yes 2000', 'yes 20580', 'no 2058', '2058']) expect(satisfiesExtra(t, need), t).toBe(false);
    expect(satisfiesExtra('yes 4090', { total: 4090, override: true })).toBe(false);
    expect(satisfiesExtra('yes override 4090', { total: 4090, override: true })).toBe(true);
  });

  it('detects Hinglish', () => {
    expect(detectLanguage('Mujhe kuch teekha chahiye')).toBe('hinglish');
    expect(detectLanguage('Find vegetarian food under 300')).toBe('en');
  });
});

describe('secret redaction', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQ.c2lnbmF0dXJlLWhlcmU';
  it('removes tokens and registered secrets', () => {
    expect(redact(`your token is ${jwt}!`)).toBe('your token is [redacted]!');
    expect(redact('secret-value-12345 leaked', ['secret-value-12345'])).toBe('[redacted] leaked');
  });
  it('cannot be defeated by splitting a token across streamed chunks', () => {
    const ws = new WordStream(() => []);
    const out = [jwt.slice(0, 20), jwt.slice(20, 45), jwt.slice(45) + ' end'].map((c) => ws.push(c)).join('') + ws.flush();
    expect(out).not.toContain('eyJ');
  });
});
