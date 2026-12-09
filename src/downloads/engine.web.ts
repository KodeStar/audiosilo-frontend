/// <reference lib="dom" />
import { BASE_URL as BASE } from '@/lib/base-url';
import { legacyIdOf } from '@/lib/connection-id';
import { pathSlug } from '@/lib/path-slug';
import { swRegistrationFailed, whenSwRegistrationFails } from '@/lib/sw-registration';

import type { DownloadEngine, DownloadProgressCb } from './types';

// Web downloads live in the Cache API under synthetic, same-origin "virtual" urls
// inside the service-worker scope. The SW (public/sw.js) intercepts requests for
// these urls and serves the cached bytes - with Range support - so a downloaded
// book plays in <audio> with no network. The store is engine-agnostic: it stores
// the returned virtual url as the file's localUri exactly like a native file://.
const MEDIA_CACHE = 'audiosilo-media-v1'; // keep in sync with public/sw.js

// On the static-render/SSR pass (Node) or in an insecure context the Cache API is
// absent; the engine then reports unsupported and the UI shows downloads as such.
const supported = typeof window !== 'undefined' && typeof caches !== 'undefined';

/** Same-origin, in-scope url prefix for a book's files (ends with `/`). The extra
 * `<connectionId>` segment scopes downloads per server; public/sw.js matches these
 * by `includes('/_offline/')`, so the extra segment needs no service-worker change. A
 * connection the identity migration moved keeps its files under its legacy id
 * (`legacyIdOf`): the web never moves them (no `moveConnection` here). */
function bookPrefix(connectionId: string, libraryId: number, path: string): string {
  return `${location.origin}${BASE}/_offline/${legacyIdOf(connectionId)}/${libraryId}/${pathSlug(path)}/`;
}

/** Resolve true once our service worker controls this page (it serves the cached
 * `_offline/` bytes). On a first-ever load this can race SW activation, so wait
 * briefly for it to take control before giving up; false at once when no worker controls
 * the page and none could be registered (`swRegistrationFailed`, fe#600: a private window).
 * A worker already in control still serves the downloads when this launch's registration
 * failed (a new `?lang=` script URL fetched offline or while its server is down), so the
 * controller is asked first. */
async function hasControllingSW(): Promise<boolean> {
  if (typeof navigator === 'undefined') return false;
  const sw = navigator.serviceWorker;
  if (!sw) return false;
  if (sw.controller) return true;
  if (swRegistrationFailed()) return false;
  // `ready` never settles when no worker registers at all (blocked by the browser or a
  // policy, or registration failed), so bound it: unbounded, the probe hung and the page
  // kept offering downloads that could never play offline. Generous, so a first visit's
  // worker still has time to install; a registration that fails meanwhile ends it.
  await Promise.race([
    sw.ready.catch(() => undefined),
    whenSwRegistrationFails(),
    new Promise((r) => setTimeout(r, 10_000)),
  ]);
  if (sw.controller) return true;
  if (swRegistrationFailed()) return false;
  await new Promise<void>((resolve) => {
    // Bound the wait so a never-activating worker can't hang the UI; on the
    // miss we just report unsupported and the caller hides downloads.
    const timer = setTimeout(resolve, 3000);
    sw.addEventListener(
      'controllerchange',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
  return !!sw.controller;
}

/** A Range request for an `_offline/` url only comes back 206 from our SW's media
 * handler; the network / SPA fallback for an unknown path won't. So a 206 confirms
 * the SW - not the server - answered with the cached bytes. */
async function servedBySW(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { headers: { Range: 'bytes=0-0' } });
    return res.status === 206;
  } catch {
    return false;
  }
}

let persisted = false;
/** Ask the browser to keep our cache durable (best-effort; granted silently for
 * installed PWAs and engaged sites). */
async function requestPersistence() {
  if (persisted) return;
  persisted = true;
  try {
    await navigator.storage?.persist?.();
  } catch {
    // best-effort; active PWAs are unlikely to be evicted anyway
  }
}

export const engine: DownloadEngine = {
  supported,

  async downloadFile(
    connectionId,
    libraryId,
    path,
    fileName,
    url,
    onProgress?: DownloadProgressCb,
    signal?: AbortSignal,
    requestHeaders?: Record<string, string>,
  ) {
    await requestPersistence();
    const res = await fetch(url, { signal, headers: requestHeaders });
    if (!res.ok || !res.body) throw new Error(`Download failed (${res.status})`);
    const total = Number(res.headers.get('Content-Length') ?? 0);
    const contentType = res.headers.get('Content-Type') ?? 'application/octet-stream';

    // Stream the body straight into the cache, counting bytes as they pass so we
    // can report progress (fetch has no native download event). Accumulating the
    // whole book into a Blob first risks OOM/jank on a multi-GB download on mobile.
    let received = 0;
    const counter = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength;
        onProgress?.(received, total || received);
        controller.enqueue(chunk);
      },
    });

    const headers: Record<string, string> = {
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
    };
    if (total > 0) headers['Content-Length'] = String(total);

    const virtualUri = bookPrefix(connectionId, libraryId, path) + fileName;
    const cache = await caches.open(MEDIA_CACHE);
    await cache.put(virtualUri, new Response(res.body.pipeThrough(counter), { headers }));
    // If the server sent no Content-Length, the entry was stored without one, so
    // totalBytesUsed() (which sums Content-Length across the cache) would count this
    // book as 0 B. We now know its byte count - re-store with the header, streaming
    // the cached body through (cache→cache, so still no full-blob buffer / OOM).
    if (total === 0 && received > 0) {
      const stored = await cache.match(virtualUri);
      if (stored?.body) {
        await cache.put(
          virtualUri,
          new Response(stored.body, {
            headers: { ...headers, 'Content-Length': String(received) },
          }),
        );
      }
    }
    return virtualUri;
  },

  async fileExists(localUri, unreadable = false) {
    try {
      const cache = await caches.open(MEDIA_CACHE);
      return !!(await cache.match(localUri));
    } catch {
      return unreadable;
    }
  },

  // Straight from the cache, not through the service worker: it reads whether or not one
  // controls the page.
  async readFile(localUri) {
    try {
      const cache = await caches.open(MEDIA_CACHE);
      const res = await cache.match(localUri);
      return res ? await res.arrayBuffer() : null;
    } catch {
      return null;
    }
  },

  // The virtual cache url for a stored file, recomputed from (connectionId, libraryId,
  // path, fileName) - deterministic, so a stored entry always resolves to the same url.
  localUri(connectionId, libraryId, path, fileName) {
    return bookPrefix(connectionId, libraryId, path) + fileName;
  },

  async verify(localUri) {
    if (!supported || !(await hasControllingSW())) return false;
    return servedBySW(localUri);
  },

  async probe() {
    if (!supported || !(await hasControllingSW())) return false;
    // Self-test: stash a throwaway file under an in-scope `_offline/` url and confirm
    // the SW serves it back, then clean up. Proves end-to-end offline playback works
    // without needing a real download, so the UI can hide downloads up front.
    const url = `${location.origin}${BASE}/_offline/__probe__`;
    try {
      const cache = await caches.open(MEDIA_CACHE);
      await cache.put(
        url,
        new Response(new Blob([new Uint8Array([0])]), {
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': '1',
            'Accept-Ranges': 'bytes',
          },
        }),
      );
      return await servedBySW(url);
    } catch {
      return false;
    } finally {
      try {
        await (await caches.open(MEDIA_CACHE)).delete(url);
      } catch {
        // best-effort cleanup
      }
    }
  },

  // A text file sits in the media cache under the book's own prefix, so `removeBook` (by
  // prefix) and `clearAll` take it with the audio. It is read back from the cache
  // directly, never fetched through the service worker.
  async writeText(connectionId, libraryId, path, fileName, text) {
    if (!supported) return false;
    try {
      const body = new Blob([text], { type: 'application/json' });
      const cache = await caches.open(MEDIA_CACHE);
      await cache.put(
        bookPrefix(connectionId, libraryId, path) + fileName,
        new Response(body, {
          headers: { 'Content-Type': 'application/json', 'Content-Length': String(body.size) },
        }),
      );
      return true;
    } catch {
      return false;
    }
  },

  async readText(connectionId, libraryId, path, fileName) {
    if (!supported) return null;
    try {
      const cache = await caches.open(MEDIA_CACHE);
      const res = await cache.match(bookPrefix(connectionId, libraryId, path) + fileName);
      return res ? await res.text() : null;
    } catch {
      return null;
    }
  },

  async removeFile(connectionId, libraryId, path, fileName) {
    if (!supported) return;
    try {
      const cache = await caches.open(MEDIA_CACHE);
      await cache.delete(bookPrefix(connectionId, libraryId, path) + fileName);
    } catch {
      // best-effort cleanup
    }
  },

  async removeBook(connectionId, libraryId, path) {
    try {
      const cache = await caches.open(MEDIA_CACHE);
      const prefix = bookPrefix(connectionId, libraryId, path);
      const keys = await cache.keys();
      await Promise.all(
        keys.filter((req) => req.url.startsWith(prefix)).map((req) => cache.delete(req)),
      );
    } catch {
      // best-effort cleanup
    }
  },

  async clearAll() {
    if (!supported) return;
    try {
      await caches.delete(MEDIA_CACHE); // drop the whole media cache in one shot
    } catch {
      // best-effort: orphaned bytes are non-fatal, just wasted quota
    }
  },

  async totalBytesUsed() {
    try {
      const cache = await caches.open(MEDIA_CACHE);
      const keys = await cache.keys();
      // Read the cached sizes concurrently rather than awaiting each match in
      // sequence (an N+1 over the whole media cache).
      const sizes = await Promise.all(
        keys.map(async (req) =>
          Number((await cache.match(req))?.headers.get('Content-Length') ?? 0),
        ),
      );
      return sizes.reduce((sum, n) => sum + n, 0);
    } catch {
      return 0;
    }
  },

  // The origin's quota, which is what the browser lets downloads grow to (Chrome: a share
  // of the disk; Safari and Firefox: their own rules). Usage counts everything this site
  // stores, so free is what is really left for another download.
  async storageEstimate() {
    try {
      const est = await navigator.storage?.estimate?.();
      if (!est?.quota) return null;
      return {
        scope: 'browser',
        capacity: est.quota,
        free: Math.max(0, est.quota - (est.usage ?? 0)),
      };
    } catch {
      return null;
    }
  },
};
