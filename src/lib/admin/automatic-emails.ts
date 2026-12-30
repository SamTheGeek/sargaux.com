/** The automatic emails as guests would get them, to look at and to send to ourselves. */
import type { Lang } from '../../content/strings';
import { withSaved, type SavedText } from '../../content/site-text';
import { withRecipient } from '../email';
import { frenchReady, rsvpConfirmation, saveTheDateFrance, type AutomaticEmail, type EmailTemplate } from '../email-templates';
import { mailOwners, type Sender } from '../guest-email';
import { getEventCatalog, getSavedText } from '../store/postgres';

/** The first two are the RSVP confirmation. */
export const SAMPLES = { coming: 'RSVP confirmation, coming', 'not-coming': 'RSVP confirmation, not coming', 'save-the-date': 'Save the date' } as const;
export type Sample = keyof typeof SAMPLES;
export const isSample = (value: unknown): value is Sample => typeof value === 'string' && Object.hasOwn(SAMPLES, value);

const kindOf = (sample: Sample): AutomaticEmail => (sample === 'save-the-date' ? 'saveTheDate' : 'confirmation');

/** The one that shows this text. */
export const sampleFor = (key: string): Sample =>
  key.startsWith('emails.saveTheDate.') ? 'save-the-date' : /notAttending$/i.test(key) ? 'not-coming' : 'coming';

/** Built by the code that sends, with the text as it is saved now unless given. Shows French even before it is approved. */
export async function sampleEmail(sample: Sample, lang: Lang, saved?: SavedText): Promise<{ frenchReady: boolean; compose: (guestName: string) => EmailTemplate }> {
  const texts = withSaved(saved ?? (await getSavedText())).emails;
  const events = await getEventCatalog('france');
  return {
    frenchReady: frenchReady(kindOf(sample), texts),
    compose: (guestName) =>
      sample === 'save-the-date'
        ? saveTheDateFrance({ guestName, texts, lang })
        : rsvpConfirmation({
            guestName,
            texts,
            lang,
            attending: sample === 'coming',
            guestsAttending: `${guestName}, Bastien Fournel`,
            coreEvents: events.filter((event) => event.type === 'Core'),
            optionalEvents: events.filter((event) => event.type === 'Optional'),
            dietary: lang === 'fr' ? 'Végétarien' : 'Vegetarian',
            // A real one is a private link of the guest's own.
            calendarUrl: 'https://sargaux.com/france',
          }),
  };
}

export async function sendSample(sample: Sample, lang: Lang, send: Sender): Promise<string[]> {
  const { compose } = await sampleEmail(sample, lang);
  return mailOwners((to) => withRecipient(to, compose(to.name)), send);
}
