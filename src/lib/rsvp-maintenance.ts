/**
 * What the RSVP API answers while `features.global.rsvpMaintenance` is on.
 * Safe to import from the browser: the form uses the code to show the notice.
 */
export const RSVP_MAINTENANCE_CODE = 'rsvp-maintenance';

export function rsvpMaintenanceResponse(): Response {
  return new Response(
    JSON.stringify({ error: 'RSVPs are paused for maintenance. Please try again later.', code: RSVP_MAINTENANCE_CODE }),
    {
      status: 503,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Retry-After': '3600' },
    }
  );
}
