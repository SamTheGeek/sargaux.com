import { expect, test } from '@playwright/test';
import { renderMarkdown } from '../src/lib/admin/markdown';
import { columnsOf, isScreenTable, SCREENS, type ScreenTable } from '../src/lib/admin/tables';
import { editableColumns } from '../src/lib/store/records';

test('every editable column has a field, and every field can be saved', () => {
  for (const table of Object.keys(SCREENS) as ScreenTable[]) {
    expect(SCREENS[table].fields.flatMap(columnsOf).sort(), table).toEqual(editableColumns(table).sort());
  }
  for (const other of ['seats', 'admins', 'constructor', '__proto__', undefined]) expect(isScreenTable(other)).toBe(false);
});

test('Markdown becomes headings, lists, tables and links', () => {
  const html = renderMarkdown('# Plan\n\nCall **Ada** at https://example.com/a_b_c.\n\n- One\n  - Two\n1. First\n\n| Who | What |\n| --- | --- |\n| Bo | Cake |');
  expect(html).toContain('<h3>Plan</h3>');
  expect(html).toContain('Call <strong>Ada</strong> at <a href="https://example.com/a_b_c" rel="noreferrer">https://example.com/a_b_c</a>.');
  expect(html).toContain('<li>One<ul><li>Two</li></ul></li>');
  expect(html).toContain('<th>Who</th>');
  expect(html).toContain('<td>Cake</td>');
});

test('Markdown can never add markup or scripts of its own', () => {
  for (const source of [
    '<script>alert(1)</script>',
    '# <img src=x onerror=alert(1)>',
    '- <b onclick=alert(1)>x</b>',
    '| <svg onload=alert(1)> |',
    '```\n<iframe>\n```',
    '[x](javascript:alert(1))',
    '[x](https://example.com/"onmouseover="alert(1))',
    'https://example.com/"onmouseover="alert(1)',
    '[<img src=x>](https://example.com)',
  ]) {
    const html = renderMarkdown(source);
    expect(html, source).not.toMatch(/<(script|img|b|svg|iframe)\b|href="javascript|"\s*onmouseover=/i);
  }
});

test('a quote holds headings, lists and tables, and quotes inside it only go so deep', () => {
  const html = renderMarkdown('> # Plan\n> - One\n>\n> | Who |\n> | --- |\n> | Bo |\n>> Inner');
  expect(html).toMatch(/^<blockquote><h3>Plan<\/h3>\n<ul><li>One<\/li><\/ul>/);
  expect(html).toContain('<td>Bo</td>');
  expect(html).toContain('<blockquote><p>Inner</p></blockquote>');
  const deep = renderMarkdown(`${'>'.repeat(20_000)} **end**`);
  expect(deep.match(/<blockquote>/g)).toHaveLength(5);
  expect(deep).toContain('<strong>end</strong>');
});

test('a page of brackets takes no time, and long addresses still link', () => {
  const start = performance.now();
  renderMarkdown('['.repeat(200_000));
  renderMarkdown('[a]('.repeat(50_000));
  expect(performance.now() - start).toBeLessThan(2000);
  const url = `https://example.com/${'a'.repeat(1500)}`;
  expect(renderMarkdown(`[${'b'.repeat(300)}](${url})`)).toContain(`href="${url}"`);
});
