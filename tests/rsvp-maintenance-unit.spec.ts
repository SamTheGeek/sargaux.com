import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { RSVP_MAINTENANCE_CODE, rsvpMaintenanceResponse } from '../src/lib/rsvp-maintenance';

test('paused RSVPs answer 503 with the code the form looks for', async () => {
  const response = rsvpMaintenanceResponse();
  expect(response.status).toBe(503);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toMatchObject({ code: RSVP_MAINTENANCE_CODE });
});

test('netlify.toml never sets the pause for production, where it would override the switch', () => {
  const [production] = readFileSync('netlify.toml', 'utf8').split('[context.deploy-preview.environment]');
  expect(production).not.toContain('FEATURE_GLOBAL_RSVP_MAINTENANCE');
});
