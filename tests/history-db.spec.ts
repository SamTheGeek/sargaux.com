import { eq, sql } from 'drizzle-orm';
import { auditLog, households, rsvpSubmissions } from '../src/db/schema';
import { expect, test } from './helpers-db';

test('submissions keep what was sent: only notes can change', async ({ db }) => {
  const [household] = await db.insert(households).values({}).returning();
  const [row] = await db
    .insert(rsvpSubmissions)
    .values({ wedding: 'france', householdId: household.id, kind: 'reply', channel: 'website', status: 'Declined', payload: {} })
    .returning();
  const own = eq(rsvpSubmissions.id, row.id);

  await db.update(rsvpSubmissions).set({ notes: 'Called to confirm' }).where(own);
  await expect(db.update(rsvpSubmissions).set({ message: 'x' }).where(own)).rejects.toThrow();
  await expect(db.delete(rsvpSubmissions).where(own)).rejects.toThrow();
  expect((await db.select().from(rsvpSubmissions))[0]).toMatchObject({ notes: 'Called to confirm', message: null });
});

test('the audit log cannot be rewritten or deleted', async ({ db }) => {
  await db.insert(auditLog).values({
    channel: 'script', action: 'test', tableName: 'guests', rowKey: 'x', batchId: sql`gen_random_uuid()`,
  });
  await expect(db.update(auditLog).set({ action: 'other' })).rejects.toThrow();
  await expect(db.delete(auditLog)).rejects.toThrow();
  expect(await db.select().from(auditLog)).toHaveLength(1);
});
