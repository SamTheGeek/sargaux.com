/** What a tool is, and the few things most tools share. */
import type { z } from 'astro/zod';
import type { Site } from '../admin/site';
import type { Sender } from '../guest-email';
import type { Scope } from '../oauth/config';
import type { McpCaller } from '../oauth/verify';
import type { ChangeResult } from '../store/contract';

export interface ToolContext {
  caller: McpCaller;
  site: Site;
  sendEmail: Sender;
}

export interface ToolOutput {
  data: Record<string, unknown>;
  /** Rebuilt once the change is saved. */
  calendarGuestIds?: string[];
  /** Cached pages are cleared once the change is saved. */
  pagesStale?: boolean;
}

export interface Tool {
  name: string;
  title: string;
  description: string;
  scope: Scope;
  input: z.ZodType;
  /** Can overwrite something. Apps ask before running these. */
  destructive: boolean;
  /** Reaches people outside our own data. */
  openWorld: boolean;
  run(input: never, context: ToolContext): Promise<ToolOutput>;
}

type Definition<S extends z.ZodType> = Omit<Tool, 'input' | 'run' | 'scope' | 'destructive' | 'openWorld'> & {
  input: S;
  run(input: z.output<S>, context: ToolContext): Promise<ToolOutput>;
};

export const readTool = <S extends z.ZodType>(tool: Definition<S>): Tool => ({
  scope: 'wedding:read',
  destructive: false,
  openWorld: false,
  ...tool,
});

/** For parents. Reads only the `viewer_…` views: its database login can see nothing else. */
export const viewerTool = <S extends z.ZodType>(tool: Definition<S>): Tool => ({ ...readTool(tool), scope: 'guests:read' });

export const changeTool = <S extends z.ZodType>(
  tool: Definition<S> & { destructive?: boolean; openWorld?: boolean }
): Tool => ({ scope: 'wedding:write', destructive: true, openWorld: false, ...tool });

/** The answer to every finished change. */
export const changed = (result: ChangeResult & { id?: string }, summary?: string): ToolOutput => ({
  data: {
    done: true,
    ...(summary && { summary }),
    ...(result.id && { id: result.id }),
    batchId: result.batchId,
    warnings: result.warnings,
    undo: 'Call undo_change with this batchId.',
  },
  calendarGuestIds: result.calendarGuestIds,
  pagesStale: result.pagesStale,
});

export const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}… (${text.length} characters)` : text);

export const isoTime = (date: Date | null): string | null => date?.toISOString() ?? null;
