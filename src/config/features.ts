// src/config/features.ts

/**
 * Feature flags for build-time control of site features.
 *
 * Each flag reads a static import.meta.env reference so Vite can replace
 * it at build time. Set env vars in netlify.toml or the shell:
 *
 *   FEATURE_GLOBAL_WEDDING_SITE_ENABLED=true npm run dev
 *
 * Changes require a rebuild to take effect.
 */

/** Helper: env var to boolean. Vite may replace with string or boolean. */
function flag(value: string | boolean | undefined, fallback: boolean): boolean {
  if (value === 'true' || value === true) return true;
  if (value === 'false' || value === false) return false;
  return fallback;
}

type FeatureFlags = {
  global: {
    weddingSiteEnabled: boolean;
    notionBackend: boolean;
    /** Read and write guests, RSVPs and events in Postgres instead of Notion. Turning it off is the rollback. */
    postgresBackend: boolean;
    i18n: boolean;
    contentLabelsRemoved: boolean;
    emailEnabled: boolean;
    rsvpRequireAllEmails: boolean;
    /** When true, authenticated guests may DELETE /api/rsvp (local/test only). */
    rsvpDeleteEnabled: boolean;
    /**
     * Closes RSVPs for both weddings with a notice, so nothing changes while
     * guest data is copied between backends (docs/rollback-to-notion.md).
     */
    rsvpMaintenance: boolean;
    /** Accept envelope names and first-name combinations at login. */
    envelopeLogin: boolean;
    /**
     * Allow the synthetic 🤖 test guests to log in. Off in production and on
     * deploy previews; on for `npm run dev` and the Playwright server.
     */
    testGuestLogin: boolean;
    /**
     * Deploy previews only: allow the 🤖 test guests to log in when the request
     * also carries the `X-Test-Guest-Login` secret header (see
     * src/lib/test-guest-login.ts). Unlocks nothing on its own.
     */
    previewTestGuestLogin: boolean;
  };
  admin: {
    /** Show the Planning tab. */
    planning: boolean;
    /** Show the Files tab. */
    files: boolean;
    /** Allow new guest groups. The existing ones can always be chosen. */
    newGroups: boolean;
  };
  dev: {
    loginDelay: boolean; // Adds 2s artificial delay to login so the loading animation is visible
  };
  homepage: {
    teaser: boolean;
  };
  nyc: {
    detailsPageConsolidated: boolean;
    schedulePage: boolean;
    optionalEvents: boolean;
    calendarSubscribe: boolean;
    mapEmbeds: boolean;
    travelBus: boolean;
    travelMta: boolean;
    travelMuseums: boolean;
    wytheSoldOut: boolean;
    arloSoldOut: boolean;
    sevilleSoldOut: boolean;
    rsvpEnabled: boolean;
    rsvpPreview: boolean;
    /** Photo galleries on /nyc and /nyc/photos/[gallery]. Off in production; on in dev and deploy previews. */
    photoGallery: boolean;
    /**
     * Post-event RSVP lock: the NYC form and API are closed, and the header
     * RSVP button links to the saved confirmation for parties that have one.
     * Follows `photoGallery` (the post-event gate) unless set explicitly.
     */
    rsvpLocked: boolean;
  };
  france: {
    calendarSubscribe: boolean;
    optionalExcursions: boolean;
    travelRestructured: boolean;
    accommodationRequest: boolean;
    euAllergens: boolean;
    locationMap: boolean;
    rsvpEnabled: boolean;
    stayingOverview: boolean;
    roomTypes: boolean;
    scheduleWeather: boolean;
    rsvpFirstInExplore: boolean;
    roomCost: boolean;
  };
  registry: {
    enabled: boolean;
  };
};

// The NYC post-event gate. Shared by the galleries and the RSVP lock, which
// defaults to it so turning the galleries on closes RSVPs in the same deploy.
const nycPhotoGallery = flag(import.meta.env.FEATURE_NYC_PHOTO_GALLERY, false) || import.meta.env.DEV;

// Each import.meta.env.* reference must be static so Vite replaces it at build time.
// Dynamic access like import.meta.env[key] does NOT work with Vite's static replacement.
const features: FeatureFlags = {
  global: {
    weddingSiteEnabled: flag(import.meta.env.FEATURE_GLOBAL_WEDDING_SITE_ENABLED, false) || import.meta.env.DEV,
    notionBackend: flag(import.meta.env.FEATURE_GLOBAL_NOTION_BACKEND, false),
    postgresBackend: flag(import.meta.env.FEATURE_GLOBAL_POSTGRES_BACKEND, false),
    i18n: flag(import.meta.env.FEATURE_GLOBAL_I18N, false),
    contentLabelsRemoved: flag(import.meta.env.FEATURE_GLOBAL_CONTENT_LABELS_REMOVED, false),
    emailEnabled: flag(import.meta.env.FEATURE_GLOBAL_EMAIL_ENABLED, false),
    rsvpRequireAllEmails: flag(import.meta.env.FEATURE_GLOBAL_RSVP_REQUIRE_ALL_EMAILS, false),
    rsvpDeleteEnabled: flag(import.meta.env.FEATURE_GLOBAL_RSVP_DELETE_ENABLED, false),
    // Not in netlify.toml's [build.environment] on purpose: it is turned on for an
    // hour from Netlify's settings, and a value in the file could override that.
    rsvpMaintenance: flag(import.meta.env.FEATURE_GLOBAL_RSVP_MAINTENANCE, false),
    envelopeLogin: flag(import.meta.env.FEATURE_GLOBAL_ENVELOPE_LOGIN, false),
    // Deliberately NOT listed in netlify.toml's deploy-preview environment:
    // previews are shareable URLs, so the bots must be refused there too.
    testGuestLogin: flag(import.meta.env.FEATURE_GLOBAL_TEST_GUEST_LOGIN, false) || import.meta.env.DEV,
    // Set ONLY in netlify.toml's deploy-preview environment. Safe there because
    // it merely enables the secret-header check in src/lib/test-guest-login.ts.
    previewTestGuestLogin: flag(import.meta.env.FEATURE_GLOBAL_PREVIEW_TEST_GUEST_LOGIN, false),
  },
  // `src/lib/store/flags.ts` reads the same three for code outside Vite.
  admin: {
    planning: flag(import.meta.env.FEATURE_ADMIN_PLANNING, false),
    files: flag(import.meta.env.FEATURE_ADMIN_FILES, false),
    newGroups: flag(import.meta.env.FEATURE_ADMIN_NEW_GROUPS, false),
  },
  dev: {
    loginDelay: flag(import.meta.env.FEATURE_DEV_LOGIN_DELAY, false),
  },
  homepage: {
    teaser: flag(import.meta.env.FEATURE_HOMEPAGE_TEASER, false),
  },
  nyc: {
    detailsPageConsolidated: flag(import.meta.env.FEATURE_NYC_DETAILS_PAGE_CONSOLIDATED, false),
    schedulePage: flag(import.meta.env.FEATURE_NYC_SCHEDULE_PAGE, true),
    optionalEvents: flag(import.meta.env.FEATURE_NYC_OPTIONAL_EVENTS, false),
    calendarSubscribe: flag(import.meta.env.FEATURE_NYC_CALENDAR_SUBSCRIBE, false),
    mapEmbeds: flag(import.meta.env.FEATURE_NYC_MAP_EMBEDS, false),
    travelBus: flag(import.meta.env.FEATURE_NYC_TRAVEL_BUS, false),
    travelMta: flag(import.meta.env.FEATURE_NYC_TRAVEL_MTA, false),
    travelMuseums: flag(import.meta.env.FEATURE_NYC_TRAVEL_MUSEUMS, false),
    wytheSoldOut: flag(import.meta.env.FEATURE_NYC_WYTHE_SOLD_OUT, false),
    arloSoldOut: flag(import.meta.env.FEATURE_NYC_ARLO_SOLD_OUT, false),
    sevilleSoldOut: flag(import.meta.env.FEATURE_NYC_SEVILLE_SOLD_OUT, false),
    rsvpEnabled: flag(import.meta.env.FEATURE_NYC_RSVP_ENABLED, false),
    rsvpPreview: flag(import.meta.env.FEATURE_NYC_RSVP_PREVIEW, false),
    photoGallery: nycPhotoGallery,
    rsvpLocked: flag(import.meta.env.FEATURE_NYC_RSVP_LOCKED, nycPhotoGallery),
  },
  france: {
    calendarSubscribe: flag(import.meta.env.FEATURE_FRANCE_CALENDAR_SUBSCRIBE, false),
    optionalExcursions: flag(import.meta.env.FEATURE_FRANCE_OPTIONAL_EXCURSIONS, false),
    travelRestructured: flag(import.meta.env.FEATURE_FRANCE_TRAVEL_RESTRUCTURED, false),
    accommodationRequest: flag(import.meta.env.FEATURE_FRANCE_ACCOMMODATION_REQUEST, false),
    euAllergens: flag(import.meta.env.FEATURE_FRANCE_EU_ALLERGENS, false),
    locationMap: flag(import.meta.env.FEATURE_FRANCE_LOCATION_MAP, false),
    rsvpEnabled: flag(import.meta.env.FEATURE_FRANCE_RSVP_ENABLED, false),
    stayingOverview: flag(import.meta.env.FEATURE_FRANCE_STAYING_OVERVIEW, false),
    // Village page "Room Types" cards (photos of the Village rooms and the
    // two train-car suites). On; set FEATURE_FRANCE_ROOM_TYPES=false to hide.
    roomTypes: flag(import.meta.env.FEATURE_FRANCE_ROOM_TYPES, true),
    // Weather box near the top of the Weekend page (/france/schedule).
    scheduleWeather: flag(import.meta.env.FEATURE_FRANCE_SCHEDULE_WEATHER, false),
    // France homepage Explore list: RSVP row at the top (true) or the bottom.
    rsvpFirstInExplore: flag(import.meta.env.FEATURE_FRANCE_RSVP_FIRST_IN_EXPLORE, true),
    // RSVP form: what each guest's room would cost, updated as nights are chosen.
    roomCost: flag(import.meta.env.FEATURE_FRANCE_ROOM_COST, false),
  },
  registry: {
    enabled: flag(import.meta.env.FEATURE_REGISTRY_ENABLED, false),
  },
};

export { features };

/**
 * Check if a feature is enabled by dot-path
 * @example isEnabled('nyc.calendarSubscribe')
 */
export function isEnabled(path: string): boolean {
  const parts = path.split('.');
  if (parts.length !== 2) {
    console.warn(`Invalid feature path: ${path}`);
    return false;
  }
  // @ts-expect-error - dynamic path access
  const value = features[parts[0]]?.[parts[1]];
  return value === true;
}

/**
 * Check if the full wedding site is enabled
 */
export function isSiteEnabled(): boolean {
  return features.global.weddingSiteEnabled;
}
