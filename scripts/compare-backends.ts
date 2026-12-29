#!/usr/bin/env tsx
/**
 * Asks the old site (Notion, live) and the new one (Postgres) the same questions
 * for every guest and reports every answer that differs: logins, household,
 * invitations, RSVPs, events and the calendar file.
 *
 *   npx tsx scripts/compare-backends.ts               the database on this Mac
 *   npx tsx scripts/compare-backends.ts --to test     sargaux.com-test on Neon
 *   npx tsx scripts/compare-backends.ts --to live     the live database
 *
 * It reads only. Every request to Notion goes through `fromCopy` below, which
 * refuses anything but a lookup, and the Postgres side calls no store function
 * that writes.
 *
 * A difference is "decided" when `scripts/input/import-corrections.json` has an
 * entry for that guest or someone in their household. The rest need explaining.
 * The report goes to `scripts/output/` (gitignored), because it names guests.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { closeDb } from '../src/db/client';
import { buildICS } from '../src/lib/calendar';
import { DEFAULT_CORRECTIONS } from '../src/lib/import/corrections';
import { getDefaultLocale } from '../src/lib/locale-routing';
import * as notion from '../src/lib/notion';
import { memberAttendedResponse } from '../src/lib/rsvp-attendance';
import type { Wedding } from '../src/lib/store/contract';
import * as postgres from '../src/lib/store/postgres';
import { isTestGuest } from '../src/lib/test-guests';
import type { GuestRecord } from '../src/types';

const TARGETS = { local: 'DATABASE_URL', test: 'NEON_TEST_DIRECT_URL', live: 'NEON_LIVE_DIRECT_URL' } as const;
const { values: options } = parseArgs({ options: { to: { type: 'string', default: 'local' } } });
const target = options.to;
if (!Object.hasOwn(TARGETS, target)) throw new Error('Use --to local, --to test or --to live.');
if (existsSync('.env.local')) process.loadEnvFile('.env.local');
const url = process.env[TARGETS[target as keyof typeof TARGETS]];
if (!url) throw new Error(`${TARGETS[target as keyof typeof TARGETS]} is not set.`);
if (target === 'local' && !['localhost', '127.0.0.1'].includes(new URL(url).hostname)) {
  throw new Error('DATABASE_URL does not point at this Mac. Use --to test or --to live.');
}
process.env.DATABASE_URL = url;

// ── Notion, for reading only ─────────────────────────────────────────────────
// Each table is read once, whole. The lookups `notion.ts` makes are then answered
// from that copy, by the same rules, so a run takes seconds instead of half an hour.
interface Page { id: string; properties: Record<string, any> }
const realFetch = globalThis.fetch;
const tables = new Map<string, Promise<Page[]>>();
let requests = 0;

async function wholeTable(id: string): Promise<Page[]> {
  const pages: Page[] = [];
  for (let cursor: string | undefined, more = true; more; ) {
    requests++;
    const response = await realFetch(`https://api.notion.com/v1/databases/${id}/query`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.NOTION_API_KEY}`, 'Content-Type': 'application/json', 'Notion-Version': '2022-06-28' },
      body: JSON.stringify({ page_size: 100, start_cursor: cursor }),
    });
    if (!response.ok) throw new Error(`Notion answered ${response.status}.`);
    const data = (await response.json()) as { results: Page[]; has_more: boolean; next_cursor: string };
    pages.push(...data.results);
    more = data.has_more;
    cursor = data.next_cursor;
  }
  return pages;
}
const table = (id: string) => {
  if (!tables.has(id)) tables.set(id, wholeTable(id));
  return tables.get(id)!;
};

const plain = (parts: { plain_text: string }[]) => parts.map((part) => part.plain_text).join('').toLowerCase();
function matches(page: Page, filter: any): boolean {
  if (!filter) return true;
  if (filter.and) return filter.and.every((one: unknown) => matches(page, one));
  if (filter.or) return filter.or.some((one: unknown) => matches(page, one));
  const value = page.properties[filter.property];
  if (filter.relation?.contains) return value.relation.some((one: { id: string }) => one.id === filter.relation.contains);
  if (filter.select?.equals) return value.select?.name === filter.select.equals;
  if (filter.title?.contains) return plain(value.title).includes(filter.title.contains.toLowerCase());
  if (filter.rich_text?.contains) return plain(value.rich_text).includes(filter.rich_text.contains.toLowerCase());
  throw new Error(`Can't answer this Notion filter: ${JSON.stringify(filter)}`);
}

globalThis.fetch = async function fromCopy(input, init) {
  const address = input instanceof Request ? input.url : String(input);
  const { hostname, pathname } = new URL(address);
  const method = (init?.method ?? 'GET').toUpperCase();
  const reply = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
  const queried = pathname.match(/^\/v1\/databases\/([^/]+)\/query$/);
  if (hostname === 'api.notion.com' && method === 'POST' && queried) {
    const { filter, sorts, start_cursor: cursor, page_size: size = 100 } = JSON.parse(String(init?.body));
    let found = (await table(queried[1])).filter((page) => matches(page, filter));
    for (const { property, direction } of [...(sorts ?? [])].reverse()) {
      const date = (page: Page) => page.properties[property]?.date?.start ?? '';
      found = found.toSorted((a, b) => (direction === 'descending' ? date(b).localeCompare(date(a)) : date(a).localeCompare(date(b))));
    }
    const from = Number(cursor ?? 0);
    const more = from + size < found.length;
    return reply({ object: 'list', results: found.slice(from, from + size), has_more: more, next_cursor: more ? String(from + size) : null });
  }
  const page = pathname.match(/^\/v1\/pages\/([^/]+)$/);
  if (hostname === 'api.notion.com' && method === 'GET' && page) {
    const guest = (await table(process.env.NOTION_GUEST_LIST_DB!)).find((one) => one.id === page[1]);
    if (guest) return reply(guest);
    // Not a guest: an event's day, say. One plain read.
    requests++;
    return realFetch(address, init);
  }
  throw new Error(`Blocked: ${method} ${hostname}${pathname}`);
};

// ── The questions ────────────────────────────────────────────────────────────
type Store = Pick<
  typeof notion,
  'findGuestsByName' | 'findHouseholdByEnvelopeName' | 'getGuestParty' | 'getAttendingEvents' | 'getGuestEvents' | 'getLatestRSVPForParty'
>;

/** What `POST /api/login` does with a typed name. */
async function login(store: Store, name: string): Promise<string> {
  const exact = await store.findGuestsByName(name);
  const found = (exact.length > 0 ? exact : ((await store.findHouseholdByEnvelopeName(name)) ?? [])).filter(
    (guest) => guest.eventInvitations.length > 0
  );
  if (found.length === 0) return 'refused';
  if (new Set(found.map((guest) => guest.name)).size < found.length) return 'refused, same names';
  return found.map((guest) => guest.id).sort().join(' ');
}

/** Names a guest might type. */
function namesFor(guest: GuestRecord, party: GuestRecord[]): string[] {
  const surname = guest.lastName ?? '';
  const names = [
    guest.name,
    ` ${guest.name.toUpperCase()}  `,
    guest.invitationTitle,
    ...(guest.envelopeNames ?? []),
    ...(guest.aka ?? []),
    ...(guest.aka ?? []).map((alias) => `${alias} ${surname}`),
    guest.firstName,
    `${party.map((member) => member.firstName ?? '').join(' ')} ${surname}`,
  ];
  return [...new Set(names.filter((name): name is string => Boolean(name?.trim())))];
}

const shown = (guest: GuestRecord) => ({
  name: guest.name, normalizedName: guest.normalizedName, invitations: [...guest.eventInvitations].sort(), country: guest.country ?? null,
  isPlusOne: guest.isPlusOne, isBaby: guest.isBaby ?? false, email: guest.email ?? null, firstName: guest.firstName ?? null, lastName: guest.lastName ?? null,
  envelopeNames: guest.envelopeNames ?? [], aka: guest.aka ?? [], invitationTitle: guest.invitationTitle ?? null, isTest: Boolean(guest.isTestGuest),
  nycInvite: guest.nycInviteStatus ?? null, franceSaveTheDate: guest.franceSaveTheDateStatus ?? null,
});

/** This guest's own answer, and what the form fills in around it. */
async function reply(store: Store, guest: GuestRecord, party: GuestRecord[], wedding: Wedding) {
  const response = await store.getLatestRSVPForParty(party.map((member) => member.id).sort(), wedding);
  if (!response) return null;
  return {
    attending: memberAttendedResponse(response, guest),
    party: party.filter((member) => memberAttendedResponse(response, member)).map((member) => member.id).sort(),
    status: response.status,
    events: [...(response.eventsAttending ?? [])].sort(),
    dietary: response.dietary?.trim() || null,
    message: response.message?.trim() || null,
    details: response.details ?? null,
  };
}

const sorted = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(sorted)
    : value && typeof value === 'object'
      ? Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, sorted(v)]))
      : value;
const text = (value: unknown) => JSON.stringify(sorted(value));

interface Difference { check: string; guest: string; old: unknown; new: unknown; decided: boolean }
const differences: Difference[] = [];
const compared = new Map<string, number>();

const [oldGuests, newGuests] = await Promise.all([notion.fetchAllGuests(), postgres.fetchAllGuests()]);
const newById = new Map(newGuests.map((guest) => [guest.id, guest]));
const oldById = new Map(oldGuests.map((guest) => [guest.id, guest]));
const corrected = new Set(
  existsSync(DEFAULT_CORRECTIONS) ? Object.keys(JSON.parse(readFileSync(DEFAULT_CORRECTIONS, 'utf8')).guests ?? {}) : []
);
const compare = (check: string, people: string[], label: string, old: unknown, fresh: unknown) => {
  compared.set(check, (compared.get(check) ?? 0) + 1);
  if (text(old) !== text(fresh)) differences.push({ check, guest: label, old, new: fresh, decided: people.some((id) => corrected.has(id)) });
};

for (const wedding of ['nyc', 'france'] as const) {
  const [old, fresh] = await Promise.all([notion.getEventCatalog(wedding), postgres.getEventCatalog(wedding)]);
  compare('event list', [], wedding, old, fresh);
}

for (const id of new Set([...oldById.keys(), ...newById.keys()])) {
  const old = oldById.get(id);
  const fresh = newById.get(id);
  const label = `${(old ?? fresh)!.name} (${id})`;
  compare('on the guest list', [id], label, Boolean(old), Boolean(fresh));
  if (!old || !fresh) continue;

  const [oldParty, newParty] = [await notion.getGuestParty(id), await postgres.getGuestParty(id)];
  const people = [...oldParty, ...newParty].map((member) => member.id);
  const ids = (party: GuestRecord[]) => party.map((member) => member.id).sort();
  const [before, after] = [shown(old), shown(fresh)];
  for (const field of Object.keys(before) as (keyof typeof before)[]) compare(`guest: ${field}`, people, label, before[field], after[field]);
  compare('household', people, label, ids(oldParty), ids(newParty));

  for (const name of new Set([...namesFor(old, oldParty), ...namesFor(fresh, newParty)])) {
    compare('login', people, `${label} typing ${JSON.stringify(name)}`, await login(notion, name), await login(postgres, name));
  }
  // The browser tests reset the test guests' replies all day, so those never match a copy.
  if (isTestGuest(old)) continue;
  for (const wedding of new Set([...old.eventInvitations, ...fresh.eventInvitations])) {
    compare(`RSVP: ${wedding}`, people, label, await reply(notion, old, oldParty, wedding), await reply(postgres, fresh, newParty, wedding));
    // On purpose: the new form leaves out household members who aren't invited to that wedding.
    compare(`people on the ${wedding} form`, people, label, ids(oldParty.filter((member) => member.eventInvitations.includes(wedding))), ids(await postgres.getRsvpParty(id, wedding)));
  }
  // Someone invited to both weddings may get them in the other order, which nobody sees.
  const eventIds = (events: { id: string }[]) => events.map((event) => event.id).sort();
  compare('events offered', people, label, eventIds(await notion.getGuestEvents(id)), eventIds(await postgres.getGuestEvents(id)));
  const calendar = async (store: Store, guest: GuestRecord) =>
    buildICS(await store.getAttendingEvents(id), getDefaultLocale(guest.country)).replace(/^(DTSTAMP.*|END:VCALENDAR)(\r?\n|$)/gm, '').split(/BEGIN:(?=VEVENT|VTIMEZONE)/).sort();
  compare('calendar file', people, label, await calendar(notion, old), await calendar(postgres, fresh));
}
await closeDb();

const checks = [...compared].map(([check, count]) => {
  const found = differences.filter((difference) => difference.check === check);
  return { check, compared: count, decided: found.filter((one) => one.decided).length, unexplained: found.filter((one) => !one.decided).length };
});
console.table(checks);
const report = `scripts/output/compare-backends-${target}-${new Date().toISOString().replace(/[-:]|\..*/g, '')}.json`;
writeFileSync(report, JSON.stringify({ guests: { notion: oldGuests.length, postgres: newGuests.length }, checks, differences }, null, 2));
console.log(`${requests} reads from Notion. Report: ${report}`);
