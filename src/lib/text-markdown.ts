/**
 * The Markdown our own text can use, on the site and in emails: paragraphs,
 * line breaks, "- " lists, **bold**, *italic* and [links](https://…). Anything
 * else, HTML included, is shown as typed.
 *
 * Notes and plans in /admin have their own, larger set (`src/lib/admin/markdown.ts`).
 */
const SITE = 'https://sargaux.com';

type Block = { kind: 'p'; lines: string[] } | { kind: 'ul'; items: string[] };

/** What each output does with the parts. `text` gets the raw text, and must escape it if it needs to. */
interface Writer {
  text(raw: string): string;
  bold(inner: string): string;
  italic(inner: string): string;
  link(label: string, url: string): string;
}

/** `•` is typed as often as `-` in emails. */
const BULLET = /^[-*•]\s+/;
/** Characters people paste without seeing them. Joined emoji keep the joiner they need. */
const INVISIBLE =
  /[\u2800\u200B\u200C\u2060\uFEFF]|(?<![\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F])\u200D|\u200D(?!\p{Extended_Pictographic})/gu;
/**
 * Web and email addresses, and pages on this site. Not `//host`, which is another site.
 * With limits, or a text full of "[" would be searched to its end from each one.
 */
const LINK = /\[([^\]]{1,300})\]\(((?:https?:\/\/|mailto:|\/(?![/\\]))[^\s)]{0,2000})\)/g;
/** The last two stars of three, so `**one *two***` ends its italic first. */
const BOLD = /\*\*(.+?)\*\*(?!\*)/g;
const ITALIC = /(?<![*\p{L}\p{N}])\*([^*\s](?:[^*]*[^*\s])?)\*(?![*\p{L}\p{N}])/gu;

function parse(source: string): Block[] {
  const blocks: Block[] = [];
  let current: Block | null = null;
  for (const raw of source.replace(INVISIBLE, '').replace(/\u0000/g, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) {
      current = null;
    } else if (BULLET.test(line)) {
      if (current?.kind !== 'ul') blocks.push((current = { kind: 'ul', items: [] }));
      current.items.push(line.replace(BULLET, ''));
    } else {
      if (current?.kind !== 'p') blocks.push((current = { kind: 'p', lines: [] }));
      current.lines.push(line);
    }
  }
  return blocks;
}

function inline(raw: string, out: Writer): string {
  // Finished parts are set aside, so nothing later can match across them or their tags:
  // links first, as an address keeps its stars and can sit inside bold, then bold.
  const parts: string[] = [];
  const hold = (part: string) => `\u0000${parts.push(part) - 1}\u0000`;
  const italics = (text: string) => text.replace(ITALIC, (_, inner: string) => out.italic(inner));
  const style = (text: string) => italics(out.text(text).replace(BOLD, (_, inner: string) => hold(out.bold(italics(inner)))));
  const restore = (text: string): string => text.replace(/\u0000(\d+)\u0000/g, (_, i: string) => restore(parts[Number(i)]));
  return restore(style(raw.replace(LINK, (_, label: string, url: string) => hold(out.link(style(label), url)))));
}

export const escapeHtml = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const html = (link: Writer['link']): Writer => ({
  text: escapeHtml,
  bold: (inner) => `<strong>${inner}</strong>`,
  italic: (inner) => `<em>${inner}</em>`,
  link,
});

export interface PageOptions {
  /** Class for each link. */
  linkClass?: string;
  /** Class for each paragraph. */
  paragraphClass?: string;
}

const classAttr = (name?: string) => (name ? ` class="${escapeHtml(name)}"` : '');

function pageWriter({ linkClass }: PageOptions): Writer {
  return html((label, url) => {
    const newTab = /^https?:/.test(url) ? ' target="_blank" rel="noopener"' : '';
    return `<a href="${escapeHtml(url)}"${classAttr(linkClass)}${newTab}>${label}</a>`;
  });
}

/** For a page, as `<p>` and `<ul>`. */
export function textBlocks(source: string, options: PageOptions = {}): string {
  const out = pageWriter(options);
  return parse(source)
    .map((block) =>
      block.kind === 'p'
        ? `<p${classAttr(options.paragraphClass)}>${block.lines.map((line) => inline(line, out)).join('<br>')}</p>`
        : `<ul>${block.items.map((item) => `<li>${inline(item, out)}</li>`).join('')}</ul>`
    )
    .join('');
}

/** For a page, inside a `<p>`, `<li>` or `<span>` of its own: line breaks instead of paragraphs. */
export function textInline(source: string, options: PageOptions = {}): string {
  const out = pageWriter(options);
  return parse(source)
    .map((block) =>
      (block.kind === 'p' ? block.lines.map((line) => inline(line, out)) : block.items.map((item) => `• ${inline(item, out)}`)).join('<br>')
    )
    .join('<br><br>');
}

const absolute = (url: string) => (url.startsWith('/') ? SITE + url : url);

/** For an email, where every style is written on its own element. */
export function textEmailHtml(source: string, textStyle: string, linkColor: string): string {
  const out = html(
    (label, url) => `<a href="${escapeHtml(absolute(url))}" style="color:${linkColor};text-decoration:underline;">${label}</a>`
  );
  return parse(source)
    .map((block) =>
      block.kind === 'p'
        ? `<p style="margin:0 0 16px;${textStyle}">${block.lines.map((line) => inline(line, out)).join('<br />')}</p>`
        : `<ul style="margin:0 0 16px;padding-left:22px;${textStyle}">${block.items
            .map((item) => `<li style="margin:0 0 6px;">${inline(item, out)}</li>`)
            .join('')}</ul>`
    )
    .join('\n');
}

const plain: Writer = {
  text: (raw) => raw,
  bold: (inner) => inner,
  italic: (inner) => inner,
  link: (label, url) => {
    const full = absolute(url);
    const bare = full.replace(/^(?:https?:\/\/|mailto:)/, '').replace(/\/$/, '');
    return label === bare || label === full ? full : `${label} (${full})`;
  },
};

/** For an email's plain-text copy: marks removed, links spelled out. */
export function textPlain(source: string): string {
  return parse(source)
    .map((block) =>
      block.kind === 'p'
        ? block.lines.map((line) => inline(line, plain)).join('\n')
        : block.items.map((item) => `• ${inline(item, plain)}`).join('\n')
    )
    .join('\n\n');
}
