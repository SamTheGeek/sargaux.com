/**
 * Asks about an address before a household is saved. Google's answer comes through our
 * server, and whatever it says, the address can always be saved as typed.
 */
import type { AddressCheck, TypedAddress } from '../lib/admin/address-check';
import { post } from './admin-access';

const dialog = document.querySelector<HTMLDialogElement>('[data-address-dialog]');
const part = (name: string) => dialog!.querySelector<HTMLElement>(`[data-address-${name}]`)!;
dialog?.querySelector('[data-address-edit]')!.addEventListener('click', () => dialog.close(''));
// Enter would press the first button in the form, which is a hidden one.
dialog?.querySelector('input')!.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  dialog.close('add');
});

const full = ({ address, apartment }: TypedAddress) => [address, apartment].filter(Boolean).join(', ');

/** The address as text, with the words the other one doesn't have marked. */
function marked(own: string, other: string, tag: 'del' | 'ins'): (string | HTMLElement)[] {
  const bare = (word: string) => word.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  const known = new Set(other.split(/\s+/).map(bare));
  return own.split(/(\s+)/).map((word) => {
    if (!bare(word) || known.has(bare(word))) return word;
    const mark = document.createElement(tag);
    mark.textContent = word;
    return mark;
  });
}

type Step = 'suggestion' | 'apartment' | 'not-found';

/** The button pressed, or empty for Edit and Escape. */
function ask(step: Step, title: string): Promise<string> {
  dialog!.querySelector('h2')!.textContent = title;
  for (const node of dialog!.querySelectorAll<HTMLElement>('[data-address-step]')) node.hidden = !node.dataset.addressStep!.split(' ').includes(step);
  dialog!.returnValue = '';
  return new Promise((resolve) => {
    dialog!.addEventListener('close', () => resolve(dialog!.returnValue), { once: true });
    dialog!.showModal();
  });
}

export interface SettledAddress {
  values: { mailingAddress: string; apartment: string; addressChecked: 'confirmed' | 'kept as typed' | null };
  /** Why it wasn't checked. */
  warning?: string;
}

/** Null when they want to go back and edit it. */
export async function settleAddress(typed: TypedAddress): Promise<SettledAddress | null> {
  const settled = ({ address, apartment }: TypedAddress, addressChecked: SettledAddress['values']['addressChecked'], warning?: string): SettledAddress => ({
    values: { mailingAddress: address, apartment, addressChecked },
    warning,
  });
  // Turned off, or the address was cleared.
  if (!dialog || !typed.address.trim()) return settled(typed, null);
  let now = typed;
  for (;;) {
    const check = await post<AddressCheck>('/api/admin/address-check', now);
    if (check.result === 'unchecked') return settled(now, null, check.message);
    if (check.result === 'fine') return settled(now, 'confirmed');
    if (check.result === 'not-found') {
      dialog.querySelector('ul[data-address-step]')!.replaceChildren(
        ...check.problems.map((problem) => {
          const item = document.createElement('li');
          item.textContent = problem;
          return item;
        })
      );
      return (await ask('not-found', 'Google couldn’t find this exact address.')) === 'keep' ? settled(now, 'kept as typed') : null;
    }
    let kept = false;
    if (check.suggestion) {
      part('typed').replaceChildren(...marked(full(now), full(check.suggestion), 'del'));
      part('suggested').replaceChildren(...marked(full(check.suggestion), full(now), 'ins'));
      const answer = await ask('suggestion', 'Is this the right address?');
      if (!answer) return null;
      kept = answer === 'keep';
      if (!kept) now = check.suggestion;
    }
    if (!check.apartment) return settled(now, kept ? 'kept as typed' : 'confirmed');
    const input = dialog.querySelector('input')!;
    input.value = now.apartment;
    const answer = await ask(
      'apartment',
      check.apartment === 'missing' ? 'This building has apartments. Is one missing?' : 'This building has apartments, but Google doesn’t know this one. Is it right?'
    );
    if (!answer) return null;
    const apartment = input.value.trim();
    // Nothing new to look up. A new one is checked again, and can still be saved anyway.
    if (answer === 'keep' || apartment === now.apartment) return settled(now, 'kept as typed');
    now = { ...now, apartment };
    if (kept) return settled(now, 'kept as typed');
  }
}
