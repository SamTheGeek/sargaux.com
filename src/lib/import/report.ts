/** The import report. It names guests, so it may only be written to `scripts/output/`. */
import type { ImportResult } from './apply';
import type { MapResult } from './map';
import { titleOf, type NotionExport } from './notion';
import type { Disagreement } from './rsvps';

const HEADINGS: Record<Disagreement['kind'], string> = {
  'links only': 'No response, but linked to events by hand',
  'declined by hand': 'Marked Declined by hand, with no response',
  'not covered': "Household members the household's latest response doesn't include",
  events: 'Response and Events Attending differ',
  status: 'Response and RSVP column differ',
  nights: 'Response and Staying nights differ',
  'not invited': 'Replied without an invitation',
  'shared response': 'One response for more than one household',
  'unknown event': 'Response names an event that is not in the catalog',
};

export function buildReport(
  data: NotionExport,
  mapped: MapResult,
  result: ImportResult,
  about: { source: string; target: string; write: boolean; missingPaths: string[] }
): string {
  const names = new Map(Object.values(data.pages).map(({ page }) => [page.id, titleOf(page).trim() || 'untitled']));
  const withNames = (line: string) =>
    line.replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, (id) => (names.has(id) ? `${names.get(id)} [${id.slice(-6)}]` : id));
  const list = (items: string[]) => (items.length ? items.map((item) => `- ${withNames(item).replaceAll('\n', ' ')}`).join('\n') : 'None.');
  const failed = result.checks.filter((check) => check.mismatches.length);
  const outcome = result.committed
    ? 'Written.'
    : about.write
      ? '**Nothing was written**, because the checks below failed.'
      : 'Dry run: everything was tried, checked and undone.';

  const open = mapped.disagreements.filter((item) => !item.settled);
  const disagreements = Object.entries(HEADINGS)
    .map(([kind, heading]) => [heading, open.filter((item) => item.kind === kind)] as const)
    .filter(([, items]) => items.length)
    .map(
      ([heading, items]) =>
        `### ${heading} (${items.length})\n\n` +
        list(items.map((item) => `**${names.get(item.guestId) ?? item.guestId}**${item.wedding ? ` (${item.wedding === 'nyc' ? 'New York' : 'France'})` : ''}: ${item.message}`))
    );

  return `# Notion import report

Contains guest names. Keep it out of Git.

- Export: ${about.source} (${data.exportedAt})
- Database: ${about.target}
- Result: ${outcome}
- Checks: ${failed.length ? `**${failed.length} failed**` : `all ${result.checks.length} passed`}

## Applied from the corrections file (${mapped.corrected.length})

${mapped.corrections ? list(mapped.corrected) : 'No corrections file was used.'}

## For Sam to decide: RSVPs (${open.length})

${disagreements.join('\n\n') || 'None.'}

## For Sam to decide: guest list

${mapped.decisions.map(({ heading, items }) => `### ${heading} (${items.length})\n\n${list(items)}`).join('\n\n') || 'None.'}

## For Sam to decide: changed in both places (${result.conflicts.length})

${list(result.conflicts)}

## Files not found in Wedding Docs (${mapped.unmatchedFiles.length})

${list(mapped.unmatchedFiles.map((file) => `${file.name} (${((file.bytes ?? 0) / 1e6).toFixed(1)} MB), on "${names.get(file.ownerId) ?? file.ownerId}"`))}

Recorded paths that no longer exist: ${about.missingPaths.length ? `\n\n${list(about.missingPaths)}` : 'none.'}

## Rows

| Table | Added | Changed | Hidden | Same | Kept from the new site |
|---|---|---|---|---|---|
${Object.entries(result.changes)
  .map(([name, tally]) => `| ${name} | ${tally.inserted} | ${tally.updated} | ${tally.hidden} | ${tally.unchanged} | ${tally.kept} |`)
  .join('\n')}

Hidden because Notion no longer has them:

${list(result.hidden)}

## What happened to RSVPs in this run

${list(result.notes)}

## Checks against the export

| Check | Compared | Kept from the new site | Listed above | Mismatches |
|---|---|---|---|---|
${result.checks.map((check) => `| ${check.name} | ${check.compared} | ${check.skipped} | ${check.explained} | ${check.mismatches.length} |`).join('\n')}

${failed.map((check) => `### ${check.name}\n\n${list(check.mismatches)}`).join('\n\n')}

## Remarks

${list(mapped.remarks)}
`;
}
