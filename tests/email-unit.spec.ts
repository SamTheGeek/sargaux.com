import { test, expect } from '@playwright/test';
import { withRecipient } from '../src/lib/email';
import { siteText, strings } from '../src/content/strings';
import { withSaved } from '../src/content/site-text';
import { TEXT_ENTRIES } from '../src/content/text-names';
import type { EventRecord } from '../src/types';
import {
  TEMPLATES,
  emailLanguage,
  reminderGeneral,
  rsvpConfirmation,
  saveTheDateFrance,
} from '../src/lib/email-templates';
import type { TemplateName } from '../src/lib/email-templates';

/**
 * Unit-style tests for outbound email payload assembly. These run in the
 * Playwright Node context (not the browser).
 *
 * These exist because the admin send endpoints short-circuit to
 * `{ skipped: true }` whenever `global.emailEnabled` is off — which is the
 * default, and how the suite always runs. tests/admin.spec.ts therefore never
 * reaches the code that builds a payload, so a bulk sender can be broken
 * without any test noticing. It was: both endpoints passed a template result
 * straight to sendToGuests, and templates carry no `to` field, so Resend would
 * have rejected every send with no recipient.
 */

const texts = strings.emails;
const GUEST = { email: 'guest@example.com', name: 'Robin Marchetti' };

test.describe('Email — payload assembly', () => {
  test('withRecipient attaches the guest address to a template result', () => {
    const payload = withRecipient(GUEST, saveTheDateFrance({ guestName: GUEST.name, texts, lang: 'en' }));

    expect(payload.to).toBe('guest@example.com');
    expect(payload.subject).toBeTruthy();
    expect(payload.html).toBeTruthy();
    expect(payload.text).toBeTruthy();
  });

  test('withRecipient does not let a template override the recipient', () => {
    // Templates are spread after `to` is set, so a stray `to` in a template
    // would win. Guard the ordering explicitly.
    const template = {
      subject: 's',
      html: 'h',
      text: 't',
      to: 'attacker@example.com',
    } as unknown as ReturnType<typeof saveTheDateFrance>;

    expect(withRecipient(GUEST, template).to).toBe('guest@example.com');
  });

  // Minimal valid params per template — each takes a different shape, and the
  // ones with required fields beyond guestName throw without them.
  const TEMPLATE_PARAMS: Record<TemplateName, Record<string, unknown>> = {
    'save-the-date-france': { guestName: GUEST.name, texts, lang: 'fr' },
    'rsvp-confirmation': {
      guestName: GUEST.name,
      texts,
      lang: 'fr',
      attending: true,
      guestsAttending: GUEST.name,
    },
    'reminder-general': {
      guestName: GUEST.name,
      subject: 'A reminder',
      body: 'First paragraph.\n\nSecond paragraph.',
    },
  };

  test.describe('every registered template composes into a sendable payload', () => {
    for (const name of Object.keys(TEMPLATES) as TemplateName[]) {
      test(name, () => {
        // Each template declares its own params interface, so calling them
        // through a single loop needs the same erasure the send-email endpoint uses.
        const template = (TEMPLATES[name] as unknown as (p: Record<string, unknown>) => {
          subject: string;
          html: string;
          text: string;
        })(TEMPLATE_PARAMS[name]);

        const payload = withRecipient(GUEST, template);

        expect(payload.to, `${name} must carry a recipient`).toBe(GUEST.email);
        expect(payload.subject.length, `${name} must have a subject`).toBeGreaterThan(0);
        expect(payload.html.length, `${name} must have an HTML body`).toBeGreaterThan(0);
        expect(payload.text.length, `${name} must have a text body`).toBeGreaterThan(0);
      });
    }
  });
});

test.describe('automatic emails', () => {
  const event = { id: '1', name: 'Dinner', nameFr: 'Dîner', time: '7 PM', timeFr: '19 h', location: 'Village', type: 'Core', wedding: 'france' } as unknown as EventRecord;
  const base = { guestName: '<b>Odile</b> [x](https://example.org)', texts, guestsAttending: 'Odile, Bastien', coreEvents: [event], dietary: 'No nuts', calendarUrl: 'https://sargaux.com/x.ics' };

  test('a guest gets French by country, and only once all of that email’s French is approved', () => {
    const drafts = TEXT_ENTRIES.filter((entry) => entry.key.startsWith('emails.') && entry.french);
    const approve = (skip?: string) =>
      withSaved(Object.fromEntries(drafts.filter(({ key }) => key !== skip).map(({ key, en, fr }) => [key, { en, fr, frenchStatus: 'ready' as const }]))).emails;
    expect(emailLanguage('confirmation', texts, 'FRANCE')).toBe('en');
    for (const [country, lang] of [['FRANCE', 'fr'], ['CANADA', 'fr'], ['USA', 'en'], [null, 'en']] as const) {
      expect(emailLanguage('confirmation', approve(), country), String(country)).toBe(lang);
    }
    // Shared words hold back both emails, and one email's own words only itself.
    expect(emailLanguage('saveTheDate', approve('emails.shared.greeting'), 'FRANCE')).toBe('en');
    expect(emailLanguage('saveTheDate', approve('emails.confirmation.subject'), 'FRANCE')).toBe('fr');
    expect(emailLanguage('confirmation', approve('emails.confirmation.subject'), 'FRANCE')).toBe('en');
    // Changing the English later marks the French to check again.
    const edited = withSaved({ 'emails.shared.date': { en: 'Soon', fr: 'Bientôt', frenchStatus: 'check' } }).emails;
    expect(edited.shared.date.french).toBe('check');
    expect(siteText.emails.shared.date.french).toBeUndefined();
  });

  test('a confirmation is in one language throughout, with events in it too', () => {
    const french = rsvpConfirmation({ ...base, lang: 'fr', attending: true });
    for (const part of [french.html, french.text]) {
      for (const words of ['Dîner', '19 h', 'Événements', 'Invités présents', 'https://sargaux.com/france/lookbook', 'https://sargaux.com/france/rsvp']) expect(part).toContain(words);
      expect(part).not.toMatch(/Dinner|7 PM|Guests Attending|With love|\{guest name\}/);
    }
    expect(french.html).toContain('<html lang="fr">');
    expect(french.html).toContain('>Village de Sully</p>');
    const english = rsvpConfirmation({ ...base, lang: 'en', attending: true });
    expect(english.text).toContain('Events:\n  - Dinner (7 PM · Village)');
    expect(english.html).toContain('<strong>attending</strong>');
  });

  test('someone not coming gets no events, dress code or calendar', () => {
    const { html, text } = rsvpConfirmation({ ...base, lang: 'en', attending: false });
    for (const part of [html, text]) expect(part).not.toMatch(/Dinner|lookbook|x\.ics|No nuts/);
  });

  test('a name typed by a guest is only ever text', () => {
    for (const { html } of [rsvpConfirmation({ ...base, lang: 'en', attending: true }), saveTheDateFrance({ ...base, lang: 'en' })]) {
      expect(html).toContain('Dear &lt;b&gt;Odile&lt;/b&gt; [x](https://example.org),');
      expect(html).not.toContain('href="https://example.org');
    }
  });
});

test.describe('reminder-general body Markdown', () => {
  const render = (body: string) => reminderGeneral({ guestName: 'Alex Rivera', subject: 'S', body });

  test('bold, links and bullets become HTML', () => {
    const { html } = render(
      '**Meet Up Point:**\nBy the trees.\n\n* G train\n* Ferry\n\nBook [here](https://example.com/park?a=1&b=2).',
    );
    expect(html).toContain('<strong>Meet Up Point:</strong><br />By the trees.');
    expect(html).toMatch(/<ul[^>]*><li[^>]*>G train<\/li><li[^>]*>Ferry<\/li><\/ul>/);
    expect(html).toContain('<a href="https://example.com/park?a=1&amp;b=2"');
    expect(html).toContain('>here</a>');
    expect(html).not.toContain('**');
    expect(html).not.toContain('](');
  });

  test('plain-text part drops markers and spells out links', () => {
    const { text } = render('**Bold** and [here](https://example.com/x).\n\n- one\n- two\n\nSee [sargaux.com](http://sargaux.com/)');
    expect(text).toContain('Bold and here (https://example.com/x).');
    expect(text).toContain('• one\n• two');
    expect(text).toContain('See http://sargaux.com/');
  });

  test('bold never rewrites a URL, and can still wrap a link', () => {
    const { html, text } = render('Search [results](https://example.com/?q=**term**). **Book [here](https://example.com/b)**');
    expect(html).toContain('href="https://example.com/?q=**term**"');
    expect(html).toContain('<strong>Book <a href="https://example.com/b"');
    expect(text).toContain('results (https://example.com/?q=**term**)');
    expect(text).toContain('Book here (https://example.com/b)');
  });

  test('markup and unsafe link schemes are escaped, not rendered', () => {
    const { html } = render('<script>x</script> [bad](javascript:alert(1)) "quoted"');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain('&quot;quoted&quot;');
  });

  test('a body of brackets takes no time', () => {
    const start = performance.now();
    render('['.repeat(200_000));
    render('[a](https://'.repeat(20_000));
    expect(performance.now() - start).toBeLessThan(4000);
  });

  test('stray indentation and invisible paste characters are dropped', () => {
    const { html, text } = render('First.\n\u2800\n Second.');
    expect(html).toContain('>First.</p>');
    expect(html).toContain('>Second.</p>');
    expect(text).toBe('Dear Alex Rivera,\n\nFirst.\n\nSecond.');
  });
});
