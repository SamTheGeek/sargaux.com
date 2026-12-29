import { AUTH_COOKIE_NAME, SESSION_MAX_AGE_SECONDS, createSessionToken } from '../auth';
import type { GuestStore } from '../store/contract';
import type { AccessContext } from './http';
import type { Site } from './site';

/**
 * Signs an admin in to the guest site as themselves, with the same cookie
 * `/api/login` issues. One way only: nothing reads this cookie to open `/admin`.
 * Best effort, because a guest-list outage must not keep an admin out.
 */
export async function issueGuestCookie(
  cookies: AccessContext['cookies'],
  site: Site,
  guestId: string | null,
  getGuestById: GuestStore['getGuestById']
): Promise<void> {
  if (!guestId) return;
  try {
    const guest = await getGuestById(guestId);
    if (!guest || guest.eventInvitations.length === 0) return;
    cookies.set(
      AUTH_COOKIE_NAME,
      createSessionToken(guest.name, guest.id, guest.eventInvitations, guest.country ?? null),
      { path: '/', httpOnly: true, secure: site.secure, sameSite: 'lax', maxAge: SESSION_MAX_AGE_SECONDS }
    );
  } catch (error) {
    console.error('Admin signed in without the guest cookie:', error);
  }
}
