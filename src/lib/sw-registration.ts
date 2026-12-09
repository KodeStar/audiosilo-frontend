/**
 * Whether the page's offline service worker could not be registered (web, fe#600): the
 * browser has none (a private window in some browsers) or refused the registration (a
 * policy, a private window, a blocked worker). `register-sw.web.ts` notes it; the
 * downloads engine's check (`engine.web.ts`) then answers at once instead of waiting
 * for a worker that never comes, and the download button says why. Never set on native.
 */
let failed = false;
let notify: () => void = () => {};
const failure = new Promise<void>((resolve) => (notify = resolve));

export function noteSwRegistrationFailed(): void {
  failed = true;
  notify();
}

export function swRegistrationFailed(): boolean {
  return failed;
}

/** Settles when the registration fails (never, when it doesn't). */
export function whenSwRegistrationFails(): Promise<void> {
  return failure;
}
