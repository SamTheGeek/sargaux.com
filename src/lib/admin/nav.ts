import { adminFiles, adminPlanning } from '../store/flags';

/** The admin menu. A page passes the `href` it belongs under as `section`. */
export const NAV = [
  ['Overview', '/admin'],
  ['Guests', '/admin/guests'],
  ['Households', '/admin/households'],
  ['RSVPs', '/admin/rsvps'],
  ['Events', '/admin/events'],
  ['Email', '/admin/email'],
  ['Budget', '/admin/budget'],
  ['Housing', '/admin/housing'],
  ['Gifts', '/admin/gifts'],
  ['Planning', '/admin/planning'],
  ['Files', '/admin/files'],
  ['All tables', '/admin/data'],
  ['History', '/admin/history'],
  ['Security', '/admin/security'],
] as const;

export type Section = (typeof NAV)[number][1];

/** Tabs that are turned off. Their pages still open, so links to them keep working. */
const OFF: Partial<Record<Section, () => boolean>> = {
  '/admin/planning': () => !adminPlanning(),
  '/admin/files': () => !adminFiles(),
};
export const isShown = (section: string): boolean => !OFF[section as Section]?.();
