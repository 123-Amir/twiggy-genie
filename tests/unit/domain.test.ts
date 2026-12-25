import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { distanceKm, travelMinutes } from '../../src/domain/geo.js';
import { withinHours } from '../../src/domain/hours.js';
import { reached, schedule } from '../../src/domain/lifecycle.js';
import { budgetViolations, dietAllows, dishViolations, mergeLimits, type Diet } from '../../src/guardrails/policy.js';
import { loadDataset, parseCsv } from '../../src/seed/dataset.js';

const ist = (hhmm: string) => new Date(`2026-12-21T${hhmm}:00+05:30`);

describe('guardrails', () => {
  it.each<[Diet, string, boolean, boolean]>([
    ['veg', 'veg', false, true], ['veg', 'egg', false, false], ['veg', 'nonveg', false, false],
    ['jain', 'veg', true, true], ['jain', 'veg', false, false], ['jain', 'egg', true, false],
    ['eggetarian', 'egg', false, true], ['eggetarian', 'nonveg', false, false], ['nonveg', 'nonveg', false, true],
  ])('%s diet, %s dish (jain=%s) -> %s', (diet, vegType, jainFriendly, expected) => {
    expect(dietAllows(diet, { vegType: vegType as 'veg', jainFriendly })).toBe(expected);
  });

  it('merging never loosens limits', () => {
    const merged = mergeLimits(
      { diets: ['jain'], allergens: ['peanut'], budget: 300 },
      { diets: ['nonveg'], allergens: [], budget: 900 },
    );
    expect(merged).toEqual({ diets: ['jain'], allergens: ['peanut'], budget: 300 }); // nonveg restricts nothing
  });

  it('flags allergens and treats the budget as inclusive', () => {
    const dish = { id: 'D', name: 'X', vegType: 'veg' as const, jainFriendly: true, allergens: ['soy'] };
    expect(dishViolations(dish, { diets: [], allergens: ['soy'], budget: null })[0]?.rule).toBe('allergen');
    expect(budgetViolations(300, { diets: [], allergens: [], budget: 300 })).toEqual([]);
    expect(budgetViolations(301, { diets: [], allergens: [], budget: 300 })).toHaveLength(1);
  });
});

describe('opening hours (IST)', () => {
  it.each([
    ['10:00-23:00', '09:59', false], ['10:00-23:00', '10:00', true], ['10:00-23:00', '22:59', true],
    ['10:00-23:00', '23:00', false], ['18:00-02:00', '17:59', false], ['18:00-02:00', '23:30', true],
    ['18:00-02:00', '01:59', true], ['18:00-02:00', '02:00', false],
  ])('%s at %s -> %s', (hours, time, open) => {
    expect(withinHours(hours, ist(time))).toBe(open);
  });
});

describe('ETA and lifecycle', () => {
  it('computes haversine distance and travel time', () => {
    const a = { lat: 0, lng: 0 }, b = { lat: 0, lng: 1 };
    expect(distanceKm(a, b)).toBeCloseTo(111.19, 1);
    expect(travelMinutes(a, b, 20)).toBe(334);
    expect(travelMinutes(a, a, 20)).toBe(0);
  });

  it('walks the states deterministically and delivers at prep + travel', () => {
    const t0 = ist('12:00');
    const at = (min: number) => reached(t0, 10, 15, new Date(t0.getTime() + min * 60_000)).at(-1)?.status;
    expect([0, 1, 2, 10, 24.9, 25].map(at)).toEqual(
      ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'OUT_FOR_DELIVERY', 'DELIVERED']);
    expect(schedule(t0, 10, 15, 60).at(-1)!.at.getTime() - t0.getTime()).toBe(25_000);
  });
});

describe('clock override', () => {
  const base = { DATABASE_URL: 'postgresql://x/y', JWT_SECRET: 'x'.repeat(32), CLOCK_OVERRIDE: '2026-12-21T12:00:00+05:30' };
  it('is refused in production, even when allowed by flag', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'production', ALLOW_CLOCK_OVERRIDE: 'true' })).toThrow(/forbidden/);
  });
  it('needs an explicit flag outside tests', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'development' })).toThrow(/ALLOW_CLOCK_OVERRIDE/);
    expect(loadConfig({ ...base, NODE_ENV: 'development', ALLOW_CLOCK_OVERRIDE: 'true' }).CLOCK_OVERRIDE).toBeDefined();
    expect(loadConfig({ ...base, NODE_ENV: 'test' }).CLOCK_OVERRIDE).toBeDefined();
  });
});

describe('dataset', () => {
  it('passes validation, including CSV/JSON parity', () => {
    const { restaurants, dishes } = loadDataset('data');
    expect([restaurants.length, dishes.length]).toEqual([120, 3000]);
  });
  it('parses quoted CSV cells', () => {
    expect(parseCsv('a,b\r\n1,"x, ""y"""\r\n')).toEqual([{ a: '1', b: 'x, "y"' }]);
  });
});
