/**
 * Email template functions for all transactional emails.
 * Each returns { subject, html, text } for use with sendEmail().
 *
 * HTML uses inline styles for maximum email client compatibility.
 * Design mirrors the NYC (dark moss) and France (prussian blue) site themes.
 */

import type { Lang } from '../content/strings';

export interface EmailTemplate {
  subject: string;
  html: string;
  text: string;
}

// ─── Utility ─────────────────────────────────────────────────────────────────

function escHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ─── Shared event info type ───────────────────────────────────────────────────

export interface EventInfo {
  name: string;
  time?: string;
  location?: string;
}

// ─── RSVP Confirmation ───────────────────────────────────────────────────────

export interface RSVPConfirmationParams {
  guestName: string;
  event: 'nyc' | 'france';
  attending: boolean;
  guestsAttending: string;   // comma-separated names
  coreEvents?: EventInfo[];
  optionalEvents?: EventInfo[];
  dietary?: string;
  updateUrl: string;
  calendarUrl?: string;      // personalised .ics subscription URL
}

export function rsvpConfirmation({
  guestName,
  event,
  attending,
  guestsAttending,
  coreEvents,
  optionalEvents,
  dietary,
  updateUrl,
  calendarUrl,
}: RSVPConfirmationParams): EmailTemplate {
  const isNYC = event === 'nyc';

  // ── Theme tokens ────────────────────────────────────────────────────────────
  const surface   = isNYC ? '#17320b' : '#0d244d';
  const bodyText  = isNYC ? '#17320b' : '#0d244d';
  const textMuted = isNYC ? 'rgba(23,50,11,0.6)' : 'rgba(13,36,77,0.6)';
  const cream     = '#FFF9F0';
  const amber     = '#e65a17';
  const footerSep = isNYC ? 'rgba(23,50,11,0.12)' : 'rgba(13,36,77,0.12)';
  const footerClr = isNYC ? 'rgba(23,50,11,0.45)' : 'rgba(13,36,77,0.45)';

  // NYC uses Helvetica Neue throughout; France uses Century Gothic for body
  // and Georgia for header bands. Email clients rarely support @font-face
  // reliably, so we rely on system-font stacks that best approximate each brand.
  const sansStack   = "'Helvetica Neue',Helvetica,Arial,sans-serif";
  const headerStack = isNYC ? sansStack : "Georgia,'Times New Roman',serif";
  const bodyStack   = isNYC ? sansStack : "'Century Gothic','Trebuchet MS',sans-serif";

  // ── Copy ────────────────────────────────────────────────────────────────────
  const locationLabel = isNYC ? 'New York' : 'France';
  const dateLabel     = isNYC ? 'October 11, 2026' : 'May 28\u201330, 2027';
  const siteUrl       = isNYC ? 'sargaux.com/nyc' : 'sargaux.com/france';
  const fullSiteUrl   = isNYC ? 'https://sargaux.com/nyc' : 'https://sargaux.com/france';
  // France only: attending guests get a pointer to the Dress Code page — the
  // RSVP is when people start thinking about what to wear. Not on the
  // on-site confirmation page, by request.
  const dressCodeUrl  = isNYC ? null : 'https://sargaux.com/france/lookbook';

  const openingLine = attending
    ? `We've received your RSVP \u2014 we're excited that you are <strong>attending</strong> our ${escHtml(locationLabel)} celebration.`
    : `We've received your RSVP \u2014 we're sorry to miss you.`;

  const signOff = attending
    ? `We're so excited to celebrate with you!`
    : `We hope to see you another time.`;

  // ── Helpers ─────────────────────────────────────────────────────────────────

  /** Full-width dark band used as section label */
  const band = (label: string) => `
    <tr>
      <td style="background:${surface};padding:9px 40px;">
        <p style="margin:0;font-family:${headerStack};font-size:10px;font-weight:700;letter-spacing:0.13em;text-transform:uppercase;color:${cream};">${label}</p>
      </td>
    </tr>`;

  /** Render a list of EventInfo rows (name + optional meta line) */
  const eventRows = (events: EventInfo[]) =>
    events.map((ev, i) => {
      const isLast = i === events.length - 1;
      const meta = [ev.time, ev.location].filter(Boolean).join(' \u00b7 ');
      return `
        <tr>
          <td${isLast ? '' : ' style="padding-bottom:12px;"'}>
            <p style="margin:0;font-family:${bodyStack};font-size:14px;font-weight:600;letter-spacing:0.04em;text-transform:uppercase;color:${bodyText};line-height:1.3;">${escHtml(ev.name)}</p>
            ${meta ? `<p style="margin:2px 0 0;font-family:${bodyStack};font-size:13px;line-height:1.4;color:${textMuted};">${escHtml(meta)}</p>` : ''}
          </td>
        </tr>`;
    }).join('');

  // ── Attending-only sections ──────────────────────────────────────────────────
  const attendingBlock = attending ? `
    ${band('Guests Attending')}
    <tr>
      <td style="background:${cream};padding:18px 40px 20px;">
        <p style="margin:0;font-family:${bodyStack};font-size:15px;line-height:1.65;color:${bodyText};">${escHtml(guestsAttending)}</p>
      </td>
    </tr>
    ${coreEvents && coreEvents.length > 0 ? `
    ${band('Events')}
    <tr>
      <td style="background:${cream};padding:18px 40px 20px;">
        <table cellpadding="0" cellspacing="0" role="presentation" width="100%">
          ${eventRows(coreEvents)}
        </table>
      </td>
    </tr>` : ''}
    ${optionalEvents && optionalEvents.length > 0 ? `
    ${band('Special Activities')}
    <tr>
      <td style="background:${cream};padding:18px 40px 20px;">
        <table cellpadding="0" cellspacing="0" role="presentation" width="100%">
          ${eventRows(optionalEvents)}
        </table>
      </td>
    </tr>` : ''}
    ${dietary ? `
    ${band('Dietary Notes')}
    <tr>
      <td style="background:${cream};padding:18px 40px 20px;">
        <p style="margin:0;font-family:${bodyStack};font-size:15px;line-height:1.65;color:${bodyText};">${escHtml(dietary)}</p>
      </td>
    </tr>` : ''}
    ${dressCodeUrl ? `
    ${band('Dress Code')}
    <tr>
      <td style="background:${cream};padding:18px 40px 20px;">
        <p style="margin:0;font-family:${bodyStack};font-size:15px;line-height:1.65;color:${bodyText};">Wondering what to wear? <a href="${dressCodeUrl}" style="color:${amber};text-decoration:underline;">Dress code &amp; inspiration &rarr;</a></p>
      </td>
    </tr>` : ''}
    ${calendarUrl ? `
    <tr>
      <td style="background:${cream};padding:24px 40px 16px;">
        <p style="margin:0 0 16px;font-family:${bodyStack};font-size:15px;line-height:1.65;color:${bodyText};">Subscribe to your personalized calendar event feed and it'll stay up to date automatically.</p>
      </td>
    </tr>
    <tr>
      <td style="background:${cream};padding:0 40px 32px;">
        <a href="${escHtml(calendarUrl)}" style="display:inline-block;padding:13px 28px;background:${amber};color:${cream};font-family:${sansStack};font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.1em;text-decoration:none;line-height:1;">Add to Calendar</a>
      </td>
    </tr>` : ''}` : '';

  // ── Full HTML ────────────────────────────────────────────────────────────────
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
</head>
<body style="margin:0;padding:0;background:#e8e4df;">
  <table width="100%" cellpadding="0" cellspacing="0" role="presentation">
    <tr>
      <td align="center" style="padding:40px 16px;">
        <table width="600" cellpadding="0" cellspacing="0" role="presentation" style="max-width:600px;width:100%;background:${cream};">

          <!-- HEADER BAND -->
          <tr>
            <td style="background:${surface};padding:32px 40px 28px;">
              <p style="margin:0 0 10px;font-family:${headerStack};font-size:11px;font-weight:600;letter-spacing:0.16em;text-transform:uppercase;color:rgba(255,249,240,0.55);">${escHtml(locationLabel)}</p>
              <p style="margin:0 0 10px;font-family:${headerStack};font-size:30px;font-weight:700;letter-spacing:0.03em;text-transform:uppercase;color:${cream};line-height:1.05;word-break:break-word;overflow-wrap:break-word;"><span style="white-space:nowrap">Margaux &amp;</span> Sam</p>
              <p style="margin:0;font-family:${headerStack};font-size:11px;font-weight:600;letter-spacing:0.14em;text-transform:uppercase;color:rgba(255,249,240,0.45);">${escHtml(dateLabel)}</p>
            </td>
          </tr>

          <!-- OPENING -->
          <tr>
            <td style="background:${cream};padding:32px 40px 24px;">
              <p style="margin:0 0 16px;font-family:${bodyStack};font-size:16px;line-height:1.65;color:${bodyText};">Dear ${escHtml(guestName)},</p>
              <p style="margin:0 0 14px;font-family:${bodyStack};font-size:16px;line-height:1.65;color:${bodyText};">${openingLine}</p>
              <p style="margin:0;font-family:${bodyStack};font-size:16px;line-height:1.65;color:${bodyText};">For more details, visit <a href="${fullSiteUrl}" style="color:${bodyText};text-decoration:underline;">${escHtml(siteUrl)}</a>.</p>
            </td>
          </tr>

          ${attendingBlock}

          <!-- UPDATE LINK -->
          <tr>
            <td style="background:${cream};padding:0 40px 20px;">
              <p style="margin:0;font-family:${bodyStack};font-size:15px;line-height:1.65;color:${bodyText};">Need to update your response? <a href="${escHtml(updateUrl)}" style="color:${amber};text-decoration:underline;">Update your RSVP</a>.</p>
            </td>
          </tr>

          <!-- SIGN-OFF -->
          <tr>
            <td style="background:${cream};padding:0 40px 40px;">
              <p style="margin:0;font-family:${bodyStack};font-size:15px;line-height:1.65;color:${bodyText};">${signOff}<br/><br/>With love,<br/><span style="white-space:nowrap">Margaux &amp;</span> Sam</p>
            </td>
          </tr>

          <!-- FOOTER -->
          <tr>
            <td style="padding:16px 40px;border-top:1px solid ${footerSep};font-family:${sansStack};font-size:11px;color:${footerClr};text-align:center;">
              <span style="white-space:nowrap">Margaux &amp;</span> Sam &middot; sargaux.com
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  // ── Plain text ───────────────────────────────────────────────────────────────
  const textLines: string[] = [
    `Dear ${guestName},`,
    '',
    attending
      ? `We've received your RSVP \u2014 we're excited that you are attending our ${locationLabel} celebration (${dateLabel}).`
      : `We've received your RSVP \u2014 we're sorry to miss you.`,
    '',
    `For more details, visit ${fullSiteUrl}`,
    '',
  ];

  if (attending) {
    if (guestsAttending) {
      textLines.push(`Guests Attending: ${guestsAttending}`, '');
    }
    if (coreEvents && coreEvents.length > 0) {
      textLines.push('Events:');
      for (const ev of coreEvents) {
        const meta = [ev.time, ev.location].filter(Boolean).join(' \u00b7 ');
        textLines.push(`  - ${ev.name}${meta ? ` (${meta})` : ''}`);
      }
      textLines.push('');
    }
    if (optionalEvents && optionalEvents.length > 0) {
      textLines.push('Special Activities:');
      for (const ev of optionalEvents) {
        const meta = [ev.time, ev.location].filter(Boolean).join(' \u00b7 ');
        textLines.push(`  - ${ev.name}${meta ? ` (${meta})` : ''}`);
      }
      textLines.push('');
    }
    if (dietary) {
      textLines.push(`Dietary Notes: ${dietary}`, '');
    }
    if (dressCodeUrl) {
      textLines.push(`Wondering what to wear? Dress code & inspiration: ${dressCodeUrl}`, '');
    }
    if (calendarUrl) {
      textLines.push(
        "Subscribe to your personalized calendar event feed and it'll stay up to date automatically.",
        calendarUrl,
        ''
      );
    }
  }

  textLines.push(
    `Need to update your response? Visit: ${updateUrl}`,
    '',
    signOff,
    '',
    'With love,',
    'Margaux & Sam',
  );

  return {
    subject: `RSVP Confirmation \u2014 Margaux Ancel & Sam Gross \u00b7 ${locationLabel} Celebration`,
    html,
    text: textLines.join('\n'),
  };
}

// ─── Save the Date: NYC ──────────────────────────────────────────────────────

export interface SaveTheDateParams {
  guestName: string;
}

export function saveTheDateNYC({ guestName }: SaveTheDateParams): EmailTemplate {
  const sans    = "'Helvetica Neue',Helvetica,Arial,sans-serif";
  const cream   = '#FFF9F0';
  const surface = '#17320b';
  const bodyText = '#17320b';

  const html = `<!DOCTYPE html>
<html lang="en">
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
              <p style="margin:0 0 10px;font-family:${sans};font-size:11px;font-weight:600;letter-spacing:0.16em;text-transform:uppercase;color:rgba(255,249,240,0.55);">New York</p>
              <p style="margin:0 0 10px;font-family:${sans};font-size:30px;font-weight:700;letter-spacing:0.03em;text-transform:uppercase;color:${cream};line-height:1.05;"><span style="white-space:nowrap">Margaux &amp;</span> Sam</p>
              <p style="margin:0;font-family:${sans};font-size:11px;font-weight:600;letter-spacing:0.14em;text-transform:uppercase;color:rgba(255,249,240,0.45);">October 11, 2026</p>
            </td>
          </tr>
          <tr>
            <td style="background:${cream};padding:32px 40px 40px;">
              <p style="margin:0 0 16px;font-family:${sans};font-size:16px;line-height:1.65;color:${bodyText};">Dear ${escHtml(guestName)},</p>
              <p style="margin:0 0 16px;font-family:${sans};font-size:16px;line-height:1.65;color:${bodyText};">We're getting married in New York City! Please save the date:</p>
              <p style="margin:24px 0;font-family:${sans};font-size:22px;font-weight:700;text-align:center;letter-spacing:0.03em;text-transform:uppercase;color:${bodyText};">Sunday, October 11, 2026</p>
              <p style="margin:0 0 24px;font-family:${sans};font-size:16px;line-height:1.65;color:${bodyText};">Formal invitation and details to follow.</p>
              <p style="margin:0;font-family:${sans};font-size:15px;line-height:1.65;color:${bodyText};">With love,<br/><span style="white-space:nowrap">Margaux &amp;</span> Sam</p>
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

  const text = [
    `Dear ${guestName},`,
    '',
    "We're getting married in New York City! Please save the date:",
    '',
    'Sunday, October 11, 2026',
    '',
    'Formal invitation and details to follow.',
    '',
    'With love,',
    'Margaux & Sam',
  ].join('\n');

  return {
    subject: "Save the Date \u2014 Margaux Ancel & Sam Gross \u00b7 New York Celebration",
    html,
    text,
  };
}

// ─── Save the Date: France ───────────────────────────────────────────────────

export function saveTheDateFrance({ guestName }: SaveTheDateParams): EmailTemplate {
  const sans     = "'Helvetica Neue',Helvetica,Arial,sans-serif";
  const header   = "Georgia,'Times New Roman',serif";
  const bodyFont = "'Century Gothic','Trebuchet MS',sans-serif";
  const cream    = '#FFF9F0';
  const surface  = '#0d244d';
  const bodyText = '#0d244d';

  const html = `<!DOCTYPE html>
<html lang="en">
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
              <p style="margin:0 0 10px;font-family:${header};font-size:11px;font-weight:400;letter-spacing:0.16em;text-transform:uppercase;color:rgba(255,249,240,0.55);">France</p>
              <p style="margin:0 0 10px;font-family:${header};font-size:30px;font-weight:700;letter-spacing:0.03em;text-transform:uppercase;color:${cream};line-height:1.05;"><span style="white-space:nowrap">Margaux &amp;</span> Sam</p>
              <p style="margin:0;font-family:${header};font-size:11px;font-weight:400;letter-spacing:0.14em;text-transform:uppercase;color:rgba(255,249,240,0.45);">May 28\u201330, 2027</p>
            </td>
          </tr>
          <tr>
            <td style="background:${cream};padding:32px 40px 40px;">
              <p style="margin:0 0 16px;font-family:${bodyFont};font-size:16px;line-height:1.65;color:${bodyText};">Dear ${escHtml(guestName)},</p>
              <p style="margin:0 0 16px;font-family:${bodyFont};font-size:16px;line-height:1.65;color:${bodyText};">We're getting married in France! Please save the date:</p>
              <p style="margin:24px 0;font-family:${bodyFont};font-size:22px;font-weight:700;text-align:center;letter-spacing:0.03em;text-transform:uppercase;color:${bodyText};">Thursday\u2013Saturday, May 28\u201330, 2027</p>
              <p style="margin:0 0 24px;font-family:${bodyFont};font-size:16px;line-height:1.65;color:${bodyText};">Formal invitation and details to follow.</p>
              <p style="margin:0;font-family:${bodyFont};font-size:15px;line-height:1.65;color:${bodyText};">With love,<br/><span style="white-space:nowrap">Margaux &amp;</span> Sam</p>
            </td>
          </tr>
          <tr>
            <td style="padding:16px 40px;border-top:1px solid rgba(13,36,77,0.12);font-family:${sans};font-size:11px;color:rgba(13,36,77,0.45);text-align:center;">
              <span style="white-space:nowrap">Margaux &amp;</span> Sam &middot; sargaux.com
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const text = [
    `Dear ${guestName},`,
    '',
    "We're getting married in France! Please save the date:",
    '',
    'Thursday\u2013Saturday, May 28\u201330, 2027',
    '',
    'Formal invitation and details to follow.',
    '',
    'With love,',
    'Margaux & Sam',
  ].join('\n');

  return {
    subject: "Save the Date \u2014 Margaux Ancel & Sam Gross \u00b7 France Celebration",
    html,
    text,
  };
}

// ─── General Reminder ────────────────────────────────────────────────────────

/**
 * The small Markdown subset a hand-written reminder body may use.
 *
 * Blocks: blank lines separate paragraphs; lines starting with `* `, `- ` or
 * `• ` form a bulleted list; other line breaks are kept. Inline: `**bold**`
 * and `[text](url)` for http(s)/mailto URLs only. Everything else is escaped,
 * so a body can never inject markup. Leading/trailing whitespace on each line
 * and invisible "blank" characters pasted from notes apps (e.g. U+2800) are
 * dropped, so a paste can't open an odd gap or indent.
 */
type BodyBlock = { kind: 'p'; lines: string[] } | { kind: 'ul'; items: string[] };

const BULLET_RE = /^(?:[*•-])\s+/;
/** U+200D stays between two emoji, where it joins them into one, such as a family. */
const INVISIBLE_RE =
  /[\u2800\u200B\u200C\u2060\uFEFF]|(?<![\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F])\u200D|\u200D(?!\p{Extended_Pictographic})/gu;
/** With limits, or a body full of "[" would be searched to its end from each one. */
const LINK_RE = /\[([^\]]{1,300})\]\(((?:https?:\/\/|mailto:)[^\s)]{1,2000})\)/g;
const BOLD_RE = /\*\*(.+?)\*\*/g;

function parseBodyBlocks(body: string): BodyBlock[] {
  const blocks: BodyBlock[] = [];
  let current: BodyBlock | null = null;

  for (const raw of body.replace(INVISIBLE_RE, '').replace(/\u0000/g, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) {
      current = null;
      continue;
    }
    if (BULLET_RE.test(line)) {
      if (current?.kind !== 'ul') blocks.push((current = { kind: 'ul', items: [] }));
      current.items.push(line.replace(BULLET_RE, ''));
    } else {
      if (current?.kind !== 'p') blocks.push((current = { kind: 'p', lines: [] }));
      current.lines.push(line);
    }
  }
  return blocks;
}

/**
 * Apply inline formatting with links protected: each link is swapped for a
 * placeholder before `**bold**` runs, so a URL containing `**` is never
 * rewritten, while bold can still wrap around a link.
 */
function formatInline(
  text: string,
  renderLink: (label: string, url: string) => string,
  renderBold: (inner: string) => string,
): string {
  const links: string[] = [];
  const held = text.replace(LINK_RE, (_m, label: string, url: string) => {
    links.push(renderLink(label.replace(BOLD_RE, (_b, inner: string) => renderBold(inner)), url));
    return `\u0000${links.length - 1}\u0000`;
  });
  return held
    .replace(BOLD_RE, (_b, inner: string) => renderBold(inner))
    .replace(/\u0000(\d+)\u0000/g, (_m, i: string) => links[Number(i)]);
}

function inlineHtml(text: string, linkColor: string): string {
  return formatInline(
    escHtml(text),
    (label, url) => `<a href="${url}" style="color:${linkColor};text-decoration:underline;">${label}</a>`,
    (inner) => `<strong>${inner}</strong>`,
  );
}

function inlineText(text: string): string {
  return formatInline(
    text,
    (label, url) => {
      const bare = url.replace(/^(?:https?:\/\/|mailto:)/, '').replace(/\/$/, '');
      return label === bare || label === url ? url : `${label} (${url})`;
    },
    (inner) => inner,
  );
}

/** Render a reminder body to email-safe HTML blocks with inline styles. */
export function renderReminderBodyHtml(body: string, textStyle: string, linkColor: string): string {
  return parseBodyBlocks(body)
    .map((block) =>
      block.kind === 'p'
        ? `<p style="margin:0 0 16px;${textStyle}">${block.lines.map((l) => inlineHtml(l, linkColor)).join('<br />')}</p>`
        : `<ul style="margin:0 0 16px;padding-left:22px;${textStyle}">${block.items
            .map((item) => `<li style="margin:0 0 6px;">${inlineHtml(item, linkColor)}</li>`)
            .join('')}</ul>`,
    )
    .join('\n');
}

/** Render a reminder body to plain text: markers removed, links spelled out. */
export function renderReminderBodyText(body: string): string {
  return parseBodyBlocks(body)
    .map((block) =>
      block.kind === 'p'
        ? block.lines.map(inlineText).join('\n')
        : block.items.map((item) => `• ${inlineText(item)}`).join('\n'),
    )
    .join('\n\n');
}

/** "Bonjour" because "Cher" and "Chère" depend on gender, which we don't record. */
const REMINDER_GREETING: Record<Lang, string> = { en: 'Dear', fr: 'Bonjour' };

export interface ReminderGeneralParams {
  guestName: string;
  subject: string;
  body: string; // Markdown subset — see renderReminderBodyHtml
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
  const htmlBody = renderReminderBodyHtml(body, textStyle, bodyText);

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
              <p style="margin:0 0 16px;font-family:${sans};font-size:16px;line-height:1.65;color:${bodyText};">${greeting} ${escHtml(guestName)},</p>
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

  const plainText = [`${greeting} ${guestName},`, '', renderReminderBodyText(body)].join('\n');

  return { subject, html, text: plainText };
}

// ─── Template registry ───────────────────────────────────────────────────────

export const TEMPLATES = {
  'rsvp-confirmation': rsvpConfirmation,
  'save-the-date-nyc': saveTheDateNYC,
  'save-the-date-france': saveTheDateFrance,
  'reminder-general': reminderGeneral,
} as const;

export type TemplateName = keyof typeof TEMPLATES;
