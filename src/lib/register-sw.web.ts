/// <reference lib="dom" />
import { FALLBACK_CODE } from '@/i18n';
import { readLanguagePref, resolveLanguage } from '@/i18n/language-provider';

import { BASE_URL, IS_DEV } from './base-url';
import { noteSwRegistrationFailed } from './sw-registration';

// Registers the PWA service worker (public/sw.js) for offline app shell + offline
// media playback. Web-only; the native counterpart (register-sw.ts) is a no-op.
// Imported for its side effect by the root layout. Service workers require a
// secure context (https or localhost), so this no-ops elsewhere.
//
// In dev we still register (localhost is secure) but pass `?dev=1` so the worker
// only serves downloaded media and leaves the app shell alone - otherwise its
// asset caching would fight Metro's hot reloading.

/** An installing worker cannot read localStorage. Tell it which catalog to keep for an
 * offline launch, even when this visit loaded it before a worker took control. The
 * bundled language has none. */
async function languageQuery(): Promise<string> {
  const lang = resolveLanguage(await readLanguagePref());
  return lang === FALLBACK_CODE ? '' : '?lang=' + encodeURIComponent(lang);
}

/** A worker from before the build manifest (`sw.js?build=`) precached a newer build only when
 * a page asked. While the new worker cannot install, that old one keeps working: ask it, or
 * its offline shell mixes this build's pages with only the chunks it happened to fetch. The
 * new worker has no message handler, so the ask is never sent to it. Watches the install
 * this registration started and every later one (`updatefound`: the browser's own update
 * check in a long-open tab), each once. */
function askOldWorkerOnFailedInstall(registration: ServiceWorkerRegistration | undefined) {
  if (!registration) return;
  const watched = new WeakSet<ServiceWorker>();
  const watch = () => {
    const { installing } = registration;
    if (!installing || watched.has(installing)) return;
    watched.add(installing);
    installing.addEventListener('statechange', () => {
      const { active } = registration;
      if (installing.state !== 'redundant' || !active) return;
      if (new URL(active.scriptURL).searchParams.has('build'))
        active.postMessage({ type: 'precache' });
    });
  };
  watch();
  registration.addEventListener('updatefound', watch);
}

export function registerServiceWorker() {
  // No worker here, so downloads can't play offline: say so at once (fe#600). The
  // static-render pass (no navigator) is not a browser and notes nothing.
  if (typeof navigator === 'undefined') return;
  const insecure = typeof window !== 'undefined' && !window.isSecureContext;
  if (!('serviceWorker' in navigator) || insecure) return noteSwRegistrationFailed();

  const register = async () => {
    try {
      const query = IS_DEV ? '?dev=1' : await languageQuery();
      const registration = await navigator.serviceWorker.register(BASE_URL + '/sw.js' + query);
      if (!IS_DEV) askOldWorkerOnFailedInstall(registration);
    } catch (err) {
      console.warn('[sw] registration failed', err);
      noteSwRegistrationFailed();
    }
  };
  // This module runs when the root layout is first required, which is during React's
  // first (scheduled) render: in the static export that is usually AFTER `load` has
  // fired, and a listener added then never runs, so the worker was never registered
  // (no offline shell, and downloads never became playable offline).
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });
}

registerServiceWorker();
