/**
 * The build-time flags the store needs, readable outside Vite as well.
 *
 * `src/config/features.ts` can only be loaded in code Vite has compiled. The
 * scheduled functions in `netlify/functions/`, the tsx scripts and the unit
 * tests are not: there `import.meta.env` is undefined, so these read
 * `process.env` instead.
 *
 * Netlify does not pass `netlify.toml` variables to functions. Set
 * FEATURE_GLOBAL_POSTGRES_BACKEND in the Netlify dashboard for Builds **and**
 * Functions, or the scheduled calendar refresh keeps reading Notion and
 * overwrites live calendars with old answers.
 */
function read(compiled: () => unknown, name: string): boolean | undefined {
  let value: unknown;
  try {
    value = compiled();
  } catch {
    value = process.env[name];
  }
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return undefined;
}

// Each reference must stay static, or Vite cannot replace it.
export const postgresBackend = (): boolean =>
  read(() => import.meta.env.FEATURE_GLOBAL_POSTGRES_BACKEND, 'FEATURE_GLOBAL_POSTGRES_BACKEND') ?? false;

/** Same rule as `features.nyc.rsvpLocked`: follows the photo gallery unless set. */
export const nycRsvpsClosed = (): boolean =>
  read(() => import.meta.env.FEATURE_NYC_RSVP_LOCKED, 'FEATURE_NYC_RSVP_LOCKED') ??
  read(() => import.meta.env.FEATURE_NYC_PHOTO_GALLERY, 'FEATURE_NYC_PHOTO_GALLERY') ??
  false;

/** `features.global.emailEnabled`. While off, nothing may be sent to anyone. */
export const emailEnabled = (): boolean =>
  read(() => import.meta.env.FEATURE_GLOBAL_EMAIL_ENABLED, 'FEATURE_GLOBAL_EMAIL_ENABLED') ?? false;

/** `features.admin`: tabs and options Sam and Margaux don't use for now. */
export const adminPlanning = (): boolean => read(() => import.meta.env.FEATURE_ADMIN_PLANNING, 'FEATURE_ADMIN_PLANNING') ?? false;
export const adminFiles = (): boolean => read(() => import.meta.env.FEATURE_ADMIN_FILES, 'FEATURE_ADMIN_FILES') ?? false;
export const newGroups = (): boolean => read(() => import.meta.env.FEATURE_ADMIN_NEW_GROUPS, 'FEATURE_ADMIN_NEW_GROUPS') ?? false;
