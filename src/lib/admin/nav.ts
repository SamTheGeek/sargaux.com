/** The admin menu. A page passes the `href` it belongs under as `section`. */
export const NAV = [
  ['Overview', '/admin'],
  ['Guests', '/admin/guests'],
  ['Households', '/admin/households'],
  ['RSVPs', '/admin/rsvps'],
  ['Events', '/admin/events'],
  ['Email', '/admin/email'],
  ['Budget', '/admin/budget'],
  ['Tasks', '/admin/tasks'],
  ['Gifts', '/admin/gifts'],
  ['Itinerary', '/admin/itinerary'],
  ['Planning', '/admin/planning'],
  ['Files', '/admin/files'],
  ['All tables', '/admin/data'],
  ['History', '/admin/history'],
  ['Security', '/admin/security'],
] as const;

export type Section = (typeof NAV)[number][1];
