/**
 * The budget's rules, on invented people and prices. That they equal Notion's own
 * numbers is proved separately by `scripts/prove-budget.ts`. Reading from Postgres
 * is covered by `budget-db.spec.ts`.
 */
import { test, expect } from '@playwright/test';
import {
  calculateBudget,
  DEFAULT_ASSUMPTIONS,
  DEFAULT_PRICE_TIERS,
  franceRsvp,
  NOTION_RULES,
  parseAssumptions,
  guestRoom,
  nightPrices,
  PER_WEDDING_RULES,
  thankYouStatus,
  tierCents,
  warningText,
  type BudgetInput,
  type CountingRules,
  type ExpenseFacts,
  type GuestFacts,
  type PricingRule,
} from '../src/lib/budget';
import { formatEuros, roomCost } from '../src/lib/room-cost';
import { roundHalfUp, roundProduct, toCents } from '../src/lib/budget/rounding';

const FRIDAY = 'day-friday';
const SATURDAY = 'day-saturday';
const SUNDAY = 'day-sunday';
const NYC_DAY = 'day-nyc';
const FRANCE_DAYS = [FRIDAY, SATURDAY, SUNDAY];

let nextId = 0;
const newId = (kind: string) => `${kind}-${(nextId += 1)}`;

const guest = (facts: Partial<GuestFacts> = {}): GuestFacts => ({
  id: newId('guest'),
  country: 'USA',
  isChild: false,
  isBaby: false,
  isTest: false,
  isStaff: false,
  invited: { nyc: false, france: true },
  disabled: { nyc: false, france: false },
  notionDayIds: FRANCE_DAYS,
  eventIds: [],
  replies: {},
  stayingFriday: false,
  stayingSaturday: false,
  notionRsvpStatus: 'Not Started',
  giftFor: [],
  giftIds: [],
  thankYouSent: { nyc: false, france: false },
  ...facts,
});
const guests = (count: number, facts: Partial<GuestFacts> = {}) => Array.from({ length: count }, () => guest(facts));
/** Said yes to all of France. */
const COMING: Partial<GuestFacts> = {
  eventIds: ['dinner', 'party', 'brunch'],
  replies: { france: 'answered' },
  notionRsvpStatus: 'Attending',
};
const NOT_COMING: Partial<GuestFacts> = { replies: { france: 'answered' }, notionRsvpStatus: 'Declined' };

const expense = (facts: Partial<ExpenseFacts> = {}): ExpenseFacts => ({
  id: newId('expense'),
  wedding: 'france',
  name: 'Invented line',
  categoryId: null,
  vendorId: null,
  dayId: SATURDAY,
  unitPriceCents: 10_00,
  contractQty: null,
  perGuestPrice: false,
  adultOnly: false,
  childOnly: false,
  excluded: false,
  pricingRule: null,
  paidDirectlyCents: null,
  ...facts,
});

const input = (facts: Partial<BudgetInput> = {}): BudgetInput => ({
  guests: [],
  days: [
    { id: FRIDAY, wedding: 'france', name: 'Friday', date: '2027-05-28', bedCap: 92 },
    { id: SATURDAY, wedding: 'france', name: 'Saturday', date: '2027-05-29', bedCap: 120 },
    { id: SUNDAY, wedding: 'france', name: 'Sunday', date: '2027-05-30', bedCap: null },
    { id: NYC_DAY, wedding: 'nyc', name: 'NYC', date: '2026-10-11', bedCap: null },
  ],
  events: [
    { id: 'dinner', wedding: 'france', type: 'Core', dayId: FRIDAY },
    { id: 'party', wedding: 'france', type: 'Core', dayId: SATURDAY },
    { id: 'excursion', wedding: 'france', type: 'Optional', dayId: SATURDAY },
    { id: 'brunch', wedding: 'france', type: 'Core', dayId: SUNDAY },
    { id: 'cocktails', wedding: 'nyc', type: 'Core', dayId: NYC_DAY },
    { id: 'dancing', wedding: 'nyc', type: 'Core', dayId: NYC_DAY },
  ],
  categories: [],
  vendors: [],
  payments: [],
  expenses: [],
  tiers: [...DEFAULT_PRICE_TIERS],
  assumptions: DEFAULT_ASSUMPTIONS,
  ...facts,
});

/** One line's three amounts in cents, and its units. */
function priced(line: Partial<ExpenseFacts>, facts: Partial<BudgetInput> = {}, rules?: CountingRules) {
  const one = expense(line);
  const result = calculateBudget(input({ ...facts, expenses: [one] }), rules)[one.wedding].expenses.get(one.id)!;
  return {
    cents: [result.projected.cents, result.confirmed.cents, result.estimate.cents],
    units: [result.projected.units, result.confirmed.units, result.estimate.units],
  };
}
const day = (facts: Partial<BudgetInput>, dayId: string, rules?: CountingRules) =>
  calculateBudget(input(facts), rules).headcounts.days.get(dayId)!;

test.describe('rounding', () => {
  test('halves go up, for negative amounts too, as in Notion', () => {
    expect([2.5, 2.4999, -2.5, -2.6, 0.5].map(roundHalfUp)).toEqual([3, 2, -2, -3, 1]);
    expect(Object.is(roundHalfUp(-0.4), 0)).toBe(true);
  });

  test('binary noise does not move an exact half or a cent', () => {
    // 1.15 × 10 / 100 style products land just below the half in binary.
    expect(roundProduct(1.005 * 100 * 5)).toBe(503);
    expect([1.005, 19.99, 0.29, -75, null].map((value) => toCents(value))).toEqual([101, 1999, 29, -7500, null]);
  });
});

test.describe('what a line costs', () => {
  // 10 confirmed adults, 2 confirmed children, 4 adults and 1 child pending, 1 adult declined, 1 baby coming.
  const crowd = {
    guests: [
      ...guests(10, COMING),
      ...guests(2, { ...COMING, isChild: true }),
      ...guests(4),
      guest({ isChild: true }),
      guest(NOT_COMING),
      guest({ ...COMING, isBaby: true, isChild: true }),
    ],
  };
  // Estimate: round(15 × 0.75) = 11 adults, round(3 × 0.75) = 2 children.
  const cases: [string, Partial<ExpenseFacts>, number[], number[]][] = [
    ['a flat price ignores the headcount', {}, [1, 1, 1], [1000, 1000, 1000]],
    ['per guest: adults and children, never babies', { perGuestPrice: true }, [17, 12, 13], [17000, 12000, 13000]],
    ['adults only', { perGuestPrice: true, adultOnly: true }, [14, 10, 11], [14000, 10000, 11000]],
    ['children only', { perGuestPrice: true, childOnly: true }, [3, 2, 2], [3000, 2000, 2000]],
    ['the contract minimum is paid when fewer come', { perGuestPrice: true, contractQty: 13 }, [17, 13, 13], [17000, 13000, 13000]],
    ['a contract minimum means nothing on a flat price', { contractQty: 13 }, [1, 1, 1], [1000, 1000, 1000]],
    ['an excluded line costs nothing', { perGuestPrice: true, excluded: true }, [17, 12, 13], [0, 0, 0]],
    ['no price yet', { unitPriceCents: null }, [1, 1, 1], [0, 0, 0]],
    ['per guest without a day falls back to the minimum', { perGuestPrice: true, dayId: null, contractQty: 5 }, [5, 5, 5], [5000, 5000, 5000]],
    ['a fractional minimum rounds half a cent up', { perGuestPrice: true, dayId: null, contractQty: 2.5, unitPriceCents: 333 }, [2.5, 2.5, 2.5], [833, 833, 833]],
    ['a discount rounds half a cent up, towards zero', { perGuestPrice: true, dayId: null, contractQty: 2.5, unitPriceCents: -333 }, [2.5, 2.5, 2.5], [-832, -832, -832]],
  ];
  for (const [title, line, units, cents] of cases) {
    test(title, () => {
      expect(priced(line, crowd)).toEqual({ units, cents });
    });
  }
});

test.describe('staff tiers', () => {
  const edges: [PricingRule, number, number][] = [
    ['Staff tiers (Friday)', 0, 4650],
    ['Staff tiers (Friday)', 104, 4650],
    ['Staff tiers (Friday)', 105, 5450],
    ['Staff tiers (Saturday)', 139, 3400],
    ['Staff tiers (Saturday)', 140, 3900],
    ['Staff tiers (Saturday)', 164, 3900],
    ['Staff tiers (Saturday)', 165, 4300],
    ['Staff tiers (Sunday)', 99, 1680],
    ['Staff tiers (Sunday)', 100, 2010],
  ];
  test('each bracket starts exactly at its headcount', () => {
    for (const [rule, count, euros] of edges) {
      expect(tierCents(DEFAULT_PRICE_TIERS, rule, count), `${rule} at ${count}`).toBe(euros * 100);
    }
  });

  test('the count is adults plus children, never below the contract, and the unit price is ignored', () => {
    const line: Partial<ExpenseFacts> = { pricingRule: 'Staff tiers (Saturday)', adultOnly: true, unitPriceCents: 1 };
    const crowd = { guests: [...guests(138, COMING), ...guests(2, { ...COMING, isChild: true })] };
    expect(priced(line, crowd).cents).toEqual([3900_00, 3900_00, 3400_00]);
    expect(priced({ ...line, contractQty: 165 }, crowd).cents).toEqual([4300_00, 4300_00, 4300_00]);
    expect(priced({ ...line, excluded: true }, crowd).cents).toEqual([0, 0, 0]);
  });

  test('below the first bracket the first applies, and a rule with no brackets is an error', () => {
    const tiers = [{ rule: 'Staff tiers (Friday)' as const, minGuests: 50, amountCents: 100 }];
    expect(tierCents(tiers, 'Staff tiers (Friday)', 3)).toBe(100);
    expect(() => tierCents(tiers, 'Staff tiers (Sunday)', 3)).toThrow(/no rows for "Staff tiers \(Sunday\)"/);
  });
});

test.describe('guests staying on site', () => {
  const repayment: Partial<ExpenseFacts> = { pricingRule: 'Per housed guest', unitPriceCents: -75_00, dayId: FRIDAY };

  test('each repays per night; babies and other nights do not count', () => {
    const people = [
      ...guests(2, { ...COMING, stayingFriday: true }),
      guest({ ...COMING, stayingSaturday: true }),
      guest({ ...COMING, stayingFriday: true, isBaby: true }),
    ];
    // Estimate: round(3 non-babies × 0.75) = 2.
    expect(priced(repayment, { guests: people })).toEqual({ units: [2, 2, 2], cents: [-15000, -15000, -15000] });
    expect(priced({ ...repayment, dayId: SUNDAY }, { guests: people }).units).toEqual([0, 0, 0]);
  });

  test('the nightly price is the only one: a price on the line is ignored', () => {
    const people = guests(1, { ...COMING, stayingFriday: true });
    const assumptions = { ...DEFAULT_ASSUMPTIONS, nightlyRepayment: 80.5 };
    for (const unitPriceCents of [null, -75_00]) {
      expect(priced({ ...repayment, unitPriceCents }, { guests: people, assumptions }).cents[0]).toBe(-80_50);
    }
  });

  test('the estimate gives guests living in France 1.2 nights out of 2', () => {
    // (10 × 0.6 + 10 × 1) × 0.75 = 12
    const people = [...guests(10, { country: 'FRANCE' }), ...guests(10, { country: null })];
    expect(day({ guests: people }, FRIDAY).housed.estimated).toBe(12);
  });

  test('the estimate stops at the number of beds', () => {
    const people = guests(200);
    expect(day({ guests: people }, FRIDAY).housed.estimated).toBe(92);
    expect(day({ guests: people }, SATURDAY).housed.estimated).toBe(120);
    expect(day({ guests: people }, SUNDAY).housed.estimated).toBe(0);
  });

  test('guests who have not said which nights are expected to stay, up to the free beds', () => {
    const staying = guests(5, { ...COMING, stayingFriday: true });
    const undecided = guests(10, { ...COMING, country: 'FRANCE', nightsUnknown: true });
    const crowd = { guests: [...staying, ...undecided, ...guests(5, { nightsUnknown: true }), guest({ ...COMING }), guest({ ...NOT_COMING, nightsUnknown: true })] };
    expect(day(crowd, FRIDAY, { ...PER_WEDDING_RULES, housing: 'on-record' }).housed).toMatchObject({ onRecord: 5, confirmed: 5, projected: 5 });
    // 10 × 0.6 of a night, then everyone who hasn't answered.
    expect(day(crowd, FRIDAY).housed).toMatchObject({ onRecord: 5, confirmed: 11, projected: 16 });
    for (const [bedCap, projected] of [[8, 8], [3, 5]]) {
      const days = input().days.map((one) => (one.id === FRIDAY ? { ...one, bedCap } : one));
      expect(day({ ...crowd, days }, FRIDAY).housed.projected).toBe(projected);
    }
  });

  test('room money is off the totals, and what guests have paid counts as received', () => {
    const lines = [expense({ ...repayment, id: 'fri' }), expense({ ...repayment, id: 'sat', dayId: SATURDAY }), expense({ unitPriceCents: 1000_00 })];
    const both = { ...COMING, stayingFriday: true, stayingSaturday: true };
    const people = [guest({ ...both, roomPaidCents: 150_00 }), guest(both), guest({ ...both, isTest: true, roomPaidCents: 150_00 })];
    const { france } = calculateBudget(input({ guests: people, expenses: lines }));
    expect(france.rooms).toMatchObject({ projected: 300_00, confirmed: 300_00, receivedCents: 150_00 });
    expect(france.overview).toMatchObject({ projectedCents: 700_00, paidCents: -150_00, balanceCents: 850_00 });
    expect([france.expenses.get('fri')!.paidCents, france.expenses.get('sat')!.paidCents]).toEqual([-75_00, -75_00]);
  });

  test('each guest owes for the nights they chose, and babies owe nothing', () => {
    const prices = nightPrices(input({ expenses: [expense(repayment), expense({ ...repayment, dayId: SATURDAY })] }));
    const owed = (facts: Partial<GuestFacts>, coming = true) => guestRoom(guest(facts), prices, coming).owedCents;
    expect([
      owed({ stayingFriday: true }), owed({ stayingFriday: true, stayingSaturday: true }), owed({ stayingFriday: true, isBaby: true }), owed({ stayingFriday: true }, false),
    ]).toEqual([75_00, 150_00, 0, 0]);
  });

  test('the RSVP form tells guests the same amounts', () => {
    const price = DEFAULT_ASSUMPTIONS.nightlyRepayment;
    expect([roomCost(1, price, false), roomCost(2, price, false), roomCost(2, price, true)]).toEqual([75, 150, 0]);
    expect(formatEuros(150, 'en')).toBe('€150');
    expect(formatEuros(150, 'fr')).toMatch(/^150\s€$/);
  });
});

test.describe('who counts', () => {
  test('optional events have their own headcount but add nothing to the day', () => {
    const { headcounts } = calculateBudget(input({ guests: guests(3, { ...COMING, eventIds: ['excursion'] }) }));
    expect(headcounts.events.get('excursion')).toEqual({ adults: 3, children: 0, babies: 0 });
    expect(headcounts.days.get(SATURDAY)?.confirmed.adults).toBe(0);
  });

  test('adults and children are estimated and rounded separately', () => {
    // 2 × 0.75 = 1.5 → 2 each: 4 of 4, where rounding them together would give 3.
    const { estimated } = day({ guests: [...guests(2), ...guests(2, { isChild: true })] }, SUNDAY);
    expect(estimated).toMatchObject({ adults: 2, children: 2 });
  });

  test('a disabled invitation leaves every count for that wedding only', () => {
    const people = guests(1, {
      ...COMING,
      invited: { nyc: true, france: true },
      disabled: { nyc: false, france: true },
      notionDayIds: [...FRANCE_DAYS, NYC_DAY],
      eventIds: ['party', 'cocktails'],
      stayingSaturday: true,
    });
    for (const rules of [NOTION_RULES, PER_WEDDING_RULES]) {
      const { headcounts } = calculateBudget(input({ guests: people }), rules);
      expect(headcounts.days.get(SATURDAY)).toMatchObject({
        invited: { adults: 0 },
        projected: { adults: 0 },
        housed: { confirmed: 0, estimated: 0 },
      });
      expect(headcounts.events.get('party')?.adults).toBe(0);
      expect(headcounts.days.get(NYC_DAY)?.confirmed.adults).toBe(1);
    }
  });

  test('pending: Notion looks at one overall status, the corrected count at each wedding', () => {
    const both = { nyc: true, france: true };
    const pending = (facts: Partial<GuestFacts>) =>
      (['notion-status', 'any-wedding', 'per-wedding'] as const).map(
        (rule) => day({ guests: [guest({ invited: both, ...facts })] }, SATURDAY, { ...PER_WEDDING_RULES, pending: rule }).pending.adults
      );
    // Answered New York only: Notion forgets they still owe France an answer.
    expect(pending({ notionRsvpStatus: 'Attending', replies: { nyc: 'answered' } })).toEqual([0, 0, 1]);
    // Their France reply arrived, but Notion's status was never updated.
    expect(pending({ notionRsvpStatus: 'Not Started', replies: { france: 'answered' } })).toEqual([1, 0, 0]);
    // Marked as attending in Notion without a reply on record.
    expect(pending({ notionRsvpStatus: 'Maybe', eventIds: ['party'] })).toEqual([1, 0, 0]);
    // Said no by phone, and Notion was marked by hand.
    expect(pending({ notionRsvpStatus: 'Declined' })).toEqual([0, 0, 0]);
    // A reset makes them pending again, whatever Notion once said.
    expect(pending({ notionRsvpStatus: 'Declined', replies: { france: 'reset' } })).toEqual([0, 1, 1]);
  });

  test('two core events on one day: Notion counts the guest twice', () => {
    const people = guests(1, { invited: { nyc: true, france: false }, notionDayIds: [NYC_DAY], eventIds: ['cocktails', 'dancing'] });
    expect(day({ guests: people }, NYC_DAY, NOTION_RULES).confirmed.adults).toBe(2);
    expect(day({ guests: people }, NYC_DAY).confirmed.adults).toBe(1);
  });

  test('everyone invited is invited to every day, whatever Notion listed', () => {
    const people = [
      guest({ invited: { nyc: true, france: false } }),
      ...guests(2, { notionDayIds: [NYC_DAY] }),
      ...guests(4, { notionDayIds: [SATURDAY] }),
    ];
    const invited = (rules: CountingRules) =>
      [FRIDAY, SATURDAY].map((dayId) => day({ guests: people }, dayId, rules).invited.adults);
    expect(invited(NOTION_RULES)).toEqual([1, 5]);
    expect(invited(PER_WEDDING_RULES)).toEqual([6, 6]);
  });

  test('test guests are counted by Notion only', () => {
    const people = guests(1, { ...COMING, isTest: true });
    expect(day({ guests: people }, SATURDAY, NOTION_RULES).confirmed.adults).toBe(1);
    expect(day({ guests: people }, SATURDAY).confirmed.adults).toBe(0);
  });

  test('someone working the wedding is never counted, even after an RSVP', () => {
    const people = guests(1, { ...COMING, isStaff: true });
    expect(day({ guests: people }, SATURDAY)).toMatchObject({ invited: { adults: 0 }, confirmed: { adults: 0 }, projected: { adults: 0 } });
  });
});

test.describe('vendors', () => {
  const vendor = { id: 'vendor', wedding: 'france' as const, name: 'Invented caterer' };
  const billed = (cents: (number | Partial<ExpenseFacts>)[], paid: number[]) => {
    const expenses = cents.map((line) =>
      expense({ vendorId: vendor.id, ...(typeof line === 'number' ? { unitPriceCents: line } : line) })
    );
    const { france } = calculateBudget(
      input({ vendors: [vendor], expenses, payments: paid.map((amountCents) => ({ vendorId: vendor.id, amountCents })) })
    );
    return { lines: expenses.map(({ id }) => france.expenses.get(id)!), vendor: france.vendors.get(vendor.id)!, france };
  };

  test('payments are shared over the lines in proportion, and added to what was paid directly', () => {
    const { lines, vendor: result, france } = billed(
      [600_00, { unitPriceCents: 300_00, paidDirectlyCents: 20_00 }, -100_00],
      [100_00, 60_00]
    );
    expect(lines.map((line) => line.vendorShareCents)).toEqual([120_00, 60_00, -20_00]);
    expect(lines.map((line) => line.paidCents)).toEqual([120_00, 80_00, -20_00]);
    expect(lines.map((line) => line.balanceCents)).toEqual([480_00, 220_00, -80_00]);
    expect(result).toMatchObject({ billedCents: 800_00, paidCents: 160_00, balanceCents: 640_00, percentPaid: 0.2, unallocatedCents: 0 });
    expect(france.overview).toMatchObject({ projectedCents: 800_00, paidCents: 180_00, balanceCents: 620_00 });
  });

  test('shares are rounded one by one, and the lost cent is reported', () => {
    const { lines, vendor: result } = billed([10_00, 10_00, 10_00], [10_00]);
    expect(lines.map((line) => line.vendorShareCents)).toEqual([333, 333, 333]);
    expect(result).toMatchObject({ percentPaid: 0.333, unallocatedCents: 1 });
  });

  test('a vendor with nothing billed shares nothing, and its payment is reported as unallocated', () => {
    const { lines, vendor: result } = billed([{ excluded: true, paidDirectlyCents: 5_00 }], [50_00]);
    expect(lines[0]).toMatchObject({ vendorShareCents: 0, paidCents: 5_00, balanceCents: 0 });
    expect(result).toMatchObject({ billedCents: 0, balanceCents: -50_00, percentPaid: 0, unallocatedCents: 50_00 });
  });

  test('a line and a vendor from different weddings are refused, because the currencies differ', () => {
    const mixed = input({ vendors: [vendor], expenses: [expense({ wedding: 'nyc', vendorId: vendor.id })] });
    expect(() => calculateBudget(mixed)).toThrow(/different weddings/);
  });
});

test.describe('categories and totals', () => {
  test('euros and dollars never meet, even inside one category', () => {
    const category = { id: 'category', name: 'Paper', franceBudgetCents: 100_00 };
    const facts = input({
      categories: [category],
      expenses: [
        expense({ categoryId: category.id, unitPriceCents: 40_00 }),
        expense({ categoryId: category.id, unitPriceCents: 7_00, wedding: 'nyc', dayId: NYC_DAY }),
        expense({ unitPriceCents: 1_00 }),
      ],
    });
    const { france, nyc } = calculateBudget(facts);
    expect(france).toMatchObject({ currency: 'EUR', overview: { projectedCents: 41_00 } });
    expect(nyc).toMatchObject({ currency: 'USD', overview: { projectedCents: 7_00 } });
    expect(france.categories.get(category.id)).toMatchObject({ projectedCents: 40_00, remainingCents: 60_00, percentUsed: 0.4 });
    expect(nyc.categories.get(category.id)).toMatchObject({ projectedCents: 7_00, budgetCents: null });
  });

  const levels: [number | null, number, string, number][] = [
    [100_00, 90_00, '🟢 On track', 0.9],
    [100_00, 90_01, '🟡 Within 10%', 0.9],
    [100_00, 100_00, '🟡 Within 10%', 1],
    [100_00, 101_50, '🔴 Over by €2', 1.02],
    [null, 1, '⚪ No budget set', 0],
    [0, 1, '⚪ No budget set', 0],
    [null, 0, '', 0],
  ];
  test('the warning changes exactly at 90% and 100%', () => {
    for (const [franceBudgetCents, unitPriceCents, text, percentUsed] of levels) {
      const facts = input({
        categories: [{ id: 'category', name: 'Paper', franceBudgetCents }],
        expenses: [expense({ categoryId: 'category', unitPriceCents })],
      });
      const category = calculateBudget(facts).france.categories.get('category')!;
      expect([warningText(category), category.percentUsed], `${unitPriceCents} of ${franceBudgetCents}`).toEqual([text, percentUsed]);
    }
  });
});

test("New York's per-guest lines are blank in Notion and priced in the corrected budget", () => {
  const people = guests(3, { invited: { nyc: true, france: false }, notionDayIds: [NYC_DAY], eventIds: ['cocktails'] });
  const line: Partial<ExpenseFacts> = { wedding: 'nyc', dayId: NYC_DAY, perGuestPrice: true };
  expect(priced(line, { guests: people }, NOTION_RULES)).toEqual({ units: [null, null, null], cents: [0, 0, 0] });
  expect(priced(line, { guests: people }).cents).toEqual([30_00, 30_00, 20_00]);
});

test.describe('one guest at a time', () => {
  test('France RSVP compares accepted core events with the days invited', () => {
    const facts = input();
    const days = new Map(facts.days.map((one) => [one.id, one]));
    const events = new Map(facts.events.map((one) => [one.id, one]));
    const status = (person: Partial<GuestFacts>, rules: CountingRules = NOTION_RULES) =>
      franceRsvp(guest(person), days, events, rules);
    expect(status({ ...COMING, invited: { nyc: true, france: false } })).toBe('not-invited');
    expect(status(COMING)).toBe('accepted');
    expect(status({ ...COMING, eventIds: ['party'] })).toBe('partial');
    expect(status({ ...COMING, eventIds: ['party'], notionDayIds: [SATURDAY] })).toBe('accepted');
    expect(status({ ...COMING, eventIds: ['party'], notionDayIds: [SATURDAY] }, PER_WEDDING_RULES)).toBe('partial');
    expect(status({ ...COMING, eventIds: ['excursion'] })).toBe('declined');
    expect(status({})).toBe('no-response');
    // Declined by phone: Notion's column misses it.
    expect(status({ notionRsvpStatus: 'Declined' })).toBe('no-response');
    expect(status({ notionRsvpStatus: 'Declined' }, PER_WEDDING_RULES)).toBe('declined');
  });

  test('thank-yous follow attendance, the gift mark, then the givers of an unmarked gift', () => {
    const nycInvited = { nyc: true, france: false };
    const people = {
      cameToNyc: guest({ eventIds: ['dancing'], thankYouSent: { nyc: true, france: false } }),
      comingToFrance: guest({ eventIds: ['party'] }),
      marked: guest({ giftFor: ['france'], giftIds: ['lamp'], invited: nycInvited }),
      sharedWithNycGuest: guest({ giftIds: ['vase'] }),
      nycGiver: guest({ giftIds: ['vase'], invited: nycInvited }),
      franceGiver: guest({ giftIds: ['bowl'] }),
      nobody: guest(),
    };
    const at = (now: string) => {
      const result = thankYouStatus(input({ guests: Object.values(people) }), new Date(now));
      return Object.fromEntries(
        Object.entries(people).map(([key, { id }]) => [key, Object.values(result.get(id)!).join(' / ')])
      );
    };
    const before = {
      cameToNyc: 'sent / not-needed',
      comingToFrance: 'not-needed / not-needed',
      marked: 'not-needed / to-send',
      sharedWithNycGuest: 'to-send / not-needed',
      nycGiver: 'to-send / not-needed',
      franceGiver: 'not-needed / to-send',
      nobody: 'not-needed / not-needed',
    };
    expect(at('2027-05-29T21:59:00Z')).toEqual(before);
    // Midnight in Paris at the start of the last day.
    expect(at('2027-05-29T22:00:00Z')).toEqual({ ...before, comingToFrance: 'not-needed / to-send' });
  });
});

test('assumptions: missing or impossible values are named, never guessed', () => {
  const rows = Object.entries(DEFAULT_ASSUMPTIONS).map(([key, value]) => ({ key, value }));
  expect(parseAssumptions([...rows, { key: 'somethingElse', value: 1 }])).toEqual(DEFAULT_ASSUMPTIONS);
  expect(() => parseAssumptions(rows.slice(2))).toThrow(/no "turnout", "nightlyRepayment"/);
  expect(() => parseAssumptions(rows.map((row) => ({ ...row, value: 75 })))).toThrow(/"turnout" is 75/);
});
