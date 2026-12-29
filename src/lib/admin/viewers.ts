/**
 * People who may connect Claude or ChatGPT to look at guests and RSVPs, such as our
 * parents. Each is one of the guests, chosen from the list, so no name is ever typed
 * into the code. What they can see is in `src/lib/mcp/viewer-tools.ts`.
 */
import { randomBytes } from 'node:crypto';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { getDb } from '../../db/client';
import { admins, guests } from '../../db/schema';
import { normalize } from '../normalize';
import type { AdminSession } from '../store/contract';
import { fullName } from '../store/snapshot';
import { isTestGuest } from '../test-guests';
import { endAllAccess } from './access-list';
import { logAccess } from './audit';
import { createEnrollmentLink, type EnrollmentLink } from './enrollment';
import type { Site } from './site';

const MOST_FOUND = 20;

/** Real guests only: nobody removed, working the wedding or invented for tests. */
const eligible = () => and(isNull(guests.removedAt), eq(guests.isStaff, false), eq(guests.isTest, false));
const isReal = (name: string) => name !== '' && !isTestGuest({ name, normalizedName: normalize(name) });

export interface Candidate {
  id: string;
  name: string;
  groups: string[];
  /** Already has access, as an admin or a viewer. */
  linked: boolean;
}

export async function findCandidates(search: string): Promise<Candidate[]> {
  const words = normalize(search);
  if (words.length < 2) return [];
  const rows = await getDb()
    .select({ guest: guests, adminId: admins.id })
    .from(guests)
    .leftJoin(admins, and(eq(admins.guestId, guests.id), isNull(admins.disabledAt)))
    .where(eligible())
    .orderBy(asc(guests.lastName), asc(guests.firstName), asc(guests.id));
  return rows
    .map(({ guest, adminId }) => ({ id: guest.id, name: fullName(guest), aka: guest.aka, groups: guest.groups, linked: adminId !== null }))
    .filter(({ name, aka }) => isReal(name) && [name, ...aka].some((text) => normalize(text).includes(words)))
    .slice(0, MOST_FOUND)
    .map(({ aka: _, ...candidate }) => candidate);
}

/** A one-time link for this guest, or null if they can't be chosen. Someone removed before gets their old row back, with nothing on it. */
export async function addViewer(site: Site, guestId: string, by: AdminSession): Promise<EnrollmentLink | null> {
  const id = await getDb().transaction(async (tx) => {
    const [guest] = await tx.select().from(guests).where(and(eq(guests.id, guestId), eligible()));
    const name = guest ? fullName(guest) : '';
    if (!isReal(name)) return null;
    await tx
      .insert(admins)
      .values({ name, role: 'viewer', guestId, webauthnUserId: new Uint8Array(randomBytes(32)), disabledAt: new Date() })
      .onConflictDoNothing({ target: admins.guestId });
    // Only a row that is switched off: an admin or a current viewer is left alone.
    const [row] = await tx
      .select({ id: admins.id, role: admins.role, disabledAt: admins.disabledAt })
      .from(admins)
      .where(eq(admins.guestId, guestId))
      .for('update');
    if (row.role !== 'viewer' || !row.disabledAt) return null;
    await tx.update(admins).set({ name, disabledAt: null }).where(eq(admins.id, row.id));
    await logAccess(tx, { action: 'access.viewer-added', adminId: by.adminId, table: 'admins', rowKey: row.id, detail: { name } });
    return row.id;
  });
  return id === null ? null : createEnrollmentLink(getDb(), site, id, by.adminId);
}

/** Everything they had stops working at once. Never touches an admin. */
export async function removeViewer(id: string, by: AdminSession): Promise<boolean> {
  return getDb().transaction(async (tx) => {
    const [row] = await tx
      .update(admins)
      .set({ disabledAt: new Date() })
      .where(and(eq(admins.id, id), eq(admins.role, 'viewer'), isNull(admins.disabledAt)))
      .returning({ name: admins.name });
    if (!row) return false;
    await endAllAccess(tx, id);
    await logAccess(tx, { action: 'access.viewer-removed', adminId: by.adminId, table: 'admins', rowKey: id, detail: { name: row.name } });
    return true;
  });
}
