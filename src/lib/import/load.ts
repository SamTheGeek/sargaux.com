/** Reads an export folder from disk and refuses an incomplete one. */
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { joinText, type ExportedFile, type NotionDatabase, type NotionExport, type NotionPage } from './notion';

interface Manifest {
  exportedAt: string;
  pages: number;
  databases: { name: string; id: string; rows: number }[];
  files: ExportedFile[];
  problems: NotionExport['problems'];
}

const json = async <T>(path: string) => JSON.parse(await readFile(path, 'utf8')) as T;
const jsonFiles = async (folder: string) => (await readdir(folder)).filter((name) => name.endsWith('.json'));

export async function loadExport(folder: string): Promise<NotionExport> {
  const manifest = await json<Manifest>(join(folder, 'manifest.json'));
  const data: NotionExport = {
    exportedAt: manifest.exportedAt, databases: {}, pages: {}, files: manifest.files, problems: manifest.problems,
  };
  for (const name of await jsonFiles(join(folder, 'databases'))) {
    const database = await json<NotionDatabase>(join(folder, 'databases', name));
    const title = joinText(database.schema.title).trim();
    if (data.databases[title]) throw new Error(`The export has two tables called "${title}".`);
    data.databases[title] = database;
  }
  for (const name of await jsonFiles(join(folder, 'pages'))) {
    const page = await json<NotionPage>(join(folder, 'pages', name));
    data.pages[page.page.id] = page;
  }

  // A half-finished export must not look like rows deleted in Notion.
  for (const { name, rows } of manifest.databases) {
    const found = data.databases[name.trim()]?.rows.length;
    if (found !== rows) throw new Error(`"${name.trim()}" has ${found ?? 'no'} rows, but the export recorded ${rows}.`);
  }
  if (Object.keys(data.databases).length !== manifest.databases.length) throw new Error('The export has an unexpected table.');
  if (Object.keys(data.pages).length !== manifest.pages) throw new Error('Some pages are missing from the export.');
  for (const { rows } of Object.values(data.databases)) {
    const lost = rows.find((row) => !data.pages[row.id]);
    if (lost) throw new Error(`The page text of ${lost.id} is missing from the export.`);
  }
  return data;
}
