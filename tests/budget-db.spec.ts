/** Which rows `loadBudget` reads. The arithmetic is covered by `budget-unit.spec.ts`. */
import { randomUUID } from 'node:crypto';
import { test, expect } from './helpers-db';
import type { Database } from '../src/db/client';
import * as schema from '../src/db/schema';
import { calculateBudget, DEFAULT_ASSUMPTIONS, DEFAULT_PRICE_TIERS } from '../src/lib/budget';
import { loadBudget } from '../src/lib/budget/load';

const GONE = new Date('2026-12-01T12:00:00Z');

async function seedSettings(db: Database) {
  await db.insert(schema.budgetAssumptions).values(
    Object.entries(DEFAULT_ASSUMPTIONS).map(([key, value]) => ({ key, value, label: key }))
  );
  await db.insert(schema.priceTiers).values([
    ...DEFAULT_PRICE_TIERS.map(({ rule, minGuests, amountCents }) => ({ rule, minGuests, amount: amountCents / 100 })),
    { rule: 'Staff tiers (Friday)' as const, minGuests: 1, amount: 1, removedAt: GONE },
  ]);
}

test('an empty budget needs its assumptions and nothing else', async ({ db }) => {
  await expect(loadBudget(db)).rejects.toThrow(/budget_assumptions has no "turnout"/);
  await seedSettings(db);
  const { france, nyc } = calculateBudget(await loadBudget(db));
  expect([france.overview.projectedCents, nyc.overview.projectedCents]).toEqual([0, 0]);
});

test('reads the live rows and leaves out everything removed', async ({ db }) => {
  await seedSettings(db);
  const [household] = await db.insert(schema.households).values({}).returning();
  const person = (values: Partial<typeof schema.guests.$inferInsert> = {}) => ({
    id: randomUUID(),
    householdId: household.id,
    firstName: 'Invented',
    invitedFrance: true,
    ...values,
  });
  const coming = person({ country: 'FRANCE', giftFor: ['france'], thankYouSentFrance: true, notionRsvpStatus: 'Attending' });
  const reset = person({ isChild: true });
  const disabled = person({ invitedNyc: true, disabledFranceAt: GONE });
  const robot = person({ isTest: true });
  const removed = person({ removedAt: GONE });
  const everyone = [coming, reset, disabled, robot, removed];
  await db.insert(schema.guests).values(everyone);

  const [friday, oldDay] = await db
    .insert(schema.days)
    .values([
      { wedding: 'france', name: 'Friday', date: '2027-05-28', bedCap: 92 },
      { wedding: 'france', name: 'Cancelled day', removedAt: GONE },
    ])
    .returning();
  const [dinner, declined, oldEvent] = await db
    .insert(schema.events)
    .values([
      { wedding: 'france', name: 'Dinner', dayId: friday.id },
      { wedding: 'france', name: 'Walk', type: 'Optional', dayId: friday.id },
      { wedding: 'france', name: 'Removed event', dayId: friday.id, removedAt: GONE },
    ])
    .returning();
  await db.insert(schema.guestDays).values([
    ...everyone.map((guest) => ({ guestId: guest.id, dayId: friday.id })),
    { guestId: coming.id, dayId: oldDay.id },
  ]);
  const [submission] = await db
    .insert(schema.rsvpSubmissions)
    .values({ wedding: 'france', householdId: household.id, kind: 'import', channel: 'import', status: 'Attending', payload: {} })
    .returning();
  const reply = { wedding: 'france' as const, submissionId: submission.id, answeredAt: GONE };
  await db.insert(schema.rsvpAnswers).values([
    { ...reply, guestId: coming.id, attending: true, stayingFriday: true },
    { ...reply, guestId: reset.id, attending: null },
    { ...reply, guestId: disabled.id, attending: true, stayingFriday: true },
    { ...reply, guestId: robot.id, attending: true },
  ]);
  const choice = { submissionId: submission.id, attending: true };
  await db.insert(schema.rsvpEventChoices).values([
    ...[coming, disabled, robot, removed].map((guest) => ({ ...choice, guestId: guest.id, eventId: dinner.id })),
    { ...choice, guestId: coming.id, eventId: declined.id, attending: false },
    { ...choice, guestId: coming.id, eventId: oldEvent.id },
  ]);
  const [lamp, returned] = await db
    .insert(schema.gifts)
    .values([{ name: 'Lamp' }, { name: 'Returned', removedAt: GONE }])
    .returning();
  await db.insert(schema.giftGuests).values([
    { giftId: lamp.id, guestId: coming.id },
    { giftId: returned.id, guestId: coming.id },
    { giftId: lamp.id, guestId: reset.id, removedAt: GONE },
  ]);

  const [category] = await db
    .insert(schema.budgetCategories)
    .values([{ name: 'Food', franceBudget: 1234.56 }, { name: 'Old', removedAt: GONE }])
    .returning();
  const [caterer] = await db
    .insert(schema.vendors)
    .values([{ wedding: 'france', name: 'Caterer' }, { wedding: 'france', name: 'Old', removedAt: GONE }])
    .returning();
  await db.insert(schema.payments).values([
    { vendorId: caterer.id, title: 'One', amount: 0.1 },
    { vendorId: caterer.id, title: 'Two', amount: 0.2 },
    { vendorId: caterer.id, title: 'Cancelled', amount: 500, removedAt: GONE },
  ]);
  const line = { wedding: 'france' as const, name: 'Menu', vendorId: caterer.id, categoryId: category.id, dayId: friday.id };
  await db.insert(schema.expenses).values([
    { ...line, unitPrice: 19.99, contractQty: 1.5, perGuestPrice: true, paidDirectly: 3 },
    { ...line, name: 'Rooms', unitPrice: -75, pricingRule: 'Per housed guest' },
    { ...line, name: 'Removed line', unitPrice: 9999, removedAt: GONE },
  ]);

  const facts = await loadBudget(db);
  const loaded = (guest: { id: string }) => facts.guests.find(({ id }) => id === guest.id);
  expect(facts.guests).toHaveLength(4);
  expect(loaded(coming)).toEqual({
    id: coming.id,
    country: 'FRANCE',
    isChild: false,
    isBaby: false,
    isTest: false,
    invited: { nyc: false, france: true },
    disabled: { nyc: false, france: false },
    dayIds: [friday.id],
    eventIds: [dinner.id],
    replies: { france: 'answered' },
    stayingFriday: true,
    stayingSaturday: false,
    notionRsvpStatus: 'Attending',
    giftFor: ['france'],
    giftIds: [lamp.id],
    thankYouSent: { nyc: false, france: true },
  });
  expect(loaded(reset)).toMatchObject({ isChild: true, replies: { france: 'reset' }, giftIds: [] });
  expect(loaded(disabled)).toMatchObject({ invited: { nyc: true, france: true }, disabled: { nyc: false, france: true } });
  expect(loaded(robot)).toMatchObject({ isTest: true });
  expect(facts.days).toEqual([{ id: friday.id, wedding: 'france', name: 'Friday', date: '2027-05-28', bedCap: 92 }]);
  expect(facts.events.map((event) => event.id).sort()).toEqual([dinner.id, declined.id].sort());
  expect(facts.categories).toEqual([{ id: category.id, name: 'Food', franceBudgetCents: 123456 }]);
  expect(facts.payments).toEqual([{ vendorId: caterer.id, amountCents: 30 }]);
  expect(facts.tiers).toHaveLength(DEFAULT_PRICE_TIERS.length);

  // One adult and the reset child are left: 2 × €19.99, less one night at €75.
  const { france, headcounts } = calculateBudget(facts);
  expect(headcounts.days.get(friday.id)).toMatchObject({
    confirmed: { adults: 1, children: 0 },
    pending: { adults: 0, children: 1 },
    housed: { confirmed: 1 },
  });
  expect(france.overview).toMatchObject({ projectedCents: 3998 - 7500, confirmedCents: 2999 - 7500 });
  expect(france.vendors.get(caterer.id)).toMatchObject({ paidCents: 30, unallocatedCents: 30 });
});

test('works inside a transaction that is already open', async ({ db }) => {
  await seedSettings(db);
  await db.transaction(async (tx) => {
    await tx.insert(schema.budgetCategories).values({ name: 'Uncommitted' });
    expect((await loadBudget(tx)).categories.map((category) => category.name)).toEqual(['Uncommitted']);
  });
});
