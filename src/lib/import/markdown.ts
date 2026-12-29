/**
 * Text typed inside a Notion page, as Markdown.
 *
 * Characters such as `*` are not escaped: these notes are read as plain text at
 * least as often as they are rendered, and exact text can be checked against
 * the export.
 */
import type { NotionBlock, NotionExport, NotionText } from './notion';

const MARKS = [
  ['code', '`'],
  ['bold', '**'],
  ['italic', '*'],
  ['strikethrough', '~~'],
] as const;

export function richText(items: NotionText[]): string {
  return items
    .map((item) => {
      const [, before, inner, after] = item.plain_text.match(/^(\s*)([\s\S]*?)(\s*)$/) ?? ['', '', item.plain_text, ''];
      if (!inner) return item.plain_text;
      const marked = MARKS.reduce((out, [name, mark]) => (item.annotations?.[name] ? mark + out + mark : out), inner);
      return before + (item.href && item.href !== inner ? `[${marked}](${item.href})` : marked) + after;
    })
    .join('');
}

interface BlockValue {
  rich_text?: NotionText[];
  caption?: NotionText[];
  checked?: boolean;
  title?: string;
  name?: string;
  url?: string;
  expression?: string;
  cells?: NotionText[][];
  synced_from?: { block_id?: string } | null;
  external?: { url: string };
  file?: { url: string };
}
export const blockValue = (block: NotionBlock) => (block[block.type] ?? {}) as BlockValue;

/** Every block in the export, so a synced copy can be read from its original. */
export function indexBlocks(data: NotionExport): Map<string, { block: NotionBlock; pageId: string }> {
  const index = new Map<string, { block: NotionBlock; pageId: string }>();
  const walk = (blocks: NotionBlock[], pageId: string) => {
    for (const block of blocks) {
      index.set(block.id, { block, pageId });
      walk(block.children ?? [], pageId);
    }
  };
  for (const { page, blocks } of Object.values(data.pages)) walk(blocks, page.id);
  return index;
}
export type BlockIndex = ReturnType<typeof indexBlocks>;

/** A synced copy exported without its text has it on the original block. */
export function childrenOf(block: NotionBlock, index: BlockIndex): NotionBlock[] {
  if (block.children?.length) return block.children;
  const source = block.type === 'synced_block' ? blockValue(block).synced_from?.block_id : undefined;
  return (source && index.get(source)?.block.children) || [];
}

const indent = (value: string, by: string) => value.replace(/^(?=.)/gm, by);
const LISTS = ['bulleted_list_item', 'numbered_list_item', 'to_do'];

export interface MarkdownResult {
  text: string;
  /** Things with no Markdown form, for the report. */
  skipped: string[];
}

export function blocksToMarkdown(blocks: NotionBlock[], index: BlockIndex): MarkdownResult {
  const skipped: string[] = [];

  function file(block: NotionBlock): string {
    const value = blockValue(block);
    const caption = richText(value.caption ?? []);
    if (value.external) return value.external.url ? `[${caption || value.external.url}](${value.external.url})` : '';
    const name = value.name || (value.file ? decodeURIComponent(new URL(value.file.url).pathname.split('/').pop() ?? '') : '');
    return `[${block.type === 'image' ? 'Image' : 'File'}: ${name}]${caption ? ` ${caption}` : ''}`;
  }

  function table(rows: NotionBlock[]): string {
    const cells = rows.map((row) =>
      (blockValue(row).cells ?? []).map((cell) => richText(cell).replaceAll('|', '\\|').replaceAll('\n', '<br>'))
    );
    if (!cells.length) return '';
    const line = (row: string[]) => `| ${row.join(' | ')} |`;
    return [line(cells[0].map(() => '')), line(cells[0].map(() => '---')), ...cells.map(line)].join('\n');
  }

  function render(list: NotionBlock[]): string {
    let out = '';
    let previous = '';
    let count = 0;
    for (const block of list) {
      count = block.type === 'numbered_list_item' ? count + 1 : 0;
      const piece = one(block, count);
      if (!piece.trim()) {
        if (block.type === 'paragraph') previous = '';
        continue;
      }
      const tight = block.type === previous && LISTS.includes(block.type);
      out += (out ? (tight ? '\n' : '\n\n') : '') + piece;
      previous = block.type;
    }
    return out;
  }

  function one(block: NotionBlock, count: number): string {
    const value = blockValue(block);
    const own = richText(value.rich_text ?? []);
    const children = childrenOf(block, index);
    const below = () => render(children);
    const withBelow = (head: string) => [head, below()].filter((part) => part.trim()).join('\n\n');
    const listItem = (mark: string) => {
      const inner = below();
      if (!own.trim() && !inner.trim()) return '';
      return mark + indent(own, '  ').trimStart() + (inner.trim() ? `\n${indent(inner, '  ')}` : '');
    };

    switch (block.type) {
      case 'heading_1':
      case 'heading_2':
      case 'heading_3':
      case 'heading_4':
        return withBelow(own.trim() ? `${'#'.repeat(Number(block.type.at(-1)))} ${own}` : '');
      case 'bulleted_list_item':
        return listItem('- ');
      case 'numbered_list_item':
        return listItem(`${count}. `);
      case 'to_do':
        return listItem(value.checked ? '- [x] ' : '- [ ] ');
      case 'callout':
      case 'quote': {
        const inner = withBelow(own);
        return inner.trim() ? inner.split('\n').map((line) => `> ${line}`.trimEnd()).join('\n') : '';
      }
      case 'divider':
        return '---';
      case 'table':
        return table(children);
      case 'image':
      case 'file':
      case 'pdf':
      case 'video':
      case 'audio':
        return file(block);
      case 'embed':
      case 'bookmark':
      case 'link_preview':
        return withBelow(value.url ? `<${value.url}>` : '');
      case 'child_page':
        return `[Sub-page: ${value.title || 'untitled'}]`;
      case 'child_database':
        // "Untitled" ones are filtered views of a table that is imported anyway.
        if (!value.title || value.title === 'Untitled') return '';
        return `[Table: ${value.title.trim()}]`;
      case 'synced_block': {
        const inner = below();
        if (!inner && value.synced_from) skipped.push(`synced block ${block.id}: its original is not in the export`);
        return inner;
      }
      case 'paragraph':
      case 'toggle':
      case 'column':
      case 'column_list':
        return withBelow(own);
      default:
        // Buttons arrive as "unsupported" and hold no text.
        skipped.push(`${(block.unsupported as { block_type?: string } | undefined)?.block_type ?? block.type} ${block.id}`);
        return withBelow(own || (value.expression ?? ''));
    }
  }

  return { text: render(blocks), skipped };
}
