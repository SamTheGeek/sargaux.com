/// <reference path="../.astro/types.d.ts" />
/// <reference types="astro/client" />

declare namespace App {
  interface Locals {
    guest?: string;
    guestId?: string; // Notion page ID (when notionBackend is enabled)
    eventInvitations?: ('nyc' | 'france')[];
    country?: string | null; // Guest List Country select — drives registry destination
    lang?: import('./content/strings').Lang;
    /** The site's text, with the edits made in /admin. Set by the middleware. */
    strings: import('./content/strings').SiteStrings;
  }
}

// Runtime env vars accessed via process.env (set in Netlify Dashboard — NEVER commit these)
declare namespace NodeJS {
  interface ProcessEnv {
    NOTION_API_KEY?: string;
    NOTION_GUEST_LIST_DB?: string; // Guest List database page ID
    NOTION_EVENT_CATALOG_DB?: string; // Event Catalog database page ID
    NOTION_RSVP_RESPONSES_DB?: string; // RSVP Responses database page ID
    CALENDAR_HMAC_SECRET?: string; // Signing secret for personalized calendar tokens (never commit)
    SESSION_HMAC_SECRET?: string; // Signing secret for sargaux_auth session cookies (never commit; do NOT reuse CALENDAR_HMAC_SECRET)
    RESEND_API_KEY?: string; // Resend transactional email API key (never commit)
    RESEND_FROM_ADDRESS?: string; // e.g. "Sargaux Wedding <hello@sargaux.com>"
    RESEND_ADMIN_SECRET?: string; // Bearer secret for admin + /api/warm endpoints (never commit)
    TEST_GUEST_LOGIN_SECRET?: string; // X-Test-Guest-Login header value that lets 🤖 bots log in on deploy previews (deploy-preview context only; never commit)
    DATABASE_URL_MCP?: string; // The MCP server's own restricted database login, from scripts/sql/mcp-role.sql (never commit)
    DATABASE_URL_VIEWER?: string; // The login behind the parents' apps, which reads five views and nothing else, from scripts/sql/viewer-role.sql (never commit)
    ADMIN_PREVIEW_HOST?: string; // The one preview hostname where /admin works, e.g. "admin--sargaux.netlify.app". Previews only
    CALENDAR_TEST_MODE?: string; // When "true", calendar endpoints use mock blob store (tests only — keep off in prod)
    GOOGLE_MAPS_STATIC_API_KEY?: string; // Google Maps Static API key (domain-restricted, visible in HTML)
    GOOGLE_ADDRESS_KEY?: string; // Google Address Validation key, limited to that API and capped per day. Unset means addresses aren't checked (never commit)
    JOY_EVENT_HANDLE?: string; // Joy registry event handle (withjoy.com/<handle>)
    JOY_EVENT_ID?: string; // Joy registry event ID for the GraphQL registry query
  }
}

interface ImportMetaEnv {
  // Feature flags (all optional, override defaults in src/config/features.ts)
  readonly FEATURE_GLOBAL_WEDDING_SITE_ENABLED?: string;
  readonly FEATURE_DEV_LOGIN_DELAY?: string;
  readonly FEATURE_GLOBAL_NOTION_BACKEND?: string;
  readonly FEATURE_GLOBAL_POSTGRES_BACKEND?: string;
  readonly FEATURE_GLOBAL_I18N?: string;
  readonly FEATURE_GLOBAL_CONTENT_LABELS_REMOVED?: string;
  readonly FEATURE_HOMEPAGE_TEASER?: string;
  readonly FEATURE_NYC_DETAILS_PAGE_CONSOLIDATED?: string;
  readonly FEATURE_NYC_SCHEDULE_PAGE?: string;
  readonly FEATURE_NYC_OPTIONAL_EVENTS?: string;
  readonly FEATURE_NYC_CALENDAR_SUBSCRIBE?: string;
  readonly FEATURE_NYC_MAP_EMBEDS?: string;
  readonly FEATURE_NYC_TRAVEL_BUS?: string;
  readonly FEATURE_NYC_TRAVEL_MTA?: string;
  readonly FEATURE_NYC_TRAVEL_MUSEUMS?: string;
  readonly FEATURE_NYC_WYTHE_SOLD_OUT?: string;
  readonly FEATURE_NYC_ARLO_SOLD_OUT?: string;
  readonly FEATURE_NYC_SEVILLE_SOLD_OUT?: string;
  readonly FEATURE_FRANCE_CALENDAR_SUBSCRIBE?: string;
  readonly FEATURE_FRANCE_OPTIONAL_EXCURSIONS?: string;
  readonly FEATURE_FRANCE_TRAVEL_RESTRUCTURED?: string;
  readonly FEATURE_FRANCE_ACCOMMODATION_REQUEST?: string;
  readonly FEATURE_FRANCE_EU_ALLERGENS?: string;
  readonly FEATURE_FRANCE_LOCATION_MAP?: string;
  readonly FEATURE_NYC_RSVP_ENABLED?: string;
  readonly FEATURE_NYC_RSVP_PREVIEW?: string;
  readonly FEATURE_NYC_PHOTO_GALLERY?: string;
  readonly FEATURE_NYC_RSVP_LOCKED?: string;
  /**
   * Test-only: swap the NYC photo manifests for a fixture gallery and serve
   * placeholder SVGs from /api/photos instead of resolving iCloud URLs. Set by
   * playwright.config.ts; never set it in netlify.toml.
   */
  readonly PHOTOS_TEST_FIXTURE?: string;
  readonly FEATURE_FRANCE_RSVP_ENABLED?: string;
  readonly FEATURE_FRANCE_STAYING_OVERVIEW?: string;
  readonly FEATURE_FRANCE_ROOM_TYPES?: string;
  readonly FEATURE_FRANCE_SCHEDULE_WEATHER?: string;
  readonly FEATURE_FRANCE_RSVP_FIRST_IN_EXPLORE?: string;
  readonly FEATURE_FRANCE_ROOM_COST?: string;
  readonly FEATURE_REGISTRY_ENABLED?: string;
  readonly FEATURE_GLOBAL_EMAIL_ENABLED?: string;
  readonly FEATURE_ADMIN_PLANNING?: string;
  readonly FEATURE_ADMIN_FILES?: string;
  readonly FEATURE_ADMIN_NEW_GROUPS?: string;
  readonly FEATURE_GLOBAL_RSVP_REQUIRE_ALL_EMAILS?: string;
  readonly FEATURE_GLOBAL_RSVP_DELETE_ENABLED?: string;
  readonly FEATURE_GLOBAL_RSVP_MAINTENANCE?: string;
  readonly FEATURE_GLOBAL_ENVELOPE_LOGIN?: string;
  readonly FEATURE_GLOBAL_TEST_GUEST_LOGIN?: string;
  readonly FEATURE_GLOBAL_PREVIEW_TEST_GUEST_LOGIN?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
