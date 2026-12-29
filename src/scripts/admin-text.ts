/** The Site text edit page: the preview, the placeholders and the question about the French. Saving is in admin-screens.ts. */
import { previewHtml } from '../lib/admin/text-preview';

const form = document.querySelector<HTMLFormElement>('form[data-record="siteText"]');
if (form) {
  const rich = form.dataset.rich === 'true';
  const box = (lang: string) => form.querySelector<HTMLTextAreaElement>(`#field-${lang}`);
  const english = box('en')!;
  const french = box('fr');
  const status = form.querySelector<HTMLSelectElement>('#field-frenchStatus');
  const question = form.querySelector<HTMLElement>('#french-question');

  const preview = () => {
    for (const input of [english, french]) {
      const field = input?.closest<HTMLElement>('[data-field]');
      if (!input || !field) continue;
      // Without French, guests see the English.
      const shown = input === french && (!input.value.trim() || status!.value === 'needed') ? english.value : input.value;
      field.querySelector('.admin-preview')!.innerHTML = previewHtml(shown, rich, JSON.parse(field.dataset.values!));
    }
  };

  // Once someone picks an answer, it stays.
  let chosen = false;
  const started = status?.value;
  const suggest = () => {
    if (!french || !status || !question || chosen) return;
    const frenchChanged = french.value !== french.defaultValue;
    const englishChanged = english.value !== english.defaultValue;
    if (frenchChanged) status.value = french.value.trim() ? 'ready' : 'needed';
    else status.value = englishChanged && started === 'ready' ? 'check' : started!;
    question.textContent =
      !frenchChanged && englishChanged && started === 'ready' ? 'You changed the English. If the French still says the same, choose “Ready”.' : '';
  };
  status?.addEventListener('change', () => {
    chosen = true;
    question!.textContent = '';
    preview();
  });

  let last: HTMLTextAreaElement = english;
  for (const input of [english, french]) {
    input?.addEventListener('focus', () => (last = input));
    input?.addEventListener('input', () => {
      suggest();
      preview();
    });
  }

  for (const button of form.querySelectorAll<HTMLButtonElement>('button[data-insert]')) {
    button.addEventListener('click', () => {
      last.focus();
      last.setRangeText(button.dataset.insert!, last.selectionStart, last.selectionEnd, 'end');
      last.dispatchEvent(new Event('input'));
    });
  }

  // Links in the preview are to look at. Following one would lose what was typed.
  form.addEventListener('click', (event) => {
    if ((event.target as Element).closest('.admin-preview a')) event.preventDefault();
  });
  // The browser may have kept what was typed before a reload.
  suggest();
  preview();
}
