import { expect, test } from '@playwright/test';
import { siteText, strings, type LocalizedString } from '../src/content/strings';
import { placeholdersIn, TEXT_VALUES } from '../src/content/text-values';
import { textBlocks, textEmailHtml, textInline, textPlain } from '../src/lib/text-markdown';
import savedText from '../src/content/saved-text.json' with { type: 'json' };
import { withSaved } from '../src/content/site-text';
import { TEXT_BY_KEY, TEXT_ENTRIES } from '../src/content/text-names';
import { markedHtml, previewHtml } from '../src/lib/admin/text-preview';

/** Every entry, by its path. */
function entries(node: object, path: string[] = []): [string, LocalizedString & { rich?: true }][] {
  return Object.entries(node).flatMap(([key, value]) => {
    if (!value || typeof value !== 'object') return [];
    const here = [...path, key];
    return typeof value.en === 'string' ? [[here.join('.'), value] as [string, LocalizedString]] : entries(value, here);
  });
}

test('every placeholder is one we know, and pages only see the ones they fill themselves', () => {
  const unknown = entries(siteText).flatMap(([key, { en, fr }]) =>
    placeholdersIn(en + fr).filter((name) => !(name in TEXT_VALUES)).map((name) => `${key}: {${name}}`)
  );
  expect(unknown).toEqual([]);
  expect(entries(strings).filter(([, { en, fr }]) => /RSVP deadline\}/.test(en + fr))).toEqual([]);
  expect(strings.france.rsvp.form.canUpdate.fr).toContain(strings.france.rsvp.deadlineDate.fr);
});

test('short text has no Markdown, whose marks would show', () => {
  const marked = entries(siteText).filter(([, { en, fr, rich }]) => !rich && /\*\*|\]\(/.test(en + fr));
  expect(marked.map(([key]) => key)).toEqual([]);
});

test('Markdown on a page: paragraphs, breaks, lists, bold, italic and links', () => {
  const source = '**One** and *two*\nnext line\n\n- a\n- b\n\n[Travel](/france/travel) or [a map](https://example.com/?a=1&b=2)';
  expect(textBlocks(source, { linkClass: 'x' })).toBe(
    '<p><strong>One</strong> and <em>two</em><br>next line</p><ul><li>a</li><li>b</li></ul>' +
      '<p><a href="/france/travel" class="x">Travel</a> or <a href="https://example.com/?a=1&amp;b=2" class="x" target="_blank" rel="noopener">a map</a></p>'
  );
  expect(textInline('One\n\nTwo')).toBe('One<br><br>Two');
});

test('HTML and unsafe links are shown as typed', () => {
  // Emails: email-unit.spec.ts.
  for (const render of [textBlocks, textInline]) {
    const html = render('<img src=x onerror=alert(1)> [a](javascript:alert(1)) [b](//example.com) [c](https://example.com/"onclick="x)');
    expect(html).not.toMatch(/<img|href="(javascript|\/\/)|"onclick/);
    expect(html).toContain('&lt;img');
  }
});

test('an email spells out links to our own pages', () => {
  expect(textEmailHtml('[Travel](/france/travel)', '', '#000')).toContain('href="https://sargaux.com/france/travel"');
  expect(textPlain('**See** the [Travel page](/france/travel)')).toBe('See the Travel page (https://sargaux.com/france/travel)');
});

test('every text has a page and a name nobody could mix up with another', () => {
  const seen = new Set<string>();
  for (const { key, page, name } of TEXT_ENTRIES) {
    expect(page.trim() && name.trim(), key).toBeTruthy();
    const title = `${page}: ${name}`.toLowerCase();
    expect(seen.has(title), `${key} is also called “${title}”`).toBe(false);
    seen.add(title);
  }
});

test('an edit shows on the site, with deadlines filled in, and the rest stays as it is', () => {
  const edited = withSaved({
    'france.rsvp.deadlineDate': { en: 'March 1', fr: '1er mars' },
    'france.faq.items.wifi.a': { en: 'Reply by {France RSVP deadline}', fr: 'Avant le {France RSVP deadline}' },
    'france.faq.gone': { en: 'x', fr: 'x' },
    __proto__: { en: 'x', fr: 'x' },
  });
  expect(edited.france.faq.items.wifi.a).toMatchObject({ en: 'Reply by March 1', fr: 'Avant le 1er mars', rich: strings.france.faq.items.wifi.a.rich });
  expect(edited.france.faq).not.toHaveProperty('gone');
  expect(edited.nyc).toEqual(strings.nyc);
  expect(withSaved({})).toBe(strings);
});

test('the preview marks what gets filled in, and never runs what was typed', () => {
  const html = previewHtml('**Hi** {room price} {nope} <img src=x onerror=alert(1)>', true, { 'room price': '<b>€90' });
  expect(html).toContain('<strong>Hi</strong>');
  expect(html).toContain('<span class="admin-value" title="room price">&lt;b&gt;€90</span>');
  expect(html).toContain('{nope}');
  expect(html).not.toMatch(/<img|<b>/);
  expect(markedHtml('{room price}', { 'room price': 'x' })).toContain('>room price</span>');
});

test('the exported text only holds texts the site has', () => {
  for (const key of Object.keys(savedText)) expect(TEXT_BY_KEY.has(key), key).toBe(true);
});

test('bold and italic can sit inside each other, and their tags never cross', () => {
  const cases = {
    '**one *two***': '<strong>one <em>two</em></strong>',
    '***one* two**': '<strong><em>one</em> two</strong>',
    '***both***': '<strong><em>both</em></strong>',
    '*one **two** three*': '<em>one <strong>two</strong> three</em>',
    '*one **two* three**': '*one <strong>two* three</strong>',
    '**[*a*](/nyc) b** **c**': '<strong><a href="/nyc"><em>a</em></a> b</strong> <strong>c</strong>',
  };
  for (const [source, html] of Object.entries(cases)) expect(textInline(source), source).toBe(html);
  expect(textPlain('**one *two***')).toBe('one two');
});
