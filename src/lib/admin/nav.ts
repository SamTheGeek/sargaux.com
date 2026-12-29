import { adminFiles, adminPlanning } from '../store/flags';

/** The admin menu. A page passes the `href` it belongs under as `section`. */
export const NAV = [
  ['Overview', '/admin'],
  ['Guests', '/admin/guests'],
  ['Households', '/admin/households'],
  ['RSVPs', '/admin/rsvps'],
  ['Email', '/admin/email'],
  ['Budget', '/admin/budget'],
  ['Housing', '/admin/housing'],
  ['Gifts', '/admin/gifts'],
  ['Planning', '/admin/planning'],
  ['Files', '/admin/files'],
  ['All tables', '/admin/data'],
  ['History', '/admin/history'],
  ['Events', '/admin/events'],
  ['Site text', '/admin/text'],
  ['Security', '/admin/security'],
] as const;

/** Kept under "More", at the end of the menu. */
const MORE: readonly string[] = ['/admin/data', '/admin/history', '/admin/events', '/admin/text', '/admin/security'];
export const isUnderMore = (section: string): boolean => MORE.includes(section);

export type Section = (typeof NAV)[number][1];

/** Tabs that are turned off. Their pages still open, so links to them keep working. */
const OFF: Partial<Record<Section, () => boolean>> = {
  '/admin/planning': () => !adminPlanning(),
  '/admin/files': () => !adminFiles(),
};
export const isShown = (section: string): boolean => !OFF[section as Section]?.();
