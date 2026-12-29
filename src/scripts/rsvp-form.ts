/**
 * Shared client script for the NYC and France RSVP forms.
 *
 * The two pages ran byte-identical copies of this logic apart from the event
 * name, the confirmation redirect, and the France-only accommodation select
 * and allergens textarea. Those are now read from the DOM: the France-only
 * controls are absent on the NYC page, so their handlers no-op there.
 *
 * This is a bundled module, not `is:inline` — TypeScript syntax is stripped at
 * build time, and the `export` keeps it a module rather than a global script.
 */

import { formatEuros, roomCost } from '../lib/room-cost';
import { RSVP_MAINTENANCE_CODE } from '../lib/rsvp-maintenance';

export function initRsvpForm(): void {
  const form = document.getElementById('rsvp-form');
  if (!form || form.dataset.rsvpInitialized) return;
  // Named `weddingEvent`, not `event`: the submit handler below takes an
  // `event` parameter, and the shadowing silently produced a redirect to
  // `/[object SubmitEvent]/rsvp/confirmed`.
  const weddingEvent = form.dataset.event;
  if (weddingEvent !== 'nyc' && weddingEvent !== 'france') return;
  form.dataset.rsvpInitialized = 'true';

  const confirmationEmailRequired = form.dataset.confirmEmailRequired ?? '';
  const confirmationEmailAllRequired = form.dataset.confirmEmailAllRequired ?? '';
  const requireAllEmails = form.dataset.requireAllEmails === 'true';
  const attendingLabel = form.dataset.attendingLabel ?? 'Attending';
  const notAttendingLabel = form.dataset.notAttendingLabel ?? 'Not attending';
  const emailRequiredShort = form.dataset.emailRequiredShort ?? 'Required';
  const emailInvalid = form.dataset.emailInvalid ?? 'Invalid email';
  const sessionExpired = form.dataset.sessionExpired ?? 'Your session has expired — please log in again.';
  const householdChanged = form.dataset.householdChanged;
  const noAnswerLabel = form.dataset.noAnswerLabel ?? 'No answer yet';
  const answerForEveryone = form.dataset.answerForEveryone ?? 'Please choose an answer for each person.';
  const maintenanceMessage = form.dataset.maintenance;
  const isLocalDev = form.dataset.isLocalDev === 'true';

  const submitButton = form.querySelector<HTMLButtonElement>('button[type="submit"]');
  const successMessage = document.getElementById('form-success');
  const errorMessage = document.getElementById('form-error');
  const defaultErrorMessage = errorMessage?.textContent || 'We could not submit your RSVP. Please try again.';

  const showError = (message: string) => {
    if (!errorMessage) return;
    errorMessage.textContent = message;
    errorMessage.hidden = false;
  };

  const updateGuestStatus = (row: Element) => {
    const checkbox = row.querySelector<HTMLInputElement>('.guest-attending');
    const status = row.querySelector('.guest-status');
    if (status && checkbox) {
      status.textContent = checkbox.indeterminate
        ? noAnswerLabel
        : checkbox.checked ? attendingLabel : notAttendingLabel;
    }
  };

  // Toggle states remembered while every event is declined, so restoring is
  // possible when an event flips back to "Attending". Null outside that state.
  let preDeclineToggles: Map<HTMLInputElement, boolean> | null = null;

  const guestRows = form.querySelectorAll<HTMLElement>('[data-guest-row]');
  guestRows.forEach((row) => {
    const checkbox = row.querySelector<HTMLInputElement>('.guest-attending');
    // Others here have replied, this person hasn't: neither on nor off until
    // someone chooses. The browser clears `indeterminate` on the first click.
    if (checkbox?.dataset.unanswered !== undefined) checkbox.indeterminate = true;
    updateGuestStatus(row);
    checkbox?.addEventListener('change', () => {
      // A toggle the guest sets by hand wins over the automatic restore.
      preDeclineToggles?.delete(checkbox);
      updateGuestStatus(row);
    });
  });

  // Submit button reads "Regretfully Decline" when every event is declined.
  const declineLabel = form.dataset.declineLabel ?? 'Regretfully Decline';
  const eventSelects = Array.from(form.querySelectorAll<HTMLSelectElement>('select.event-attending'));
  const submitLabel = submitButton?.querySelector('.btn-label');
  const defaultSubmitLabel = submitLabel?.textContent ?? '';

  const allEventsDeclined = () =>
    eventSelects.length > 0 && eventSelects.every((select) => select.value === 'no');

  const updateSubmitLabel = () => {
    if (!submitLabel) return;
    submitLabel.textContent = allEventsDeclined() ? declineLabel : defaultSubmitLabel;
  };

  // Declining every event flips the guest toggles off so the form shows the
  // decline it will submit. Choosing "Attending" for an event again restores
  // the toggles as they were before the decline.
  const syncTogglesToDecline = () => {
    if (allEventsDeclined()) {
      if (preDeclineToggles) return;
      // Held in a local so the non-null narrowing survives into the callback.
      const toggles = new Map<HTMLInputElement, boolean>();
      preDeclineToggles = toggles;
      guestRows.forEach((row) => {
        const checkbox = row.querySelector<HTMLInputElement>('.guest-attending');
        if (!checkbox) return;
        toggles.set(checkbox, checkbox.checked);
        // Declining every event answers for everyone on the form.
        checkbox.indeterminate = false;
        checkbox.checked = false;
        updateGuestStatus(row);
      });
    } else if (preDeclineToggles) {
      const toggles = preDeclineToggles;
      guestRows.forEach((row) => {
        const checkbox = row.querySelector<HTMLInputElement>('.guest-attending');
        if (!checkbox) return;
        // One lookup instead of has() + get(); absent means the guest was
        // added or re-toggled since the decline, so leave them alone.
        const wasChecked = toggles.get(checkbox);
        if (wasChecked === undefined) return;
        checkbox.checked = wasChecked;
        updateGuestStatus(row);
      });
      preDeclineToggles = null;
    }
  };

  const setEventError = (select: HTMLSelectElement, hasError: boolean) => {
    select.classList.toggle('has-error', hasError);
    if (hasError) {
      select.setAttribute('aria-invalid', 'true');
    } else {
      select.removeAttribute('aria-invalid');
    }
    const errorEl = select.closest('.event-row')?.querySelector<HTMLElement>('.event-row-error');
    if (errorEl) errorEl.hidden = !hasError;
  };

  // querySelector returns the first match in document order, so the scroll
  // always lands on the highest error on the page.
  const scrollToFirstError = () => {
    form
      .querySelector('.event-select.has-error, select[name="accommodation"].has-error, .nights-fieldset[aria-invalid="true"], .group-email-input.has-error')
      ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  const accommodationSelect = form.querySelector<HTMLSelectElement>('select[name="accommodation"]');
  const setAccommodationError = (hasError: boolean) => {
    if (!accommodationSelect) return;
    accommodationSelect.classList.toggle('has-error', hasError);
    if (hasError) {
      accommodationSelect.setAttribute('aria-invalid', 'true');
    } else {
      accommodationSelect.removeAttribute('aria-invalid');
    }
    const errorEl = form.querySelector<HTMLElement>('.accommodation-error');
    if (errorEl) errorEl.hidden = !hasError;
  };

  // France-only nights picker, revealed when the guest wants a room. Absent on
  // the NYC page, so every use below no-ops there.
  const nightsPanel = form.querySelector<HTMLElement>('.accommodation-nights');
  const fridayCheckbox = form.querySelector<HTMLInputElement>('input[name="stayingFriday"]');
  const saturdayCheckbox = form.querySelector<HTMLInputElement>('input[name="stayingSaturday"]');
  const wantsRoom = () => accommodationSelect?.value === 'yes';

  const setNightsError = (hasError: boolean) => {
    const errorEl = nightsPanel?.querySelector<HTMLElement>('.nights-error');
    if (errorEl) errorEl.hidden = !hasError;
    const fieldset = nightsPanel?.querySelector('fieldset');
    if (hasError) {
      fieldset?.setAttribute('aria-invalid', 'true');
    } else {
      fieldset?.removeAttribute('aria-invalid');
    }
  };

  const syncNightsPanel = () => {
    if (!nightsPanel) return;
    const open = wantsRoom();
    nightsPanel.dataset.open = open ? 'true' : 'false';
    nightsPanel.inert = !open;
    if (!open) setNightsError(false);
  };

  accommodationSelect?.addEventListener('change', () => {
    setAccommodationError(false);
    syncNightsPanel();
  });
  [fridayCheckbox, saturdayCheckbox].forEach((checkbox) =>
    checkbox?.addEventListener('change', () => setNightsError(false))
  );
  syncNightsPanel();

  eventSelects.forEach((select) =>
    select.addEventListener('change', () => {
      setEventError(select, false);
      updateSubmitLabel();
      syncTogglesToDecline();
    })
  );
  updateSubmitLabel();
  syncTogglesToDecline();

  // What each person coming would pay for their nights. Absent when the feature is off.
  const costBox = form.querySelector<HTMLElement>('.room-cost');
  const updateRoomCost = () => {
    const list = costBox?.querySelector('ul');
    const totalEl = costBox?.querySelector('.room-cost-total strong');
    if (!costBox || !list || !totalEl) return;
    const nights = [fridayCheckbox, saturdayCheckbox].filter((checkbox) => checkbox?.checked).length;
    const price = Number(costBox.dataset.nightlyPrice);
    const lang = document.documentElement.lang || 'en';
    const lines = Array.from(guestRows)
      .filter((row) => row.querySelector<HTMLInputElement>('.guest-attending')?.checked)
      .map((row) => {
        const input = row.querySelector<HTMLInputElement>('.guest-name');
        return { name: input?.value.trim() || input?.defaultValue || '', cost: roomCost(nights, price, row.dataset.roomFree !== undefined) };
      });
    list.replaceChildren(
      ...lines.map(({ name, cost }) => {
        const item = document.createElement('li');
        item.className = 'room-cost-line';
        item.append(...[name, formatEuros(cost, lang)].map((text) => Object.assign(document.createElement('span'), { textContent: text })));
        return item;
      })
    );
    const total = formatEuros(lines.reduce((sum, { cost }) => sum + cost, 0), lang);
    // Only on a change, so screen readers don't repeat it on every keystroke.
    if (totalEl.textContent !== total) totalEl.textContent = total;
    costBox.hidden = !wantsRoom() || nights === 0 || lines.length === 0;
  };
  // On the form, so it runs after the handlers above have settled the toggles.
  form.addEventListener('change', updateRoomCost);
  form.addEventListener('input', updateRoomCost);
  updateRoomCost();

  const restoreSubmitButton = () => {
    if (!submitButton) return;
    submitButton.disabled = false;
    submitButton.classList.remove('is-loading');
    submitButton.removeAttribute('aria-busy');
  };

  form.addEventListener('submit', async (event) => {
    event.preventDefault();

    if (submitButton) {
      submitButton.disabled = true;
      submitButton.classList.add('is-loading');
      submitButton.setAttribute('aria-busy', 'true');
    }
    if (successMessage) successMessage.hidden = true;
    if (errorMessage) {
      errorMessage.hidden = true;
      errorMessage.textContent = defaultErrorMessage;
    }
    form.querySelectorAll('.group-email-input').forEach((el) => el.classList.remove('has-error'));
    form.querySelectorAll<HTMLElement>('.group-email-error').forEach((el) => { el.hidden = true; });
    eventSelects.forEach((select) => setEventError(select, false));
    setAccommodationError(false);
    setNightsError(false);

    // Every event needs an explicit Attending / Not attending choice, the
    // accommodation question needs an active answer, and asking for a room
    // means staying at least one night.
    const missingSelections = eventSelects.filter((select) => !select.value);
    const accommodationMissing = accommodationSelect && !accommodationSelect.value;
    const nightsMissing =
      !!nightsPanel && wantsRoom() && !fridayCheckbox?.checked && !saturdayCheckbox?.checked;
    if (missingSelections.length > 0 || accommodationMissing || nightsMissing) {
      missingSelections.forEach((select) => setEventError(select, true));
      if (accommodationMissing) setAccommodationError(true);
      if (nightsMissing) setNightsError(true);
      scrollToFirstError();
      restoreSubmitButton();
      return;
    }

    const unanswered = form.querySelector<HTMLInputElement>('.guest-attending:indeterminate');
    if (unanswered) {
      showError(answerForEveryone);
      unanswered.closest('[data-guest-row]')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      unanswered.focus({ preventScroll: true });
      restoreSubmitButton();
      return;
    }

    const anyAttending = Array.from(form.querySelectorAll<HTMLInputElement>('.guest-attending')).some((checkbox) => checkbox.checked);

    const guestsAttending = Array.from(form.querySelectorAll<HTMLElement>('[data-guest-row]')).map((row) => {
      const nameInput = row.querySelector<HTMLInputElement>('.guest-name');
      const checkbox = row.querySelector<HTMLInputElement>('.guest-attending');
      // An emptied name field falls back to the server-rendered value
      // (`defaultValue`), not a placeholder: the API requires a non-empty name,
      // and sending one would persist as a real rename — clearing the box would
      // silently overwrite that guest's Guest List row with "Guest".
      const typedName = nameInput?.value?.trim();
      return {
        guestId: row.dataset.guestId || undefined,
        name: typedName || nameInput?.defaultValue?.trim() || 'Guest',
        attending: checkbox?.checked === true,
      };
    });

    const attendingEventIds = eventSelects
      .filter((select) => select.value === 'yes')
      .map((select) => select.dataset.eventId)
      .filter(Boolean);

    // France collects this as `allergens` (EU labelling), NYC as `dietary`.
    // Only one exists per page; both map to the same Notion field.
    const allergensField = form.querySelector<HTMLTextAreaElement>('textarea[name="allergens"]');
    const dietaryField = form.querySelector<HTMLTextAreaElement>('textarea[name="dietary"]');
    const dietaryText = (allergensField ?? dietaryField)?.value?.trim();

    const sendConfirmationCheckbox = form.querySelector<HTMLInputElement>('input[name="sendConfirmation"]');
    const guestEmails = Array.from(form.querySelectorAll<HTMLInputElement>('[data-guest-email-id]')).map((input) => ({
      guestId: input.dataset.guestEmailId,
      name: input.dataset.guestEmailName || 'Guest',
      email: input.value?.trim() || undefined,
    }));

    const markEmailError = (guestId: string | undefined, message = emailRequiredShort) => {
      const input = form.querySelector(`[data-guest-email-id="${guestId}"]`);
      if (!input) return;
      input.classList.add('has-error');
      const errorEl = input.parentElement?.querySelector<HTMLElement>('.group-email-error');
      if (errorEl) {
        errorEl.textContent = message;
        errorEl.hidden = false;
      }
    };

    if (guestEmails.every((guest) => !guest.email)) {
      guestEmails.forEach((guest) => markEmailError(guest.guestId));
      showError(confirmationEmailRequired);
      scrollToFirstError();
      restoreSubmitButton();
      return;
    }

    if (requireAllEmails) {
      const missing = guestEmails.find((guest) => !guest.email);
      if (missing) {
        markEmailError(missing.guestId);
        showError(confirmationEmailAllRequired);
        scrollToFirstError();
        restoreSubmitButton();
        return;
      }
    }

    const payload = {
      event: form.dataset.event,
      guestsAttending,
      guestEmails,
      eventsAttending: anyAttending ? attendingEventIds : [],
      dietary: dietaryText || undefined,
      message: form.querySelector<HTMLTextAreaElement>('textarea[name="message"]')?.value?.trim() || undefined,
      details: {
        ...(accommodationSelect ? { accommodation: accommodationSelect.value || undefined } : {}),
        // Nights are only sent alongside a room request; any other answer
        // leaves them out, and the server clears both Guest List checkboxes.
        ...(nightsPanel && wantsRoom()
          ? {
              stayingFriday: fridayCheckbox?.checked === true,
              stayingSaturday: saturdayCheckbox?.checked === true,
            }
          : {}),
        ...(allergensField ? { allergens: dietaryText || undefined } : {}),
      },
      sendConfirmation: sendConfirmationCheckbox?.checked === true,
    };

    try {
      const response = await fetch('/api/rsvp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        const data = await response.json().catch(() => null);
        if (data?.fieldGuestId) {
          markEmailError(data.fieldGuestId, emailInvalid);
          scrollToFirstError();
        }
        // RSVPs were paused after this page was opened.
        if (data?.code === RSVP_MAINTENANCE_CODE && maintenanceMessage) throw new Error(maintenanceMessage);
        // The API's error strings are English-only, so surface a translated
        // message instead: the one server rejection a guest can plausibly hit
        // is an expired session (401); everything else the form pre-validates.
        // 409: the household was split or merged while this page was open.
        if (response.status === 409 && householdChanged) throw new Error(householdChanged);
        throw new Error(response.status === 401 ? sessionExpired : defaultErrorMessage);
      }

      window.location.href = `/${weddingEvent}/rsvp/confirmed`;
    } catch (error) {
      showError(error instanceof Error ? error.message : defaultErrorMessage);

      if (isLocalDev) {
        window.setTimeout(() => {
          window.location.href = `/${weddingEvent}/rsvp/confirmed?mock=dev`;
        }, 1600);
        return;
      }

      restoreSubmitButton();
    }
  });
}

/** Render `<time data-local-timestamp>` values in the visitor's locale. */
export function initTimestamps(): void {
  document.querySelectorAll('time[data-local-timestamp]').forEach((timeEl) => {
    const isoStr = timeEl.getAttribute('datetime');
    if (isoStr) {
      const date = new Date(isoStr);
      const lang = document.documentElement.lang || 'en';
      const formatted = new Intl.DateTimeFormat(lang === 'fr' ? 'fr-FR' : 'en-US', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      }).format(date);
      timeEl.textContent = formatted;
    }
  });
}
