/** How a text looks while it is edited. Runs in the browser too, so it stays free of server code. */
import { escapeHtml, textBlocks } from '../text-markdown';

/** What each placeholder says now, in one language. */
export type Values = Record<string, string>;

const chip = (shown: string, name: string): string => `<span class="admin-value" title="${escapeHtml(name)}">${escapeHtml(shown)}</span>`;
/** After escaping, so a name is as safe as the text around it. Links have no placeholders in them. */
const replace = (html: string, values: Values, show: (name: string) => string): string =>
  html.replace(/\{([^{}<>]+)\}/g, (typed, name: string) => (Object.hasOwn(values, name) ? chip(show(name), name) : typed));

/** The text with its Markdown and with values in place of placeholders, each marked. */
export const previewHtml = (text: string, rich: boolean, values: Values): string =>
  replace(rich ? textBlocks(text) : `<p>${escapeHtml(text)}</p>`, values, (name) => values[name]);

/** The text as typed, with each placeholder's name marked. For lists and history. */
export const markedHtml = (text: string, names: Values): string => replace(escapeHtml(text), names, (name) => name);
