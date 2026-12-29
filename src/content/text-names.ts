/**
 * What each text is called in /admin, and which page it is on. Both are worked
 * out from its key in `strings.ts`, such as `france.faq.items.wifi.a`, so a new
 * entry has a name at once. Where that reads badly, name it in `NAMES`.
 */
import { siteText, type LocalizedString } from './strings';

export const EMAILS_PAGE = 'Automatic emails';

/** The first match wins, so the longer ones come first. Also the order of pages in the list. */
const PAGES: [prefix: string, page: string][] = [
  ['global', 'Every page'],
  ['nav', 'Every page'],
  ['home', 'Login page'],
  ['couple', 'The Couple'],
  ['france.dressCode', 'France › Dress code'],
  ['france.schedule', 'France › The Weekend'],
  ['france.details', 'France › The Village'],
  ['france.travel', 'France › Travel'],
  ['france.lookbook', 'France › Lookbook'],
  ['france.faq', 'France › FAQ'],
  ['france.rsvp.confirmation', 'France › RSVP confirmation'],
  ['france.rsvp', 'France › RSVP'],
  ['france', 'France › Home'],
  ['nyc.photos', 'Photo galleries'],
  ['nyc.details', 'New York › Details'],
  ['nyc.travel', 'New York › Travel'],
  ['nyc.lookbook', 'New York › Lookbook'],
  ['nyc.faq', 'New York › FAQ'],
  ['nyc.rsvp.confirmation', 'New York › RSVP confirmation'],
  ['nyc.rsvp', 'New York › RSVP'],
  ['nyc', 'New York › Home'],
  ['photos', 'Photo galleries'],
  ['registry', 'Registry'],
  ['notFound', 'Page not found'],
  ['emails', EMAILS_PAGE],
];

/** Parts of a key that only group others. */
const SILENT = new Set(['items', 'form', 'story', 'inline', 'modal', 'sections', 'highlights', 'roomTypes', 'toFrance', 'practical', 'gettingAround', 'whileHere']);

/** Parts of a key whose own words aren't clear. */
const WORDS: Record<string, string> = {
  pageTitle: 'browser tab', q: 'question', a: 'answer', desc: 'description', btn: 'button', addBtn: 'button',
  ctaLabel: 'link', ctaEnter: 'enter button', rsvpBtn: 'RSVP button', timeEnd: 'end time', idp: 'driving permit', etias: 'ETIAS',
  nav: 'link to', faq: 'FAQ', rsvp: 'RSVP', wifi: 'Wi-Fi', whatsapp: 'WhatsApp', uber: 'Uber', cdg: 'CDG airport', orly: 'Orly airport',
  bistrot: 'Bistrot des Amis', felix: 'Félix Potin', gare: 'La Gare', mairie: 'La Mairie', place: 'La Place du Village',
  orient: 'Orient-Express', louisiana: 'Louisiana', toVenue: 'to the venue:', upperEastSide: 'Upper East Side', prospectHeights: 'Prospect Heights',
  dumbo: 'Dumbo', nyc: 'New York', france: 'France', friday: 'Friday', saturday: 'Saturday', sunday: 'Sunday', saturdayMorning: 'Saturday morning',
  sam: 'Sam', margaux: 'Margaux', samBackground: 'about Sam', margauxBackground: 'about Margaux', eurostar: 'Eurostar', timezone: 'time zone',
  modal: 'login', whosComing: 'who’s coming', plusOne: 'plus-one', updateRsvp: 'updating an RSVP', rsvpDeadline: 'RSVP deadline',
  viewOnJoy: 'link on a gift', contributeOnJoy: 'link on a fund', alt: 'description of each photo',
  checkin: 'check-in', followup: 'what happens next', cta: 'link', mobilitesNote: 'app note', mobilitesBtn: 'app button', apple: 'Apple',
  requireOne: 'nobody has an email', requireAll: 'someone has no email', canUpdate: 'you can still change it', signedInAs: 'signed in as',
};

/** Names in full, where the key doesn't lead to a good one. */
const NAMES: Record<string, string> = {
  'global.toggle.nyc': 'Switch to New York',
  'global.toggle.france': 'Switch to France',
  'global.rsvpMaintenance': 'RSVPs are paused',
  'global.rsvpHouseholdChanged': 'Invitation changed while replying',
  'global.eventAttendingOption': 'RSVP choice: coming',
  'global.eventNotAttendingOption': 'RSVP choice: not coming',
  'global.attending': 'Label: coming',
  'global.notAttending': 'Label: not coming',
  'global.regretfullyDecline': 'RSVP choice: not coming at all',
  'global.eventSelectionRequired': 'No answer given for an event',
  'global.emailRequiredShort': 'Email missing',
  'global.sessionExpired': 'Logged out for being away',
  'nav.backToEvent': 'Back button',
  'nav.home': 'Home link',
  'couple.photoLabel': 'Label on the first photo',
  'france.dressCode.sep': 'Between “Dress Code” and the name',
  'nyc.rsvp.deadlineDate': 'RSVP deadline: the date',
  'france.rsvp.deadlineDate': 'RSVP deadline: the date',
  'nyc.rsvp.deadline': 'RSVP deadline: before the date',
  'france.rsvp.deadline': 'RSVP deadline: before the date',
  'france.details.highlights.heading': 'Highlights: heading',
  'france.travel.toFrance.heading': 'Getting to France: heading',
  'france.travel.practical.heading': 'Practical information: heading',
  'nyc.travel.whileHere.heading': 'While you’re here: heading',
  'global.answerForEveryone': 'Someone has no answer yet',
  'global.savingBtn': 'Button while saving',
  'home.modal.checkingBtn': 'Button while checking the name',
  'home.modal.errorNotFoundHint': 'Error: name not found, second part',
  'home.identity.prompt': 'Choosing who you are: question',
  'home.identity.groupLabel': 'Choosing who you are, for screen readers',
  'home.identity.back': 'Choosing who you are: none of these',
  'home.identity.expired': 'Choosing who you are: took too long',
  'emails.shared.greeting': 'Every email: greeting',
  'emails.shared.place': 'Every email: place at the top',
  'emails.shared.date': 'Every email: date at the top',
  'emails.shared.signOff': 'Every email: sign-off',
  'emails.confirmation.moreDetails': 'Confirmation: link to the site',
  'emails.confirmation.notAttending': 'Confirmation: not coming',
  'emails.confirmation.attending': 'Confirmation: coming',
  'emails.confirmation.closingAttending': 'Confirmation: closing, coming',
  'emails.confirmation.closingNotAttending': 'Confirmation: closing, not coming',
  'emails.confirmation.calendarBtn': 'Confirmation: calendar button',
  'emails.confirmation.update': 'Confirmation: changing the answer',
  'emails.saveTheDate.next': 'Save the date: what comes next',
  'emails.saveTheDate.fullDate': 'Save the date: the date',
  'photos.band': 'Title of the section',
  'photos.saveReady': 'Download button, once ready on a phone',
};

export interface TextEntry extends LocalizedString {
  key: string;
  name: string;
  page: string;
  /** Can hold Markdown. */
  rich: boolean;
}

const capital = (text: string): string => text[0].toUpperCase() + text.slice(1);

/** `calendarNote` → "calendar note". List items count from 1. */
function words(part: string): string {
  if (WORDS[part]) return WORDS[part];
  if (/^\d+$/.test(part)) return String(Number(part) + 1);
  return part
    .replace(/AriaLabel$/, ' for screen readers')
    .replace(/Btn$/, 'Button')
    .replace(/Msg$/, 'Message')
    .replace(/([a-z])([0-9])/g, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/\b(friday|saturday|sunday|apple|google|village|joy)\b/g, capital);
}
const under = (key: string, prefix: string): boolean => key === prefix || key.startsWith(`${prefix}.`);

function describe(key: string): { name: string; page: string } {
  const rule = PAGES.find(([prefix]) => under(key, prefix));
  if (!rule) throw new Error(`Give ${key} a page in text-names.ts`);
  const [prefix, page] = rule;
  const parts = key.slice(prefix.length + 1).split('.').filter((part, i, all) => i === all.length - 1 || !SILENT.has(part)).map(words);
  const last = parts.pop()!;
  const group = parts.join(' ').replace(/:$/, '');
  return { page, name: NAMES[key] ?? capital(group ? `${group}: ${last}` : last) };
}

function list(node: object, path: string[] = []): TextEntry[] {
  return Object.entries(node).flatMap(([part, value]) => {
    if (!value || typeof value !== 'object') return [];
    const here = [...path, part];
    if (typeof value.en !== 'string') return list(value, here);
    const key = here.join('.');
    return [{ ...(value as LocalizedString), key, rich: 'rich' in value, ...describe(key) }];
  });
}

const pageOrder = [...new Set(PAGES.map(([, page]) => page))];

/** Every text on the site as the code has it, page by page. */
export const TEXT_ENTRIES: TextEntry[] = list(siteText).sort((a, b) => pageOrder.indexOf(a.page) - pageOrder.indexOf(b.page));
export const TEXT_BY_KEY: ReadonlyMap<string, TextEntry> = new Map(TEXT_ENTRIES.map((entry) => [entry.key, entry]));
