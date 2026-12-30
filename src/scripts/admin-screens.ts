/**
 * The browser half of the admin screens. Forms and buttons say what they do in
 * `data-` attributes; this sends it, asks first when the server says so, and shows
 * the result with an Undo button. Loaded by AdminShell on every signed-in page.
 */
import type { Changed, Question } from '../lib/admin/changes';
import type { GuestActionInput, RecordedAnswer, Wedding } from '../lib/store/contract';
import { normalize } from '../lib/normalize';
import { post, RequestError } from './admin-access';
import { settleAddress } from './admin-address';

const flash = document.querySelector<HTMLElement>('#admin-flash')!;
const errorBox = document.querySelector<HTMLElement>('#admin-error')!;
const dialog = document.querySelector<HTMLDialogElement>('#admin-confirm')!;
// Not a submit button, or Enter in a text box would press it.
dialog.querySelector('[data-cancel]')!.addEventListener('click', () => dialog.close('no'));

// ── Results ─────────────────────────────────────────────────────────────────

const FLASH_KEY = 'admin-flash';
interface Flash {
  text: string;
  warnings: string[];
  batchId?: string;
}

export function element(tag: string, text: string, className = ''): HTMLElement {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

function showFlash({ text, warnings, batchId }: Flash): void {
  flash.replaceChildren(element('p', text), ...warnings.map((warning) => element('p', warning)));
  if (!batchId) return;
  const undo = element('button', 'Undo', 'btn btn-outline admin-small') as HTMLButtonElement;
  undo.type = 'button';
  undo.addEventListener('click', () => run(undo, () => undoChange(batchId)));
  flash.append(undo);
}

/** A window hides the page behind it, so it passes a box of its own. */
export function showError(error: unknown, box: HTMLElement = errorBox, reload: () => void = () => leave()): void {
  box.replaceChildren(element('p', error instanceof Error ? error.message : 'Something went wrong. Please try again.'));
  if (error instanceof RequestError && error.code === 'unauthorized') {
    box.replaceChildren(element('p', 'You are signed out. Sign in again in another tab, then try once more here.'));
  }
  if (error instanceof RequestError && error.code === 'stale') {
    const button = element('button', 'Reload', 'btn btn-outline admin-small') as HTMLButtonElement;
    button.type = 'button';
    button.addEventListener('click', reload);
    if (box === errorBox) box.append(element('p', 'Reloading loses what you typed here, so copy anything you need first.'));
    box.append(button);
  }
  box.scrollIntoView({ block: 'nearest' });
}

/** Set while leaving on purpose, so the browser doesn't ask about unsaved edits. */
let leaving = false;
function leave(to?: string): void {
  leaving = true;
  if (to) location.assign(to);
  else location.reload();
}

/** Shows the result on the page that comes next, which has the new state. */
export function finish(text: string, { batchId, warnings }: Pick<Changed, 'warnings'> & Partial<Changed>, to?: string): void {
  try {
    sessionStorage.setItem(FLASH_KEY, JSON.stringify({ text, warnings, batchId } satisfies Flash));
  } catch {
    // Private browsing may refuse. The change is saved either way.
  }
  leave(to);
}

const stored = sessionStorage.getItem(FLASH_KEY);
if (stored) {
  sessionStorage.removeItem(FLASH_KEY);
  // After the page is ready, or screen readers miss the change to a live region.
  setTimeout(() => showFlash(JSON.parse(stored) as Flash), 100);
}

// ── Asking first ────────────────────────────────────────────────────────────

type Choices = NonNullable<Question['choices']>;

/** Built from text, never HTML: names and addresses are whatever somebody typed. */
function textBox(name: string, label: string, value: string): HTMLElement {
  const field = element('div', '', 'admin-field');
  const input = document.createElement('input');
  Object.assign(input, { type: 'text', id: `ask-${name}`, name, value, autocomplete: 'off', maxLength: 300 });
  const words = element('label', label) as HTMLLabelElement;
  words.htmlFor = input.id;
  field.append(words, input);
  return field;
}

function radio(name: string, value: string, text: string, detail: string, checked = false): HTMLElement {
  const label = element('label', '', 'admin-check admin-option');
  const input = document.createElement('input');
  Object.assign(input, { type: 'radio', name, value, required: true, defaultChecked: checked });
  const words = element('span', text);
  words.append(element('span', detail, 'admin-detail'));
  label.append(input, words);
  return label;
}

function group(legend: string, ...content: HTMLElement[]): HTMLElement {
  const box = element('fieldset', '', 'admin-field');
  box.append(element('legend', legend), ...content);
  return box;
}

function questionsFor(choices: Choices): HTMLElement[] {
  if (choices.kind === 'split') {
    return [
      group(
        'New envelopes',
        textBox('stayingLine', 'For the people who stay', choices.stayingLine),
        textBox('leavingLine', 'For the people who move out', choices.leavingLine),
        element('p', 'Change these if you like. Left empty, a line is worked out from the names.', 'admin-detail')
      ),
    ];
  }
  const { oldLines, newLine, addresses } = choices;
  const asked: HTMLElement[] = [];
  if (oldLines.length > 0) {
    const old = element('div', '');
    old.append(
      element('p', 'What they have now', 'admin-detail'),
      ...oldLines.map(({ line, household }, i) => radio('envelopeLine', line, line, household, !newLine && i === 0))
    );
    const both = element('div', '', 'admin-sides');
    both.append(old);
    if (newLine) {
      const fresh = element('div', '');
      fresh.append(element('p', 'Worked out again', 'admin-detail'), radio('envelopeLine', newLine, newLine, 'Everyone together', true));
      both.append(fresh);
    }
    asked.push(group('First line on new envelopes', both, element('p', 'They can still log in with the others.', 'admin-detail')));
  }
  if (addresses.length > 0) {
    asked.push(group('Their addresses differ. Which one is right?', ...addresses.map((one) => radio('addressFrom', one.householdId, one.address, one.household))));
  }
  return asked;
}

/** Null when they choose not to go ahead. Otherwise their answers, by name. */
function ask({ summary, warnings, lines, choices }: Omit<Question, 'code'>, goAhead: string): Promise<Record<string, string> | null> {
  dialog.querySelector('h2')!.textContent = summary;
  dialog.querySelector('.admin-warnings')!.replaceChildren(...warnings.map((warning) => element('li', warning)));
  dialog.querySelector('.admin-changes')!.replaceChildren(
    ...lines.map(({ label, before, after }) => {
      const line = element('li', label);
      if (before || after) {
        const detail = element('span', '', 'admin-detail');
        detail.append('From ', element('del', before), ' to ', element('ins', after));
        line.append(detail);
      }
      return line;
    })
  );
  dialog.querySelector('.admin-questions')!.replaceChildren(...(choices ? questionsFor(choices) : []));
  dialog.querySelector<HTMLButtonElement>('button[value="yes"]')!.textContent = goAhead;
  dialog.returnValue = 'no';
  return new Promise((resolve) => {
    const answers = () => Object.fromEntries([...new FormData(dialog.querySelector('form')!)].map(([name, value]) => [name, String(value)]));
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'yes' ? answers() : null), { once: true });
    dialog.showModal();
  });
}

/** One press at a time, with errors shown at the top. */
async function run(button: HTMLButtonElement | null, work: () => Promise<void>): Promise<void> {
  if (button?.disabled) return;
  if (button) button.disabled = true;
  errorBox.replaceChildren();
  try {
    await work();
  } catch (error) {
    showError(error);
  } finally {
    if (button) button.disabled = false;
  }
}

// ── The three kinds of change ───────────────────────────────────────────────

interface RecordChange {
  op: string;
  table: string;
  id?: string;
  updatedAt?: string;
  values?: Record<string, unknown>;
  /** For `update-each`. */
  rows?: unknown[];
}

/** Null when they chose not to. */
async function changeRecord(change: RecordChange, goAhead: string): Promise<Changed | null> {
  try {
    return await post<Changed>('/api/admin/records', change);
  } catch (error) {
    if (!(error instanceof RequestError) || error.code !== 'confirm') throw error;
    const question = error.body.question as Question;
    if (!(await ask(question, goAhead))) return null;
    return post<Changed>('/api/admin/records', { ...change, code: question.code });
  }
}

async function guestAction(input: GuestActionInput, goAhead: string, to?: string): Promise<void> {
  const { question } = await post<{ question: Question }>('/api/admin/guest-actions/preview', { input });
  const answers = await ask(question, goAhead);
  if (!answers) return;
  finish('Done.', await post<Changed>('/api/admin/guest-actions/apply', { input: { ...input, ...answers }, code: question.code }), to);
}

async function undoChange(batchId: string): Promise<void> {
  finish('Undone.', await post<Changed>('/api/admin/undo', { batchId }));
}

// ── Reading a form ──────────────────────────────────────────────────────────

const lines = (text: string): string[] => text.split('\n').map((line) => line.trim()).filter(Boolean);

/** What one input holds, and whether it was changed since the page loaded. */
function readField(field: HTMLElement): { value: unknown; changed: boolean } {
  const { kind } = field.dataset;
  if (kind === 'tags') {
    const boxes = [...field.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    const added = field.querySelector<HTMLInputElement>('input[type="text"]')?.value.trim();
    const value = boxes.filter((box) => box.checked).map((box) => box.value);
    return { value: added ? [...value, added] : value, changed: Boolean(added) || boxes.some((box) => box.checked !== box.defaultChecked) };
  }
  const input = field.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>('input, textarea, select')!;
  if (input instanceof HTMLSelectElement) {
    const initial = [...input.options].find((option) => option.defaultSelected) ?? input.options[0];
    return { value: input.value, changed: input.value !== initial?.value };
  }
  if (kind === 'bool') {
    const { checked, defaultChecked } = input as HTMLInputElement;
    return { value: checked, changed: checked !== defaultChecked };
  }
  const changed = input.value !== input.defaultValue;
  if (kind === 'number' || kind === 'money') return { value: input.value === '' ? null : Number(input.value), changed };
  return { value: kind === 'lines' ? lines(input.value) : input.value, changed };
}

/**
 * Only what was changed when editing, so an old value nobody touched can't block a save.
 * A `data-confirms` field goes along with any other change, as it says something about it.
 */
function readValues(form: HTMLFormElement, adding: boolean): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const field of form.querySelectorAll<HTMLElement>('[data-field]')) {
    const { value, changed } = readField(field);
    const empty = value === '' || value === null || value === false || (Array.isArray(value) && value.length === 0);
    if (adding ? empty : !changed && !('confirms' in field.dataset && isDirty(form))) continue;
    if (field.dataset.kind === 'flags') {
      for (const { value: column } of field.querySelector('select')!.options) if (column) values[column] = column === value;
    } else if (field.dataset.kind === 'owner') [values.ownerTable, values.ownerId] = String(value).split(':');
    else values[field.dataset.field!] = value;
  }
  return values;
}

const isDirty = (form: HTMLFormElement): boolean =>
  [...form.querySelectorAll<HTMLElement>('[data-field]')].some((field) => readField(field).changed);

const chosenGuests = (form: HTMLFormElement): string[] =>
  [...form.querySelectorAll<HTMLInputElement>('input[name="guest"]')].filter((input) => input.type === 'hidden' || input.checked).map((input) => input.value);

/** Everyone given an answer. People left on "Not covered" are not mentioned at all. */
function readAnswers(form: HTMLFormElement): RecordedAnswer[] {
  return [...form.querySelectorAll<HTMLElement>('[data-answer]')].flatMap((person): RecordedAnswer[] => {
    const coming = person.querySelector<HTMLInputElement>('input[type="radio"]:checked')?.value;
    if (!coming) return [];
    const guestId = person.dataset.answer!;
    if (coming === 'no') return [{ guestId, attending: false }];
    const night = (name: string): boolean | undefined => {
      const value = person.querySelector<HTMLSelectElement>(`select[data-night="${name}"]`)?.value;
      return value ? value === 'yes' : undefined;
    };
    return [
      {
        guestId,
        attending: true,
        eventIds: [...person.querySelectorAll<HTMLInputElement>('input[data-event]:checked')].map((box) => box.value),
        stayingFriday: night('friday'),
        stayingSaturday: night('saturday'),
      },
    ];
  });
}

// ── Wiring ──────────────────────────────────────────────────────────────────

for (const form of document.querySelectorAll<HTMLFormElement>('form[data-record]')) {
  const { record: table, id, updated, next } = form.dataset;
  const adding = !id;
  /** Pressing "Check address" checks it even if nothing was changed. */
  const save = (button: HTMLButtonElement, checkAnyway = false) =>
    run(button, async () => {
      const values = readValues(form, adding);
      let warning: string | undefined;
      if (table === 'households' && (checkAnyway || 'mailingAddress' in values || 'apartment' in values)) {
        const typed = (name: string) => String(readField(form.querySelector<HTMLElement>(`[data-field="${name}"]`)!).value).trim();
        const settled = await settleAddress({ address: typed('mailingAddress'), apartment: typed('apartment') });
        if (!settled) return form.querySelector<HTMLElement>('[data-field="mailingAddress"] textarea')!.focus();
        Object.assign(values, settled.values);
        ({ warning } = settled);
      }
      if (!adding && Object.keys(values).length === 0) {
        showFlash({ text: 'Nothing to save: no changes were made.', warnings: [] });
        return;
      }
      const done = await changeRecord({ op: adding ? 'create' : 'update', table: table!, id, updatedAt: updated, values }, 'Save');
      if (done) {
        const warnings = warning ? [...done.warnings, warning] : done.warnings;
        finish(adding ? 'Added.' : 'Saved.', { ...done, warnings }, next?.replace(/NEW$/, encodeURIComponent(done.id ?? '')));
      }
    });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void save(form.querySelector('button[type="submit"]')!);
  });
  const check = document.querySelector<HTMLButtonElement>('button[data-check-address]');
  if (table === 'households') check?.addEventListener('click', () => void save(check, true));
}

window.addEventListener('beforeunload', (event) => {
  if (!leaving && [...document.querySelectorAll<HTMLFormElement>('form[data-record]')].some(isDirty)) event.preventDefault();
});

for (const button of document.querySelectorAll<HTMLButtonElement>('button[data-record-op]')) {
  button.addEventListener('click', () =>
    run(button, async () => {
      const { recordOp: op, table, id, updated, next, values, rows } = button.dataset;
      const change = { op: op!, table: table!, id, updatedAt: updated, values: values ? JSON.parse(values) : undefined, rows: rows ? JSON.parse(rows) : undefined };
      const done = await changeRecord(change, op === 'remove' ? 'Remove' : 'Continue');
      if (done) finish(op === 'remove' ? 'Removed.' : op === 'restore' ? 'Brought back.' : 'Saved.', done, next);
    })
  );
}

for (const form of document.querySelectorAll<HTMLFormElement>('form[data-guest-actions]')) {
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const button = event.submitter as HTMLButtonElement | null;
    if (!button?.dataset.action) return;
    void run(button, async () => {
      const guestIds = chosenGuests(form);
      if (guestIds.length === 0) throw new Error('Choose at least one person first.');
      const action = button.dataset.action as GuestActionInput['action'];
      const wedding = button.dataset.wedding as Wedding;
      const label = button.textContent!.trim();
      if (action === 'rsvp.reset') await guestAction({ action, guestIds, wedding }, label);
      if (action === 'guest.enable' || action === 'guest.disable') await guestAction({ action, guestIds, weddings: [wedding] }, label);
      if (action === 'household.split') {
        const name = form.querySelector<HTMLInputElement>('input[name="label"]')?.value;
        await guestAction({ action, householdId: form.dataset.household!, guestIds, label: name }, 'Move them out');
      }
    });
  });
}

const merge = document.querySelector<HTMLFormElement>('form[data-merge]');
merge?.addEventListener('submit', (event) => {
  event.preventDefault();
  void run(merge.querySelector('button'), async () => {
    const other = merge.querySelector('select')!.value;
    await guestAction({ action: 'household.merge', intoHouseholdId: merge.dataset.merge!, householdIds: [other] }, 'Merge');
  });
});

const recording = document.querySelector<HTMLFormElement>('form[data-record-reply]');
if (recording) {
  // Events and nights only matter for someone who is coming.
  for (const person of recording.querySelectorAll<HTMLElement>('[data-answer]')) {
    const details = person.querySelector<HTMLElement>('[data-coming]')!;
    const update = () => {
      details.hidden = person.querySelector<HTMLInputElement>('input[type="radio"]:checked')?.value !== 'yes';
    };
    person.addEventListener('change', update);
    update();
  }
  recording.addEventListener('submit', (event) => {
    event.preventDefault();
    void run(recording.querySelector('button[type="submit"]'), async () => {
      const answers = readAnswers(recording);
      if (answers.length === 0) throw new Error('Choose “Coming” or “Not coming” for at least one person.');
      const fields = new FormData(recording);
      // Today means now. A bare date would count as earlier than a reply from this morning.
      const receivedOn = String(fields.get('receivedOn') ?? '');
      const { max } = recording.querySelector<HTMLInputElement>('input[name="receivedOn"]')!;
      await guestAction(
        {
          action: 'rsvp.record',
          wedding: recording.dataset.recordReply as Wedding,
          answers,
          receivedVia: fields.get('receivedVia') as Extract<GuestActionInput, { action: 'rsvp.record' }>['receivedVia'],
          receivedOn: receivedOn === max ? undefined : receivedOn || undefined,
          note: String(fields.get('note') ?? ''),
        },
        'Record',
        recording.dataset.next
      );
    });
  });
}

for (const form of document.querySelectorAll<HTMLFormElement>('form[data-nights]')) {
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void run(form.querySelector('button[type="submit"]'), async () => {
      const nights = [...form.querySelectorAll<HTMLElement>('[data-field]')].flatMap((field) => {
        const { value, changed } = readField(field);
        if (!changed) return [];
        const has = (night: string) => value === night || value === 'both';
        return [{ guestId: field.dataset.field!, stayingFriday: has('friday'), stayingSaturday: has('saturday') }];
      });
      if (nights.length === 0) throw new Error('Change the nights of at least one person first.');
      await guestAction({ action: 'rsvp.nights', nights }, 'Save');
    });
  });
}

const more = document.querySelector<HTMLDetailsElement>('.admin-more details');
if (more) {
  document.addEventListener('click', (event) => {
    if (!more.contains(event.target as Node)) more.open = false;
  });
  more.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !more.open) return;
    // On a phone the menu around it would close too.
    event.preventDefault();
    more.open = false;
    more.querySelector('summary')!.focus();
  });
}

for (const button of document.querySelectorAll<HTMLButtonElement>('button[data-undo]')) {
  button.addEventListener('click', () =>
    run(button, async () => {
      if (await ask({ summary: button.dataset.question!, warnings: [], lines: [] }, 'Undo')) await undoChange(button.dataset.undo!);
    })
  );
}

for (const button of document.querySelectorAll<HTMLButtonElement>('button[data-copy]')) {
  button.addEventListener('click', () =>
    run(button, async () => {
      await navigator.clipboard.writeText(button.dataset.copy!);
      showFlash({ text: 'Path copied.', warnings: [] });
    })
  );
}

/** Searches the list on the page. Done here so names never end up in an address or a log. Names match as they do at login. */
for (const input of document.querySelectorAll<HTMLInputElement>('input[data-search]')) {
  const items = [...document.querySelectorAll<HTMLElement>(`#${input.dataset.search} > [data-text]`)];
  const texts = items.map((item) => normalize(item.dataset.text!));
  const count = document.querySelector<HTMLElement>(`#${input.dataset.search}-count`);
  // These rows are suggestions, so one letter is too little to go on.
  const searchFirst = 'searchFirst' in input.dataset;
  const update = () => {
    const terms = normalize(input.value).split(/\s+/).filter(Boolean);
    const waiting = searchFirst && terms.join('').length < 2;
    let shown = 0;
    items.forEach((item, i) => {
      item.hidden = waiting || !terms.every((term) => texts[i].includes(term));
      if (!item.hidden) shown += 1;
    });
    if (count) count.textContent = waiting ? '' : `${shown} shown`;
  };
  input.addEventListener('input', update);
  // The browser may have kept what was typed before a reload.
  if (input.value) update();
}
