/**
 * The facts the budget is calculated from. `load.ts` reads them from Postgres;
 * `scripts/prove-budget.ts` reads the same shape from the Notion export.
 *
 * Money is always whole cents, in the currency of its wedding: euros for France,
 * dollars for New York. The two are never added together.
 */
import type { PRICING_RULES } from '../../db/schema';

export type Wedding = 'nyc' | 'france';
export type Currency = 'EUR' | 'USD';
export type PricingRule = (typeof PRICING_RULES)[number];

export const WEDDINGS: readonly Wedding[] = ['nyc', 'france'];
export const CURRENCY: Record<Wedding, Currency> = { nyc: 'USD', france: 'EUR' };

export interface GuestFacts {
  id: string;
  country: string | null;
  isChild: boolean;
  isBaby: boolean;
  isTest: boolean;
  /** Working the wedding. Left out of every count, even after an RSVP. */
  isStaff: boolean;
  /** Invited, whether or not the invitation was disabled later. */
  invited: Record<Wedding, boolean>;
  /** Invitation withdrawn. The guest leaves every count for that wedding. */
  disabled: Record<Wedding, boolean>;
  /** Notion's old `Days Invited` list. Only `prove-budget.ts` fills it in. */
  notionDayIds?: string[];
  /** Only events they said yes to. */
  eventIds: string[];
  /** `reset` = replied once, then cleared: not replied, but no longer untouched. */
  replies: Partial<Record<Wedding, 'answered' | 'reset'>>;
  stayingFriday: boolean;
  stayingSaturday: boolean;
  /**
   * No nights on record, but they never said they don't want a room: they asked for one
   * before the form asked which nights, aren't sure yet, or replied by another route.
   */
  nightsUnknown?: boolean;
  /** What they have paid us back for their room. */
  roomPaidCents?: number;
  /** Notion's overall `RSVP` status when the data was imported. */
  notionRsvpStatus: string | null;
  giftFor: Wedding[];
  giftIds: string[];
  thankYouSent: Record<Wedding, boolean>;
}

export interface DayFacts {
  id: string;
  wedding: Wedding;
  name: string;
  /** `YYYY-MM-DD`. */
  date: string | null;
  bedCap: number | null;
}

export interface EventFacts {
  id: string;
  wedding: Wedding;
  type: 'Core' | 'Optional';
  dayId: string | null;
}

export interface CategoryFacts {
  id: string;
  name: string;
  franceBudgetCents: number | null;
}

export interface VendorFacts {
  id: string;
  wedding: Wedding;
  name: string;
}

export interface PaymentFacts {
  vendorId: string;
  amountCents: number;
}

export interface ExpenseFacts {
  id: string;
  wedding: Wedding;
  name: string;
  categoryId: string | null;
  vendorId: string | null;
  dayId: string | null;
  unitPriceCents: number | null;
  contractQty: number | null;
  perGuestPrice: boolean;
  adultOnly: boolean;
  childOnly: boolean;
  excluded: boolean;
  /** Null = `Standard`. */
  pricingRule: PricingRule | null;
  paidDirectlyCents: number | null;
}

export interface PriceTier {
  rule: PricingRule;
  minGuests: number;
  amountCents: number;
}

export interface Assumptions {
  /** Share of invited guests the estimate expects to come. */
  turnout: number;
  /** What a housed guest repays per night, in euros. Used when a line has no unit price of its own. */
  nightlyRepayment: number;
  /** Nights a guest living in France is expected to stay, out of two. */
  franceNights: number;
  /** The same for everyone else. */
  otherNights: number;
}

export interface BudgetInput {
  guests: GuestFacts[];
  days: DayFacts[];
  events: EventFacts[];
  categories: CategoryFacts[];
  vendors: VendorFacts[];
  payments: PaymentFacts[];
  expenses: ExpenseFacts[];
  tiers: PriceTier[];
  assumptions: Assumptions;
}
