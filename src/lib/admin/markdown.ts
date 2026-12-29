/**
 * The small part of Markdown our notes and planning pages use, as safe HTML.
 * Everything is escaped first, so text can never add markup of its own.
 */
const escape = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Only addresses that open a page or an email. Escaped input, so it can't leave the attribute. */
const SAFE_LINK = /^(https?:\/\/|mailto:)/i;
const anchor = (url: string, label: string) => `<a href="${url}" rel="noreferrer">${label}</a>`;

/** The label has a limit, or a page of "[" would be searched to its end from each one. */
const LINK = /\[([^\]]{1,300})\]\(([^()\s]*(?:\([^()\s]*\)[^()\s]*)*)\)/g;

function inline(text: string): string {
  // Links are set aside while the rest is marked up, so an address keeps its underscores and stars.
  const links: string[] = [];
  const keep = (html: string) => `\u0000${links.push(html) - 1}\u0000`;
  return escape(text.replaceAll('\u0000', ''))
    .replace(LINK, (all, label, url) => (SAFE_LINK.test(url) ? keep(anchor(url, label)) : all))
    .replace(/https?:\/\/(?:(?!&quot;|&lt;|&gt;)[^\s\u0000])+[^\s\u0000.,;:!?)]/g, (url) => keep(anchor(url, url)))
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*\w])\*([^*\s][^*]*)\*(?![*\w])/g, '$1<i>$2</i>')
    .replace(/~~([^~]+)~~/g, '<s>$1</s>')
    .replace(/\u0000(\d+)\u0000/g, (_, index) => links[Number(index)]);
}

const ITEM = /^(\s*)([-*]|\d+[.)])\s+(.*)$/;
const cells = (line: string) => line.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim());

function list(lines: string[]): string {
  const [, indent, marker] = lines[0].match(ITEM)!;
  const tag = /\d/.test(marker) ? 'ol' : 'ul';
  const items: string[] = [];
  for (let i = 0; i < lines.length; ) {
    const text = lines[i].match(ITEM)![3];
    const inner: string[] = [];
    for (i += 1; i < lines.length && lines[i].match(ITEM)![1].length > indent.length; i += 1) inner.push(lines[i]);
    const done = text.replace(/^\[( |x)\]\s+/i, (_, mark) => (mark === ' ' ? '☐ ' : '☑ '));
    items.push(`<li>${inline(done)}${inner.length ? list(inner) : ''}</li>`);
  }
  return `<${tag}>${items.join('')}</${tag}>`;
}

/** Quotes inside quotes, before the rest is plain text. */
const MAX_QUOTES = 5;

/** Headings start at `<h3>`, below the page's own. */
export function renderMarkdown(source: string, quotes = 0): string {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const html: string[] = [];
  const take = (matches: (line: string) => boolean, from: number): string[] => {
    let end = from;
    while (end < lines.length && matches(lines[end])) end += 1;
    return lines.slice(from, end);
  };
  const plain = (line: string) =>
    line.trim() !== '' && !/^#{1,6}\s/.test(line) && !ITEM.test(line) && !/^\s*(>|\||```)/.test(line) && !/^\s*(-{3,}|\*{3,})\s*$/.test(line);

  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    let used = 1;
    if (line.trim() === '') {
      // A gap between blocks.
    } else if (heading) {
      const level = Math.min(heading[1].length + 2, 6);
      html.push(`<h${level}>${inline(heading[2])}</h${level}>`);
    } else if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      html.push('<hr>');
    } else if (/^\s*```/.test(line)) {
      const code = take((next) => !/^\s*```/.test(next), i + 1);
      html.push(`<pre>${escape(code.join('\n'))}</pre>`);
      used = code.length + 2;
    } else if (ITEM.test(line)) {
      const block = take((next) => ITEM.test(next), i);
      html.push(list(block));
      used = block.length;
    } else if (/^\s*>/.test(line)) {
      const block = take((next) => /^\s*>/.test(next), i);
      const inside = block.map((quote) => quote.replace(/^\s*>\s?/, ''));
      const content = quotes + 1 < MAX_QUOTES ? renderMarkdown(inside.join('\n'), quotes + 1) : inside.map(inline).join('<br>');
      html.push(`<blockquote>${content}</blockquote>`);
      used = block.length;
    } else if (/^\s*\|/.test(line)) {
      const block = take((next) => /^\s*\|/.test(next), i);
      const [head, ...body] = block.filter((row) => !/^[\s|:-]+$/.test(row));
      if (head) {
        const row = (tag: string, text: string) => `<tr>${cells(text).map((cell) => `<${tag}>${inline(cell)}</${tag}>`).join('')}</tr>`;
        html.push(
          `<div class="admin-scroll" tabindex="0" role="region" aria-label="Table"><table class="admin-table"><thead>${row('th', head)}</thead><tbody>${body.map((text) => row('td', text)).join('')}</tbody></table></div>`
        );
      }
      used = block.length;
    } else {
      // At least this line, or an odd one would never be passed.
      const block = [line, ...take(plain, i + 1)];
      html.push(`<p>${block.map(inline).join('<br>')}</p>`);
      used = block.length;
    }
    i += used;
  }
  return html.join('\n');
}
