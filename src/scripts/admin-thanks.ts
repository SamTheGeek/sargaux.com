/**
 * Writing thank-yous one after another. The window holds every card; this shows one,
 * marks it sent and moves on without reloading. Closing reloads if anything was sent,
 * so the lists and counts come from the server.
 */
import type { Changed } from '../lib/admin/changes';
import { post } from './admin-access';
import { element, finish, showError } from './admin-screens';

/** Which card to open again after a reload, as `wedding:household`. */
const REOPEN_KEY = 'admin-thanks-open';
const wide = matchMedia('(min-width: 900px)');

class Writer {
  readonly wedding: string;
  private readonly cards: HTMLElement[];
  private readonly sent = new Set<HTMLElement>();
  private skipped: HTMLElement[] = [];
  /** Not shown yet this time round. */
  private queue: HTMLElement[] = [];
  /** Shown so far, for Previous. */
  private trail: HTMLElement[] = [];
  private at = -1;
  /** Marked sent or undone, so the page behind is out of date. */
  private saved = 0;
  private busy: Promise<void> | null = null;
  private reloading = false;

  constructor(private readonly dialog: HTMLDialogElement) {
    this.wedding = dialog.dataset.writer!;
    this.cards = [...dialog.querySelectorAll<HTMLElement>('[data-card]')];
    this.on('[data-writer-close]', () => dialog.close());
    this.on('[data-writer-previous]', () => this.show(this.at - 1));
    this.on('[data-writer-skip]', () => this.skip());
    this.on('[data-writer-send]', () => this.send());
    this.on('[data-writer-again]', () => this.start(this.skipped));
    for (const button of dialog.querySelectorAll('[data-copy-envelope]')) button.addEventListener('click', () => void this.copy());
    dialog.addEventListener('close', () => void this.closed());
    wide.addEventListener('change', () => this.fitIdeas());
  }

  open(household?: string): void {
    const from = Math.max(0, this.cards.findIndex((card) => card.dataset.card === household));
    this.skipped = [];
    // Starting further down still comes round to the ones above.
    this.start([...this.cards.slice(from), ...this.cards.slice(0, from)]);
    this.dialog.showModal();
    this.focus();
  }

  private find = <T extends HTMLElement>(selector: string) => this.dialog.querySelector<T>(selector)!;
  private on(selector: string, action: () => void): void {
    this.find(selector).addEventListener('click', () => {
      if (!this.busy) action();
    });
  }
  private get current(): HTMLElement | undefined {
    return this.trail[this.at];
  }

  private start(cards: HTMLElement[]): void {
    this.queue = cards.filter((card) => !this.sent.has(card));
    this.skipped = [];
    this.trail = [];
    this.at = -1;
    this.say('');
    this.forward();
  }

  private forward(): void {
    if (this.at === this.trail.length - 1) {
      const next = this.queue.shift();
      if (!next) return this.end();
      this.trail.push(next);
    }
    this.show(this.at + 1);
  }

  private show(at: number): void {
    this.at = at;
    const card = this.current!;
    for (const one of this.cards) one.hidden = one !== card;
    this.find('[data-writer-end]').hidden = true;
    this.find('[data-writer-actions]').hidden = false;
    this.find<HTMLButtonElement>('[data-writer-previous]').disabled = at === 0;
    const done = this.sent.has(card);
    this.find('[data-writer-skip]').hidden = done;
    const send = this.find('[data-writer-send]');
    // On a narrow phone only "sent" shows. A screen reader still says all of it.
    send.replaceChildren(...(done ? ['Next'] : [element('span', 'Mark ', 'admin-writer-roomy'), 'sent']));
    send.ariaLabel = done ? null : 'Mark sent';
    this.find('[data-position]').textContent = `${this.cards.indexOf(card) + 1} of ${this.cards.length}${done ? ', sent' : ''}`;
    this.find('[data-writer-error]').replaceChildren();
    this.fitIdeas();
    this.focus();
  }

  private end(): void {
    for (const card of this.cards) card.hidden = true;
    const waiting = this.skipped.length;
    this.find('[data-position]').textContent = `${this.sent.size} of ${this.cards.length} sent`;
    this.find('[data-end-title]').textContent = waiting ? 'That’s the end of the list' : 'All written';
    this.find('[data-end-text]').textContent = waiting ? `You skipped ${waiting}.` : 'Every thank-you on this list is marked sent.';
    this.find('[data-writer-again]').hidden = waiting === 0;
    this.find('[data-writer-end]').hidden = false;
    this.find('[data-writer-actions]').hidden = true;
    this.focus();
  }

  /** The heading, so a screen reader says whose card this is and the window starts at the top. */
  private focus(): void {
    const heading = [...this.dialog.querySelectorAll<HTMLElement>('h2')].find((one) => !one.closest('[hidden]'));
    heading?.focus({ preventScroll: true });
    this.dialog.scrollTo(0, 0);
  }

  /** Beside the card there is room for them. Under it they start closed. */
  private fitIdeas(): void {
    const ideas = this.current?.querySelector('details');
    if (ideas) ideas.open = wide.matches;
  }

  private say(text: string, undo?: string): void {
    const box = this.find('[data-writer-status]');
    box.replaceChildren(...(text ? [element('span', text)] : []));
    if (!undo) return;
    const button = element('button', 'Undo', 'btn btn-outline admin-small') as HTMLButtonElement;
    button.type = 'button';
    const card = this.current!.dataset.card!;
    button.addEventListener('click', () => {
      if (this.busy) return;
      this.work(async () => {
        await post('/api/admin/undo', { batchId: undo });
        this.reload(card);
      });
    });
    box.append(button);
  }

  private skip(): void {
    const card = this.current!;
    if (!this.skipped.includes(card)) this.skipped.push(card);
    this.say('');
    this.forward();
  }

  private send(): void {
    const card = this.current!;
    if (this.sent.has(card)) return this.forward();
    this.work(async () => {
      const { batchId } = await post<Changed>('/api/admin/records', { op: 'update-each', table: 'guests', rows: JSON.parse(card.dataset.rows!) });
      this.saved += 1;
      this.sent.add(card);
      this.skipped = this.skipped.filter((one) => one !== card);
      this.say(`Marked sent: ${card.dataset.names}.`, batchId);
      if (this.dialog.open) this.forward();
    });
  }

  /** One thing at a time, with what went wrong shown in the window. */
  private work(action: () => Promise<void>): void {
    this.find('[data-writer-error]').replaceChildren();
    this.dialog.setAttribute('aria-busy', 'true');
    this.busy = action()
      .catch((error: unknown) => showError(error, this.find('[data-writer-error]'), () => this.reload(this.current?.dataset.card)))
      .finally(() => {
        this.busy = null;
        this.dialog.removeAttribute('aria-busy');
      });
  }

  private async copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(this.current!.querySelector<HTMLElement>('[data-envelope]')!.textContent!);
      this.say('Copied.');
    } catch {
      showError(new Error('The browser didn’t allow copying. Select the text instead.'), this.find('[data-writer-error]'));
    }
  }

  private reload(card?: string): void {
    this.reloading = true;
    if (card) sessionStorage.setItem(REOPEN_KEY, `${this.wedding}:${card}`);
    location.reload();
  }

  private async closed(): Promise<void> {
    // Escape can close it while a card is still being saved.
    await this.busy;
    if (this.saved === 0 || this.reloading) return;
    finish(this.saved === 1 ? '1 thank-you marked sent.' : `${this.saved} thank-yous marked sent.`, { warnings: [] });
  }
}

const writers = new Map([...document.querySelectorAll<HTMLDialogElement>('dialog[data-writer]')].map((dialog) => [dialog.dataset.writer!, new Writer(dialog)]));
for (const button of document.querySelectorAll<HTMLButtonElement>('button[data-write]')) {
  button.addEventListener('click', () => writers.get(button.dataset.write!)?.open(button.dataset.household));
}

const reopen = sessionStorage.getItem(REOPEN_KEY)?.split(':');
if (reopen) {
  sessionStorage.removeItem(REOPEN_KEY);
  writers.get(reopen[0])?.open(reopen[1]);
}
