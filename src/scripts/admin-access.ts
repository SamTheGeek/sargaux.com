/**
 * The browser half of admin access: passkey prompts and the calls around them.
 * Runs only on `/admin` and `/oauth` pages.
 */
import { startAuthentication, startRegistration } from '@simplewebauthn/browser';

export class RequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
    /** The whole answer, for errors that carry more than a message. */
    readonly body: Record<string, unknown> = {}
  ) {
    super(message);
  }
}

export async function post<T = unknown>(path: string, body: unknown = {}): Promise<T> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new RequestError(result.error ?? 'failed', result.message ?? 'Something went wrong. Please try again.', result);
  }
  return result as T;
}

type AuthOptions = Parameters<typeof startAuthentication>[0]['optionsJSON'];
type AddOptions = Parameters<typeof startRegistration>[0]['optionsJSON'];

export async function signIn(): Promise<void> {
  const optionsJSON = await post<AuthOptions>('/api/admin/auth/options', { purpose: 'sign-in' });
  await post('/api/admin/auth/sign-in', { response: await startAuthentication({ optionsJSON }) });
}

export async function addPasskey(token: string, label: string): Promise<void> {
  const optionsJSON = await post<AddOptions>('/api/admin/auth/options', { purpose: 'enroll', token });
  await post('/api/admin/auth/enroll', { token, label, response: await startRegistration({ optionsJSON }) });
}

/**
 * The passkey answer approving one exact thing. Send it to the endpoint that
 * does the thing, which works out the same `subject` for itself.
 */
export async function confirmWithPasskey(subject?: string) {
  const optionsJSON = await post<AuthOptions>('/api/admin/auth/options', { purpose: 'confirm', subject });
  return startAuthentication({ optionsJSON });
}

/** `post`, asking for the passkey and trying once more if the server wants a recent one. */
export async function postWithPasskey<T = unknown>(path: string, body?: unknown): Promise<T> {
  try {
    return await post<T>(path, body);
  } catch (error) {
    if (!(error instanceof RequestError) || error.code !== 'passkey_required') throw error;
    await post('/api/admin/auth/verify', { response: await confirmWithPasskey() });
    return post<T>(path, body);
  }
}

export interface OneTimeLink {
  link: string;
  minutes: number;
}

/**
 * Copies text that is still on its way. Safari only allows copying during the press
 * itself, so the clipboard is handed a promise at once instead of the text later.
 * False if the browser refused; throws only if the text never came.
 */
export async function copyWhenReady(text: Promise<string>): Promise<boolean> {
  const copy = async () => {
    const blob = text.then((value) => new Blob([value], { type: 'text/plain' }));
    await navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })]);
    return true;
  };
  const copied = copy().catch(() => false);
  await text;
  return copied;
}

/** Runs a button's action once at a time and shows what went wrong beside it. */
export function onPress(button: HTMLButtonElement, status: HTMLElement, action: () => Promise<void>): void {
  button.addEventListener('click', async () => {
    button.disabled = true;
    status.textContent = '';
    status.classList.remove('admin-status--done');
    try {
      await action();
    } catch (error) {
      const cancelled = error instanceof Error && error.name === 'NotAllowedError';
      status.textContent = cancelled
        ? 'The passkey prompt was closed. Try again when you’re ready.'
        : error instanceof Error
          ? error.message
          : 'Something went wrong. Please try again.';
    } finally {
      button.disabled = false;
    }
  });
}
