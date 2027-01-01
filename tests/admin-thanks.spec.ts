/**
 * Writing thank-yous in a row, in a real browser. Who gets a card is tested in
 * `admin-thanks-db.spec.ts`, and the suggestions in `thank-you-ideas-unit.spec.ts`.
 */
import { eq, inArray } from 'drizzle-orm';
import { budgetAssumptions, giftGuests, gifts, guests, households, priceTiers } from '../src/db/schema';
import { DEFAULT_ASSUMPTIONS, DEFAULT_PRICE_TIERS } from '../src/lib/budget';
import { onPostgres } from './backend';
import { expect, test, violations } from './helpers-admin-browser';

test.skip(!onPostgres(), 'The admin site needs Postgres.');

test('one card after another: skip, a refused save, undo, and round again to the end', async ({ db, admin }) => {
  await db.insert(budgetAssumptions).values(Object.entries(DEFAULT_ASSUMPTIONS).map(([key, value]) => ({ key, value, label: key }))).onConflictDoNothing();
  if ((await db.select().from(priceTiers).limit(1)).length === 0) {
    await db.insert(priceTiers).values(DEFAULT_PRICE_TIERS.map(({ rule, minGuests, amountCents }) => ({ rule, minGuests, amount: amountCents / 100 })));
  }
  const added: string[] = [];
  const giver = async (firstName: string, receivedDate: string, rest: Partial<typeof guests.$inferInsert> = {}) => {
    const [home] = await db.insert(households).values({ label: firstName, envelopeNames: [`${firstName} Marrow`], mailingAddress: '1 Rue Inventée\n75000 Paris' }).returning();
    const [guest] = await db.insert(guests).values({ firstName, lastName: 'Marrow', householdId: home.id, invitedNyc: true, ...rest }).returning();
    const [gift] = await db.insert(gifts).values({ name: `Lamp from ${firstName}`, receivedDate, guestNote: 'Congratulations' }).returning();
    await db.insert(giftGuests).values({ giftId: gift.id, guestId: guest.id });
    added.push(guest.id);
    return guest.id;
  };
  const thanked = async (id: string) => (await db.select().from(guests).where(eq(guests.id, id)))[0].thankYouSentNyc;

  try {
    const odile = await giver('Odile', '2026-01-01', { country: 'FRANCE' });
    const pim = await giver('Pim', '2026-01-02');
    const quin = await giver('Quin', '2026-01-03');
    await admin.goto('/admin/gifts');
    await admin.getByRole('button', { name: 'Start writing' }).click();
    const window = admin.getByRole('dialog', { name: 'New York thank-yous' });
    const heading = window.getByRole('heading', { level: 2 });
    await expect(heading).toHaveText('Odile Marrow');
    await expect(heading).toBeFocused();
    await expect(window).toContainText('1 of 3');
    await expect(window.getByText('Write in French')).toBeVisible();
    await expect(window.getByText('Dear Odile,')).toBeVisible();
    expect(await violations(admin)).toEqual([]);
    await admin.emulateMedia({ colorScheme: 'dark' });
    expect(await violations(admin)).toEqual([]);
    await admin.emulateMedia({ colorScheme: 'light' });

    // By keyboard, and on a phone the suggestions wait below, closed.
    await admin.setViewportSize({ width: 375, height: 700 });
    await window.getByRole('button', { name: 'Skip' }).press('Enter');
    await expect(heading).toHaveText('Pim Marrow');
    await expect(heading).toBeFocused();
    await expect(window.getByText('Write in French')).toBeHidden();
    await expect(window.getByText('Dear Pim,')).toBeHidden();
    // The button is one line at every width, and gets shorter when there isn't room.
    const send = window.getByRole('button', { name: 'Mark sent' });
    for (const [width, label] of [[375, 'Mark sent'], [320, 'sent']] as const) {
      await admin.setViewportSize({ width, height: 700 });
      expect(await window.evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0);
      expect((await send.innerText()).toLowerCase()).toBe(label.toLowerCase());
      expect((await send.boundingBox())!.height).toBeLessThan(60);
    }
    await admin.setViewportSize({ width: 1280, height: 800 });

    // Somebody else changed Pim since the page opened. Nothing is saved, and reloading comes back to the same card.
    await db.update(guests).set({ notes: 'Moved', updatedAt: new Date() }).where(eq(guests.id, pim));
    await window.getByRole('button', { name: 'Mark sent' }).click();
    await expect(window.getByRole('alert')).toContainText('Reload');
    await expect(heading).toHaveText('Pim Marrow');
    expect(await thanked(pim)).toBe(false);
    await window.getByRole('button', { name: 'Reload' }).click();
    await expect(heading).toHaveText('Pim Marrow');
    await window.getByRole('button', { name: 'Mark sent' }).click();
    await expect(heading).toHaveText('Quin Marrow');
    await expect(window.getByRole('status')).toContainText('Marked sent: Pim Marrow.');
    expect(await thanked(pim)).toBe(true);

    await window.getByRole('button', { name: 'Undo' }).click();
    await expect(heading).toHaveText('Pim Marrow');
    await expect(window).toContainText('2 of 3');
    expect(await thanked(pim)).toBe(false);

    await window.getByRole('button', { name: 'Mark sent' }).click();
    await expect(heading).toHaveText('Quin Marrow');
    await window.getByRole('button', { name: 'Previous' }).click();
    await expect(window).toContainText('2 of 3, sent');
    await window.getByRole('button', { name: 'Next', exact: true }).click();
    await window.getByRole('button', { name: 'Skip' }).click();
    // Opened at the second card, so the first comes round before the end.
    await expect(heading).toHaveText('Odile Marrow');
    await window.getByRole('button', { name: 'Mark sent' }).click();
    await expect(window).toContainText('You skipped 1.');
    await window.getByRole('button', { name: 'Go back to the skipped ones' }).click();
    await expect(heading).toHaveText('Quin Marrow');
    await window.getByRole('button', { name: 'Mark sent' }).click();
    await expect(heading).toHaveText('All written');
    expect([await thanked(odile), await thanked(quin)]).toEqual([true, true]);

    await admin.keyboard.press('Escape');
    await expect(admin.locator('#admin-flash')).toContainText('3 thank-yous marked sent.');
    await expect(admin.getByRole('heading', { name: 'New York thank-yous to send (0)' })).toBeVisible();
  } finally {
    await db.update(guests).set({ removedAt: new Date() }).where(inArray(guests.id, added));
  }
});
