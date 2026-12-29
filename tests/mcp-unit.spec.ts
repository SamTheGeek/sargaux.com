import { expect, test } from '@playwright/test';
import { z } from 'astro/zod';
import { TOOLS } from '../src/lib/mcp/server';
import { VIEWER_TOOLS } from '../src/lib/mcp/viewer-tools';

test('tool definitions meet what Claude and ChatGPT ask for, and offer nothing forbidden', () => {
  for (const tools of [TOOLS, VIEWER_TOOLS]) expect(new Set(tools.map((tool) => tool.name)).size).toBe(tools.length);
  expect(new Set(VIEWER_TOOLS.map((tool) => tool.scope))).toEqual(new Set(['guests:read']));
  for (const tool of [...TOOLS, ...VIEWER_TOOLS]) {
    expect(tool.name).toMatch(/^[a-z_]{3,64}$/);
    expect(tool.name).not.toMatch(/delete|remove|passkey|access|export|approve|send_guest/);
    expect(tool.title, tool.name).toBeTruthy();
    expect(tool.description, tool.name).toMatch(/^Use this/);
    if (tool.scope !== 'wedding:write') expect(tool.destructive || tool.openWorld, tool.name).toBe(false);
    // Unknown fields are refused, so a misspelt one is never silently ignored.
    expect(z.toJSONSchema(tool.input, { io: 'input' }), tool.name).toMatchObject({ type: 'object', additionalProperties: false });
  }
});
