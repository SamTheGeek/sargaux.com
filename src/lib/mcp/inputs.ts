/** The pieces of input that several reading tools share. */
import { z } from 'astro/zod';

export const id = z.guid();
export const wedding = z.enum(['nyc', 'france']);
export const search = z.string().trim().min(2).max(100);
export const page = {
  limit: z.int().min(1).max(100).default(50),
  offset: z.int().min(0).max(100_000).default(0),
};

export const paged = <T>(rows: T[], { limit, offset }: { limit: number; offset: number }) => ({
  total: rows.length,
  ...(offset + limit < rows.length && { nextOffset: offset + limit }),
  rows: rows.slice(offset, offset + limit),
});

/** Contact details come a few people at a time, never as a list of everyone. */
export const MAX_CONTACTS = 25;
