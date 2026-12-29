import { expect, test } from '@playwright/test';
import { z } from 'astro/zod';
import { TOOLS } from '../src/lib/mcp/server';

test('tool definitions meet what Claude and ChatGPT ask for, and offer nothing forbidden', () => {
  expect(new Set(TOOLS.map((tool) => tool.name)).size).toBe(TOOLS.length);
  for (const tool of TOOLS) {
    expect(tool.name).toMatch(/^[a-z_]{3,64}$/);
    expect(tool.name).not.toMatch(/delete|remove|passkey|access|export|approve|send_guest/);
    expect(tool.title, tool.name).toBeTruthy();
    expect(tool.description, tool.name).toMatch(/^Use this/);
    if (tool.scope === 'wedding:read') expect(tool.destructive || tool.openWorld, tool.name).toBe(false);
    // Unknown fields are refused, so a misspelt one is never silently ignored.
    expect(z.toJSONSchema(tool.input, { io: 'input' }), tool.name).toMatchObject({ type: 'object', additionalProperties: false });
  }
});
