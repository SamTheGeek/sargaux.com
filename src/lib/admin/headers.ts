/** `/admin`, its endpoints and the OAuth pages. `/x`, `/x/…`, never `/xfoo`. */
export function isAdminAreaPath(pathname: string): boolean {
  return /^\/(admin|api\/admin|oauth)(\/|$)/.test(pathname);
}

export function setAdminAreaHeaders(headers: Headers): void {
  headers.set('Cache-Control', 'private, no-store');
  headers.set('X-Robots-Tag', 'noindex, nofollow');
  // Not `no-referrer`: that can blank the Origin header our own POSTs are checked by.
  headers.set('Referrer-Policy', 'same-origin');
  headers.set('X-Content-Type-Options', 'nosniff');
  // Enforced, unlike the guest site's report-only policy: a framed approve button could be clickjacked.
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Content-Security-Policy', "frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'");
}
