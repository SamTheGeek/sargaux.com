/**
 * Reads the budget's facts from Postgres, all from one moment in time.
 *
 * Removed rows never leave the database. Disabled invitations and test guests do,
 * marked as such: `countGuests` decides what they count towards.
 */
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Executor } from '../../db/client';
import {
  budgetAssumptions,
  budgetCategories,
  days,
  events,
  expenses,
  giftGuests,
  gifts,
  guests,
  payments,
  priceTiers,
  rsvpAnswers,
  rsvpEventChoices,
  rsvpSubmissions,
  vendors,
} from '../../db/schema';
import { parseAssumptions } from './assumptions';
import { toCents } from './rounding';
import type { BudgetInput, GuestFacts } from './types';

export type BudgetFacts = Omit<BudgetInput, 'assumptions'> & { assumptionRows: { key: string; value: number }[] };

/** Throws a `BudgetError` when an assumption is missing or impossible. */
export async function loadBudget(db: Executor): Promise<BudgetInput> {
  const { assumptionRows, ...facts } = await loadFacts(db);
  return { ...facts, assumptions: parseAssumptions(assumptionRows) };
}

/** Everything but the assumptions checked, for lookups that must work without a budget. */
export async function loadFacts(db: Executor): Promise<BudgetFacts> {
  return db.transaction(
    async (tx) => {
      // One after another: a transaction has a single connection.
      const guestRows = await tx
        .select({
          id: guests.id,
          country: guests.country,
          isChild: guests.isChild,
          isBaby: guests.isBaby,
          isTest: guests.isTest,
          isStaff: guests.isStaff,
          invitedNyc: guests.invitedNyc,
          invitedFrance: guests.invitedFrance,
          disabledNycAt: guests.disabledNycAt,
          disabledFranceAt: guests.disabledFranceAt,
          notionRsvpStatus: guests.notionRsvpStatus,
          giftFor: guests.giftFor,
          thankYouSentNyc: guests.thankYouSentNyc,
          thankYouSentFrance: guests.thankYouSentFrance,
          roomPaid: guests.roomPaid,
        })
        .from(guests)
        .where(isNull(guests.removedAt))
        .orderBy(guests.id);
      const choices = await tx
        .select({ guestId: rsvpEventChoices.guestId, eventId: rsvpEventChoices.eventId })
        .from(rsvpEventChoices)
        .innerJoin(events, eq(events.id, rsvpEventChoices.eventId))
        .where(and(eq(rsvpEventChoices.attending, true), isNull(events.removedAt)));
      const answers = await tx
        .select({
          guestId: rsvpAnswers.guestId,
          wedding: rsvpAnswers.wedding,
          attending: rsvpAnswers.attending,
          stayingFriday: rsvpAnswers.stayingFriday,
          stayingSaturday: rsvpAnswers.stayingSaturday,
          accommodation: sql<string | null>`${rsvpSubmissions.details} ->> 'accommodation'`,
          // The room request is the household's. This is one person said to stay neither night.
          stayingNeither: sql<boolean>`coalesce(${rsvpSubmissions.payload} @> jsonb_build_object('answers', jsonb_build_array(
            jsonb_build_object('guestId', ${rsvpAnswers.guestId}, 'stayingFriday', false, 'stayingSaturday', false))), false)`,
        })
        .from(rsvpAnswers)
        .innerJoin(rsvpSubmissions, eq(rsvpSubmissions.id, rsvpAnswers.submissionId));
      const giftLinks = await tx
        .select({ guestId: giftGuests.guestId, giftId: giftGuests.giftId })
        .from(giftGuests)
        .innerJoin(gifts, eq(gifts.id, giftGuests.giftId))
        .where(and(isNull(giftGuests.removedAt), isNull(gifts.removedAt)));

      const byId = new Map<string, GuestFacts>(
        guestRows.map((row) => [
          row.id,
          {
            id: row.id,
            country: row.country,
            isChild: row.isChild,
            isBaby: row.isBaby,
            isTest: row.isTest,
            isStaff: row.isStaff,
            invited: { nyc: row.invitedNyc, france: row.invitedFrance },
            disabled: { nyc: row.disabledNycAt !== null, france: row.disabledFranceAt !== null },
            eventIds: [],
            replies: {},
            stayingFriday: false,
            stayingSaturday: false,
            nightsUnknown: true,
            roomPaidCents: toCents(row.roomPaid) ?? 0,
            notionRsvpStatus: row.notionRsvpStatus,
            giftFor: row.giftFor,
            giftIds: [],
            thankYouSent: { nyc: row.thankYouSentNyc, france: row.thankYouSentFrance },
          },
        ])
      );
      for (const { guestId, eventId } of choices) byId.get(guestId)?.eventIds.push(eventId);
      for (const { guestId, giftId } of giftLinks) byId.get(guestId)?.giftIds.push(giftId);
      for (const answer of answers) {
        const guest = byId.get(answer.guestId);
        if (!guest) continue;
        guest.replies[answer.wedding] = answer.attending === null ? 'reset' : 'answered';
        // Only France has beds.
        if (answer.wedding === 'france') {
          guest.stayingFriday = answer.stayingFriday;
          guest.stayingSaturday = answer.stayingSaturday;
          guest.nightsUnknown = !answer.stayingFriday && !answer.stayingSaturday && answer.accommodation !== 'no' && !answer.stayingNeither;
        }
      }

      const dayRows = await tx
        .select({ id: days.id, wedding: days.wedding, name: days.name, date: days.date, bedCap: days.bedCap })
        .from(days)
        .where(isNull(days.removedAt))
        .orderBy(days.sortOrder, days.date, days.id);
      const eventRows = await tx
        .select({ id: events.id, wedding: events.wedding, type: events.type, dayId: events.dayId })
        .from(events)
        .where(isNull(events.removedAt))
        .orderBy(events.id);
      const categoryRows = await tx
        .select({
          id: budgetCategories.id,
          name: budgetCategories.name,
          franceBudget: budgetCategories.franceBudget,
        })
        .from(budgetCategories)
        .where(isNull(budgetCategories.removedAt))
        .orderBy(budgetCategories.sortOrder, budgetCategories.name);
      const vendorRows = await tx
        .select({ id: vendors.id, wedding: vendors.wedding, name: vendors.name })
        .from(vendors)
        .where(isNull(vendors.removedAt))
        .orderBy(vendors.name);
      const paymentRows = await tx
        .select({ vendorId: payments.vendorId, total: sql<string>`sum(${payments.amount})` })
        .from(payments)
        .where(isNull(payments.removedAt))
        .groupBy(payments.vendorId);
      const expenseRows = await tx
        .select()
        .from(expenses)
        .where(isNull(expenses.removedAt))
        .orderBy(expenses.name, expenses.id);
      const tierRows = await tx
        .select({ rule: priceTiers.rule, minGuests: priceTiers.minGuests, amount: priceTiers.amount })
        .from(priceTiers)
        .where(isNull(priceTiers.removedAt));
      const assumptionRows = await tx
        .select({ key: budgetAssumptions.key, value: budgetAssumptions.value })
        .from(budgetAssumptions);

      return {
        guests: [...byId.values()],
        days: dayRows,
        events: eventRows,
        categories: categoryRows.map(({ franceBudget, ...row }) => ({
          ...row,
          franceBudgetCents: toCents(franceBudget),
        })),
        vendors: vendorRows,
        payments: paymentRows.map((row) => ({ vendorId: row.vendorId, amountCents: toCents(Number(row.total)) })),
        expenses: expenseRows.map((row) => ({
          id: row.id,
          wedding: row.wedding,
          name: row.name,
          categoryId: row.categoryId,
          vendorId: row.vendorId,
          dayId: row.dayId,
          unitPriceCents: toCents(row.unitPrice),
          contractQty: row.contractQty,
          perGuestPrice: row.perGuestPrice,
          adultOnly: row.adultOnly,
          childOnly: row.childOnly,
          excluded: row.excluded,
          pricingRule: row.pricingRule,
          paidDirectlyCents: toCents(row.paidDirectly),
        })),
        tiers: tierRows.map((row) => ({
          rule: row.rule,
          minGuests: row.minGuests,
          amountCents: toCents(row.amount),
        })),
        assumptionRows,
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}
