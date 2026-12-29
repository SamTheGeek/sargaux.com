/** One invented row in every table the admin screens show, plus the budget's settings. */
import type { Database } from '../src/db/client';
import { budgetAssumptions, estimateArchive, giftGuests, priceTiers } from '../src/db/schema';
import type { ScreenTable } from '../src/lib/admin/tables';
import { DEFAULT_ASSUMPTIONS, DEFAULT_PRICE_TIERS } from '../src/lib/budget';
import { recordStore } from '../src/lib/store/records';
import * as store from '../src/lib/store/postgres';
import { addEvents, addHousehold, reply } from './helpers-store';

const admin = { channel: 'admin' } as const;

export async function addWorld(db: Database) {
  const eventIds = await addEvents(db);
  const quills = await addHousehold(db, [
    { firstName: 'Ada', lastName: 'Quill', email: 'ada@example.com', groups: ['Neighbors'], notes: 'Private note about Ada' },
    { firstName: 'Bo', lastName: 'Quill', isChild: true },
  ]);
  const [ada, bo] = quills.guests;
  const others = await addHousehold(db, [{ firstName: 'Cy', lastName: 'Marrow' }], 'The Marrows');
  const crew = await addHousehold(db, [{ firstName: 'Fern', lastName: 'Lens', isStaff: true }]);
  const robots = await addHousehold(db, [{ firstName: 'Bolt', lastName: 'Tester', isTest: true }]);
  await store.submitRSVP(ada.id, reply('france', [[ada, true], [bo, false]], [eventIds.Ceremony]));

  await db.insert(budgetAssumptions).values(Object.entries(DEFAULT_ASSUMPTIONS).map(([key, value]) => ({ key, value, label: `About ${key}` })));
  await db.insert(priceTiers).values(DEFAULT_PRICE_TIERS.map(({ rule, minGuests, amountCents }) => ({ rule, minGuests, amount: amountCents / 100 })));
  await db.insert(estimateArchive).values({ name: 'Old tent', totalTtc: 1000, properties: {} });

  const add = async (table: ScreenTable, values: Record<string, unknown>) => (await recordStore.create(table, values, admin)).id;
  const day = await add('days', { wedding: 'france', name: 'Friday', date: '2027-05-28', bedCap: 10 });
  const category = await add('budgetCategories', { name: 'Food', franceBudget: 5000 });
  const vendor = await add('vendors', { wedding: 'france', name: 'Caterer' });
  const ids: Record<ScreenTable, string> = {
    guests: ada.id,
    households: quills.id,
    events: eventIds.Ceremony,
    days: day,
    budgetCategories: category,
    vendors: vendor,
    expenses: await add('expenses', { wedding: 'france', name: 'Menu', unitPrice: 100, perGuestPrice: true, categoryId: category, vendorId: vendor, dayId: day, dueDate: '2027-04-01' }),
    payments: await add('payments', { vendorId: vendor, title: 'Deposit', amount: 40.5, paidOn: '2026-11-01' }),
    priceTiers: (await db.select().from(priceTiers).limit(1))[0].id,
    budgetAssumptions: Object.keys(DEFAULT_ASSUMPTIONS)[0],
    tasks: await add('tasks', { name: 'Order candles', who: ['Bride'], date: '2026-01-02' }),
    itineraryItems: await add('itineraryItems', { wedding: 'france', name: 'Bus leaves', startTime: '3:00 PM', people: ['Ada'] }),
    planningPages: await add('planningPages', { title: 'Music', body: '## Songs\n\n- One\n- Two' }),
    fileLinks: await add('fileLinks', { ownerTable: 'events', ownerId: eventIds.Ceremony, name: 'Quote', path: 'Wedding/quote.pdf' }),
    gifts: await add('gifts', { name: 'Lamp' }),
  };
  await db.insert(giftGuests).values({ giftId: ids.gifts, guestId: ada.id });
  return { ids, eventIds, quills, others, crew, robots };
}
