/**
 * The emails the site sends. Each returns { subject, html, text } for sendEmail().
 *
 * The words of the automatic ones are site text, under "Automatic emails" in
 * /admin/text. HTML uses inline styles for email clients, and mirrors the France
 * (prussian blue) and NYC (dark moss) themes.
 */

import type { EventRecord } from '../types';
import type { Lang, LocalizedString, SiteStrings } from '../content/strings';
import { fill } from '../content/text-values';
import { localizeEvent } from './event-i18n';
import { getDefaultLocale } from './locale-routing';
import { escapeHtml, textEmailHtml, textPlain } from './text-markdown';

export interface EmailTemplate {
  subject: string;
  html: string;
  text: string;
}

export type EmailTexts = SiteStrings['emails'];
export type AutomaticEmail = 'confirmation' | 'saveTheDate';

/** Whether all the French this email uses is approved. */
export const frenchReady = (email: AutomaticEmail, texts: EmailTexts): boolean =>
  [texts.shared, texts[email]].flatMap((group): LocalizedString[] => Object.values(group)).every((text) => !text.french);

/** Follows the guest's country, as their calendar does. English until the French is approved. */
export const emailLanguage = (email: AutomaticEmail, texts: EmailTexts, country: string | null | undefined): Lang =>
  getDefaultLocale(country) === 'fr' && frenchReady(email, texts) ? 'fr' : 'en';

// ─── The France design ───────────────────────────────────────────────────────

// Email clients rarely load web fonts, so these approximate ours.
const SANS = "'Helvetica Neue',Helvetica,Arial,sans-serif";
const SERIF = "Georgia,'Times New Roman',serif";
const BODY = "'Century Gothic','Trebuchet MS',sans-serif";
const CREAM = '#FFF9F0';
const BLUE = '#0d244d';
const MUTED = 'rgba(13,36,77,0.6)';
const AMBER = '#e65a17';
const TEXT_STYLE = `font-family:${BODY};font-size:16px;line-height:1.65;color:${BLUE};`;

/** Our names never break across lines after the "&". */
const names = (html: string) => html.replaceAll('Margaux &amp; Sam', '<span style="white-space:nowrap">Margaux &amp;</span> Sam');
const rich = (text: string) => names(textEmailHtml(text, TEXT_STYLE, AMBER));
const line = (text: string, style = '') => `<p style="margin:0 0 16px;${TEXT_STYLE}${style}">${escapeHtml(text)}</p>`;
const row = (content: string, padding = '18px 40px 4px') => `
          <tr>
            <td style="background:${CREAM};padding:${padding};">
              ${content}
            </td>
          </tr>`;
const band = (label: string) => `
          <tr>
            <td style="background:${BLUE};padding:9px 40px;">
              <p style="margin:0;font-family:${SERIF};font-size:10px;font-weight:700;letter-spacing:0.13em;text-transform:uppercase;color:${CREAM};">${escapeHtml(label)}</p>
            </td>
          </tr>`;

const francePage = (lang: Lang, { place, date }: EmailTexts['shared'], rows: string) => `<!DOCTYPE html>
<html lang="${lang}">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
</head>
<body style="margin:0;padding:0;background:#e8e4df;">
  <table width="100%" cellpadding="0" cellspacing="0" role="presentation">
    <tr>
      <td align="center" style="padding:40px 16px;">
        <table width="600" cellpadding="0" cellspacing="0" role="presentation" style="max-width:600px;width:100%;background:${CREAM};">
          <tr>
            <td style="background:${BLUE};padding:32px 40px 28px;">
              <p style="margin:0 0 10px;font-family:${SERIF};font-size:11px;font-weight:600;letter-spacing:0.16em;text-transform:uppercase;color:rgba(255,249,240,0.55);">${escapeHtml(place[lang])}</p>
              <p style="margin:0 0 10px;font-family:${SERIF};font-size:30px;font-weight:700;letter-spacing:0.03em;text-transform:uppercase;color:${CREAM};line-height:1.05;word-break:break-word;overflow-wrap:break-word;">${names('Margaux &amp; Sam')}</p>
              <p style="margin:0;font-family:${SERIF};font-size:11px;font-weight:600;letter-spacing:0.14em;text-transform:uppercase;color:rgba(255,249,240,0.45);">${escapeHtml(date[lang])}</p>
            </td>
          </tr>${rows}
          <tr>
            <td style="padding:16px 40px;border-top:1px solid rgba(13,36,77,0.12);font-family:${SANS};font-size:11px;color:rgba(13,36,77,0.45);text-align:center;">
              ${names('Margaux &amp; Sam')} &middot; sargaux.com
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

interface AutomaticParams {
  guestName: string;
  texts: EmailTexts;
  /** From `emailLanguage`, except to preview French that isn't approved yet. */
  lang: Lang;
}

// ─── RSVP Confirmation ───────────────────────────────────────────────────────

/** France only: New York's RSVPs are closed. */
export interface RSVPConfirmationParams extends AutomaticParams {
  attending: boolean;
  guestsAttending: string; // comma-separated names
  /** Shown in the guest's language. */
  coreEvents?: EventRecord[];
  optionalEvents?: EventRecord[];
  dietary?: string;
  calendarUrl?: string; // personalised .ics subscription URL
}

export function rsvpConfirmation({
  guestName, texts, lang, attending, guestsAttending, coreEvents = [], optionalEvents = [], dietary, calendarUrl,
}: RSVPConfirmationParams): EmailTemplate {
  const { shared, confirmation: words } = texts;
  const greeting = fill(shared.greeting[lang], { 'guest name': guestName });
  const opening = (attending ? words.attending : words.notAttending)[lang];
  const closing = (attending ? words.closingAttending : words.closingNotAttending)[lang];

  const events = (list: EventRecord[]) =>
    list.map((event) => {
      const { name, time, location } = localizeEvent(event, lang);
      return { name, meta: [time, location].filter(Boolean).join(' · ') };
    });
  const lists = [
    { heading: words.eventsHeading[lang], events: events(coreEvents) },
    { heading: words.activitiesHeading[lang], events: events(optionalEvents) },
  ].filter((list) => list.events.length > 0);

  const eventHtml = ({ name, meta }: { name: string; meta: string }) =>
    `<p style="margin:0 0 14px;font-family:${BODY};font-size:14px;font-weight:600;letter-spacing:0.04em;text-transform:uppercase;color:${BLUE};line-height:1.3;">${escapeHtml(name)}` +
    `${meta ? `<br /><span style="font-size:13px;font-weight:400;letter-spacing:0;text-transform:none;line-height:1.6;color:${MUTED};">${escapeHtml(meta)}</span>` : ''}</p>`;

  const coming = !attending
    ? ''
    : [
        ...(guestsAttending ? [band(words.guestsHeading[lang]), row(line(guestsAttending))] : []),
        ...lists.flatMap((list) => [band(list.heading), row(list.events.map(eventHtml).join(''))]),
        ...(dietary ? [band(words.dietaryHeading[lang]), row(line(dietary))] : []),
        band(words.dressCodeHeading[lang]),
        row(rich(words.dressCode[lang])),
        ...(calendarUrl
          ? [
              row(rich(words.calendar[lang])),
              row(
                `<a href="${escapeHtml(calendarUrl)}" style="display:inline-block;padding:13px 28px;background:${AMBER};color:${CREAM};font-family:${SANS};font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.1em;text-decoration:none;line-height:1;">${escapeHtml(words.calendarBtn[lang])}</a>`,
                '0 40px 16px'
              ),
            ]
          : []),
      ].join('');

  const html = francePage(
    lang,
    shared,
    row(line(greeting) + rich(opening) + rich(words.moreDetails[lang]), '32px 40px 8px') +
      coming +
      row(rich(words.update[lang]) + rich(closing) + rich(shared.signOff[lang]), '16px 40px 24px')
  );

  const text = [
    greeting,
    textPlain(opening),
    textPlain(words.moreDetails[lang]),
    ...(attending
      ? [
          guestsAttending && `${words.guestsHeading[lang]}: ${guestsAttending}`,
          ...lists.map((list) => [`${list.heading}:`, ...list.events.map(({ name, meta }) => `  - ${name}${meta ? ` (${meta})` : ''}`)].join('\n')),
          dietary && `${words.dietaryHeading[lang]}: ${dietary}`,
          textPlain(words.dressCode[lang]),
          calendarUrl && `${textPlain(words.calendar[lang])}\n${calendarUrl}`,
        ]
      : []),
    textPlain(words.update[lang]),
    textPlain(closing),
    textPlain(shared.signOff[lang]),
  ];
  return { subject: words.subject[lang], html, text: text.filter(Boolean).join('\n\n') };
}

// ─── Save the Date: France ───────────────────────────────────────────────────

export type SaveTheDateParams = AutomaticParams;

export function saveTheDateFrance({ guestName, texts, lang }: SaveTheDateParams): EmailTemplate {
  const { shared, saveTheDate: words } = texts;
  const greeting = fill(shared.greeting[lang], { 'guest name': guestName });
  const html = francePage(
    lang,
    shared,
    row(
      line(greeting) +
        rich(words.intro[lang]) +
        line(words.fullDate[lang], 'margin:24px 0;font-size:22px;font-weight:700;text-align:center;letter-spacing:0.03em;text-transform:uppercase;') +
        rich(words.next[lang]) +
        rich(shared.signOff[lang]),
      '32px 40px 24px'
    )
  );
  const text = [greeting, textPlain(words.intro[lang]), words.fullDate[lang], textPlain(words.next[lang]), textPlain(shared.signOff[lang])];
  return { subject: words.subject[lang], html, text: text.join('\n\n') };
}

// ─── General Reminder ────────────────────────────────────────────────────────

/**
 * Not site text: a test approves these exact words, and an edit after it would go unnoticed.
 * "Bonjour" because "Cher" and "Chère" depend on gender, which we don't record.
 */
const REMINDER_GREETING: Record<Lang, string> = { en: 'Dear', fr: 'Bonjour' };

export interface ReminderGeneralParams {
  guestName: string;
  subject: string;
  body: string; // Markdown subset — see text-markdown.ts
  lang?: Lang;
}

export function reminderGeneral({
  guestName,
  subject,
  body,
  lang = 'en',
}: ReminderGeneralParams): EmailTemplate {
  const greeting = REMINDER_GREETING[lang];
  const sans     = "'Helvetica Neue',Helvetica,Arial,sans-serif";
  const cream    = '#FFF9F0';
  const surface  = '#17320b';
  const bodyText = '#17320b';
  const textStyle = `font-family:${sans};font-size:16px;line-height:1.65;color:${bodyText};`;
  const htmlBody = textEmailHtml(body, textStyle, bodyText);

  const html = `<!DOCTYPE html>
<html lang="${lang}">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
</head>
<body style="margin:0;padding:0;background:#e8e4df;">
  <table width="100%" cellpadding="0" cellspacing="0" role="presentation">
    <tr>
      <td align="center" style="padding:40px 16px;">
        <table width="600" cellpadding="0" cellspacing="0" role="presentation" style="max-width:600px;width:100%;background:${cream};">
          <tr>
            <td style="background:${surface};padding:32px 40px 28px;">
              <p style="margin:0 0 10px;font-family:${sans};font-size:11px;font-weight:600;letter-spacing:0.16em;text-transform:uppercase;color:rgba(255,249,240,0.55);">Margaux &amp; Sam</p>
              <p style="margin:0;font-family:${sans};font-size:30px;font-weight:700;letter-spacing:0.03em;text-transform:uppercase;color:${cream};line-height:1.05;"><span style="white-space:nowrap">Margaux &amp;</span> Sam</p>
            </td>
          </tr>
          <tr>
            <td style="background:${cream};padding:32px 40px 40px;">
              <p style="margin:0 0 16px;font-family:${sans};font-size:16px;line-height:1.65;color:${bodyText};">${greeting} ${escapeHtml(guestName)},</p>
              ${htmlBody}
            </td>
          </tr>
          <tr>
            <td style="padding:16px 40px;border-top:1px solid rgba(23,50,11,0.12);font-family:${sans};font-size:11px;color:rgba(23,50,11,0.45);text-align:center;">
              <span style="white-space:nowrap">Margaux &amp;</span> Sam &middot; sargaux.com
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const plainText = [`${greeting} ${guestName},`, '', textPlain(body)].join('\n');

  return { subject, html, text: plainText };
}

// ─── Template registry ───────────────────────────────────────────────────────

export const TEMPLATES = {
  'rsvp-confirmation': rsvpConfirmation,
  'save-the-date-france': saveTheDateFrance,
  'reminder-general': reminderGeneral,
} as const;

export type TemplateName = keyof typeof TEMPLATES;

/** The ones whose words are site text, so they need it and a language. */
export const AUTOMATIC: Partial<Record<TemplateName, AutomaticEmail>> = {
  'rsvp-confirmation': 'confirmation',
  'save-the-date-france': 'saveTheDate',
};
