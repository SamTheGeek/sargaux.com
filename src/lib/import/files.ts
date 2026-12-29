/** Finds exported files in the shared Wedding Docs folder. Only ever reads. */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import type { ExportedFile } from './notion';

export const WEDDING_DOCS = join(homedir(), 'Library/Mobile Documents/com~apple~CloudDocs/Wedding Docs');

async function checksum(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

export interface MatchedFile extends ExportedFile {
  checksum: string;
  /** Relative to Wedding Docs, always as composed characters. Null when it isn't there. */
  docsPath: string | null;
  /** Other places with an identical copy. */
  copies: string[];
}

export async function matchFiles(exportFolder: string, files: ExportedFile[], docsFolder: string): Promise<MatchedFile[]> {
  const sizes = new Set(files.map((file) => file.bytes));
  const found = new Map<string, string[]>();
  for (const entry of await readdir(docsFolder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || entry.name === '.DS_Store') continue;
    const path = join(entry.parentPath, entry.name);
    // A copy of the export itself, kept there as a backup, is not where the files live.
    if (/(^|\/)notion-export-/.test(relative(docsFolder, path))) continue;
    // Reading a file that is only in iCloud downloads it, so skip any that can't match.
    if (!sizes.has((await stat(path)).size)) continue;
    const key = await checksum(path);
    found.set(key, [...(found.get(key) ?? []), relative(docsFolder, path).normalize('NFC')]);
  }
  const matched: MatchedFile[] = [];
  for (const file of files) {
    if (!file.path) throw new Error(`"${file.name}" was not downloaded by the export.`);
    const key = await checksum(join(exportFolder, file.path));
    const [docsPath = null, ...copies] = (found.get(key) ?? []).sort((a, b) => a.length - b.length || a.localeCompare(b));
    matched.push({ ...file, checksum: key, docsPath, copies });
  }
  return matched;
}

/** Recorded paths that no longer exist under the folder. */
export async function missingPaths(docsFolder: string, paths: string[]): Promise<string[]> {
  const missing: string[] = [];
  for (const path of new Set(paths)) {
    const there = await stat(join(docsFolder, path)).then(() => true, () => false);
    if (!there) missing.push(path);
  }
  return missing;
}
