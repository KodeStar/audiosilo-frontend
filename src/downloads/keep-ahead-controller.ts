import { create } from 'zustand';

import type { ApiClient } from '@/api/client';
import { resolveClient } from '@/api/connection-clients';
import {
  cachedPodcastLibrary,
  fetchCapabilities,
  isQueueKey,
  librariesQuery,
  nextBookQuery,
  queueQuery,
} from '@/api/hooks';
import { queryClient } from '@/api/provider';
import { onReconnect } from '@/api/reachability';
import { contentKeyOf } from '@/lib/content-key';
import { onNetworkChange } from '@/lib/network';
import { bookTitle } from '@/lib/paths';
import { sharedStart } from '@/lib/shared-start';
import { resolveNextBook } from '@/playback/next-book';
import { usePlayer } from '@/playback/store';
import { finishedKeys } from '@/playback/up-next-sources';
import { useSettings } from '@/stores/settings';

import { engine } from './engine';
import {
  aheadWindow,
  type AheadBook,
  type KeepAheadSlot,
  type KeepAheadStatus,
  planStatus,
} from './keep-ahead';
import {
  carryOutPlan,
  markTooBig,
  networkGate,
  onRegistryChange,
  planLoop,
  planWindow,
  registrySignature,
  startOne,
  tooBigFor,
} from './plan-runner';
import { isDeclined, onDeclined, useDownloads } from './store';
import { inProgress } from './types';

/**
 * "Keep the next books ready", acting on the pure plan (`keep-ahead.ts`) through the runner
 * it shares with the latest episodes (`plan-runner.ts`).
 *
 * ## How it sits beside the existing automatic download
 * The playback store already downloads the book you START (`maybeAutoDownloadCurrent`
 * in `src/playback/store.ts`, under `autoDownloadNext`), and the player switches to the
 * local copy once it lands. That stays in the store (decision 7); both ask as automatic
 * origins, so the downloads store's `download()` skips a declined book and keeps the
 * same reserve free (`roomLeft`) as this plan for either. This controller adds
 * the books AFTER it: with the setting at N, the next N from Up next and then the
 * series (the order the end of a book plays them in, `resolveUpNext`). Both obey the
 * same network rule, both go through the
 * downloads store's one-at-a-time queue, and the current book always wins the queue:
 * the store enqueues it the moment playback starts, while this waits `SETTLE_MS` after
 * the book changes before planning. With the setting off (the default) nothing here
 * downloads anything, so the app behaves as before.
 *
 * One exception: a next book it had planned, started where the network rule held its download
 * back, is asked for again here (`askStarted`).
 *
 * Framework-free, started once from `src/app/_layout.tsx` like `startAutoSleep`.
 */

/** What the Downloads page shows about keeping books ready. */
type KeepAheadView = {
  status: KeepAheadStatus;
  slots: KeepAheadSlot[];
};

export const useKeepAhead = create<KeepAheadView>()(() => ({ status: 'off', slots: [] }));

const publish = (status: KeepAheadStatus, slots: KeepAheadSlot[] = []) =>
  useKeepAhead.setState({ status, slots });

/** The books planned last, and the loaded book they come after (`currentSignature`). */
let planned: { after: string; window: readonly AheadBook[] } | null = null;
let restated = 0;

/** The loaded book, when it was a planned next book, until its download is settled
 * (`askStarted`). */
let started: AheadBook | null = null;

/** Another book was loaded: was it one of the next books? The same one loaded again, or
 * nothing, leaves the answer as it is. */
function noteStarted(): void {
  const key = currentSignature();
  if (!key || (started && contentKeyOf(started) === key)) return;
  started = planned?.window.find((b) => contentKeyOf(b) === key) ?? null;
}

/**
 * Get the next book the listener started on mobile data, now the network rule allows it
 * (fe#732): the store asked the rule only as it started. It stays a `keep-ahead` download, so
 * its turn asks the rule again, and one passed by is asked for here once more. One turned away
 * for room is asked for again once the registry changes, like the next books and before them.
 * Any other end settles it: here, failed, finished, cancelled, removed, or one this device can't
 * keep.
 */
async function askStarted(
  finished: ReadonlySet<string>,
  currentPlan: () => boolean,
): Promise<void> {
  const book = started;
  const key = book && contentKeyOf(book);
  if (!book || key !== currentSignature()) return;
  const settled = () => {
    if (started === book) started = null;
  };
  const held = useDownloads.getState().entries[key];
  if (inProgress(held) && held.origin === 'keep-ahead') return;
  if (held || finished.has(key) || isDeclined(book.connectionId, book.libraryId, book.path))
    return settled();
  if (tooBigFor('keep-ahead').has(key)) return;
  try {
    const outcome = await startOne(book, 'keep-ahead', currentPlan);
    if (outcome === 'transcoded') settled();
    else if (outcome === 'no-space') markTooBig('keep-ahead', key);
  } catch {
    // Its item didn't load: the next plan asks again.
  }
}

/**
 * Say what keeping the books planned last means now, at once: a setting or the network changed,
 * and the plan it asks for comes `SETTLE_MS` later, after reads that wait for the network when
 * there is none, so the Downloads page went on saying "downloading" with the Wi-Fi gone. Reads
 * nothing from a server and starts nothing: that is the plan's.
 */
async function restateKeepAhead(): Promise<void> {
  const turn = ++restated;
  const [network, storage] = await Promise.all([networkGate(), engine.storageEstimate()]);
  // Everything else is read now, so what is said is never older than what a plan said meanwhile.
  if (turn !== restated) return;
  const { keepAhead: count } = useSettings.getState();
  if (count === 0) return publish('off');
  if (network === 'never') return publish('never');
  const { supported, hydrated } = useDownloads.getState();
  if (!supported || !hydrated || !planned || planned.after !== currentSignature()) return;
  const window = planned.window.slice(0, count);
  const { status, slots } = planWindow({ count, network, window, origin: 'keep-ahead', storage });
  publish(status, slots);
}

/** A book was cancelled or removed: its row goes from the Downloads page now, not with the next
 * plan, which waits `SETTLE_MS` and then for its reads (fe#732: X on a "Waiting for Wi-Fi" row
 * did nothing). */
function dropDeclined(): void {
  const { slots } = useKeepAhead.getState();
  const gone = ({ book: b, state }: KeepAheadSlot) =>
    state !== 'declined' && isDeclined(b.connectionId, b.libraryId, b.path);
  if (!slots.some(gone)) return;
  const left = slots.map((s): KeepAheadSlot => (gone(s) ? { ...s, state: 'declined' } : s));
  publish(planStatus(left), left);
}

type Current = { connectionId: string; libraryId: number; path: string };

/** The queue as `AheadBook`s (entries the server didn't index, with no `book`, can't be
 * downloaded and are skipped; so are podcast episodes, which download only when asked or
 * started (fe#166, D4: keep-ahead keeps books), told by their library's kind, as the
 * queue's list shape has no `episode`; the library list is read when the cache holds none,
 * so an episode is never taken for a book). */
async function queueAhead(client: ApiClient, cid: string): Promise<AheadBook[]> {
  const [queue] = await Promise.all([
    queryClient.fetchQuery({ ...queueQuery(cid, client), staleTime: 30_000 }),
    queryClient.prefetchQuery({ ...librariesQuery(cid, client), staleTime: Infinity }),
  ]);
  return queue.flatMap((e) =>
    e.book && !cachedPodcastLibrary(cid, e.library_id)
      ? [
          {
            connectionId: cid,
            libraryId: e.library_id,
            path: e.path,
            title: e.book.title,
            size: e.book.size,
            duration: e.book.duration,
            source: 'queue' as const,
          },
        ]
      : [],
  );
}

/** Up to `max` books after `from` in its series: the server's `next_book` answer when it
 * has one (community order, then series, then folder), else the folder's next sibling
 * (`resolveNextBook`, what the end-of-book flow uses). Each step starts from the last. */
async function seriesAhead(
  client: ApiClient,
  cid: string,
  from: Current,
  max: number,
  nextBook: boolean,
  currentPlan: () => boolean,
): Promise<AheadBook[]> {
  const out: AheadBook[] = [];
  const seen = new Set([contentKeyOf(from)]);
  let at = { libraryId: from.libraryId, path: from.path };
  while (out.length < max && currentPlan()) {
    let next: AheadBook | null = null;
    if (nextBook) {
      const { libraryId, path } = at;
      const r = await queryClient.fetchQuery(nextBookQuery(cid, client, libraryId, path));
      if (r.next)
        next = {
          connectionId: cid,
          libraryId: r.next.library_id,
          path: r.next.path,
          title: bookTitle(r.book?.title, r.next.path),
          size: r.book?.size ?? 0,
          duration: r.book?.duration ?? 0,
          source: 'series',
        };
    } else {
      const e = await resolveNextBook(client, at.libraryId, at.path);
      if (e?.is_book)
        next = {
          connectionId: cid,
          libraryId: at.libraryId,
          path: e.path,
          title: e.title || e.name,
          size: e.is_dir ? 0 : e.size,
          duration: e.duration ?? 0,
          source: 'series',
        };
    }
    if (!next || seen.has(contentKeyOf(next))) break;
    seen.add(contentKeyOf(next));
    out.push(next);
    at = { libraryId: next.libraryId, path: next.path };
  }
  return out;
}

/** Plan once and act on it. Never throws: a server that can't be reached simply plans
 * nothing this time (no reachability report: this is a background nicety). */
export async function runKeepAhead(active = () => true): Promise<void> {
  const count = useSettings.getState().keepAhead;
  const downloads = useDownloads.getState();
  const np = usePlayer.getState().nowPlaying;

  if (count === 0) return publish('off');
  // Until the registry has loaded, everything looks missing: wait for it.
  if (!downloads.hydrated) return publish('unknown');
  if (!downloads.supported) return publish('idle');
  const bookAtStart = currentSignature();
  const settingsAtStart = settingsSignature();
  const currentPlan = () =>
    active() && currentSignature() === bookAtStart && settingsSignature() === settingsAtStart;
  const network = await networkGate();
  if (!currentPlan()) return;
  if (network === 'never') return publish('never');
  // An episode has no next books to keep ready (Bridge Phase 2d-1; fe#166 D4: keep-ahead
  // stays for books).
  if (!np || np.episode) return publish('idle');

  const current: Current = {
    connectionId: np.connectionId,
    libraryId: np.libraryId,
    path: np.path,
  };
  const client = resolveClient(current.connectionId);
  if (!client) return publish('idle');
  try {
    const caps = await fetchCapabilities(current.connectionId, client);
    if (!currentPlan()) return;
    const [queue, finished] = await Promise.all([
      caps.queue ? queueAhead(client, current.connectionId) : [],
      finishedKeys(client, current.connectionId),
    ]);
    if (!currentPlan()) return;
    if (network === 'allowed') await askStarted(finished, currentPlan);
    // The series only fills what the queue leaves.
    const fromQueue = aheadWindow({ count, current, queue, series: [], finished });
    const series =
      fromQueue.length < count
        ? await seriesAhead(
            client,
            current.connectionId,
            current,
            count,
            !!caps.next_book,
            currentPlan,
          )
        : [];
    if (!currentPlan()) return;
    const window = aheadWindow({ count, current, queue, series, finished });
    planned = { after: bookAtStart, window };
    await carryOutPlan({
      count,
      network,
      window,
      origin: 'keep-ahead',
      current: currentPlan,
      publish,
    });
  } catch {
    if (currentPlan()) publish('unknown');
  }
}

function currentSignature(): string {
  const np = usePlayer.getState().nowPlaying;
  return np ? contentKeyOf(np) : '';
}

function settingsSignature(): string {
  const s = useSettings.getState();
  return `${s.keepAhead}|${s.autoDownloadNext}`;
}

/**
 * Plan whenever an input changes: the loaded book, the two settings, the downloads
 * registry (a book finished downloading or was removed), the Up next queue (any read or
 * write of it), a book declined, the network (native: Wi-Fi coming back), or the book's server
 * answering again after it was down. Each change re-arms one `SETTLE_MS` timer; a change during
 * a run plans again once it ends. What the Downloads page says follows a setting or the network
 * (`restateKeepAhead`) and a decline (`dropDeclined`) at once. Returns a teardown.
 * Shared (`sharedStart`): the root layout starts it, and so does the car's stack, so a book
 * started only from the car still gets the next ones ready (fe#158).
 */
export const startKeepAhead = sharedStart(runKeepAheadController);

function runKeepAheadController(): () => void {
  const { schedule, watch, stop } = planLoop(runKeepAhead);

  const replan = () => {
    void restateKeepAhead().catch((err) => console.warn('[downloads] keep-ahead status', err));
    schedule();
  };

  // The plan's inputs are watched only while the setting is on (off is the default):
  // the registry moves on every download's progress, the player on every tick.
  let inputs: (() => void)[] = [];
  const watchInputs = (on: boolean) => {
    for (const off of inputs) off();
    inputs = !on
      ? []
      : [
          watch(
            currentSignature,
            (fn) =>
              usePlayer.subscribe((s, prev) => {
                if (s.nowPlaying !== prev.nowPlaying) fn();
              }),
            () => {
              noteStarted();
              schedule();
            },
          ),
          watch(registrySignature, onRegistryChange),
          onDeclined(() => {
            dropDeclined();
            // What it leaves room for can start.
            schedule();
          }),
          queryClient.getQueryCache().subscribe((event) => {
            if (
              event.type === 'updated' &&
              event.action.type === 'success' &&
              isQueueKey(event.query.queryKey)
            )
              schedule();
          }),
          onNetworkChange(replan),
          // Another Wi-Fi or a VPN can look like the same network there: its server answering
          // again says it.
          onReconnect((cid) => {
            if (cid === usePlayer.getState().nowPlaying?.connectionId) schedule();
          }),
        ];
  };
  const keepingAhead = () => useSettings.getState().keepAhead > 0;
  watchInputs(keepingAhead());
  const unsubs = [
    watch(
      settingsSignature,
      (fn) =>
        useSettings.subscribe((s, prev) => {
          if (s.keepAhead !== prev.keepAhead) watchInputs(s.keepAhead > 0);
          fn();
        }),
      replan,
    ),
    () => watchInputs(false),
  ];
  schedule();

  return () => {
    stop();
    for (const off of unsubs) off();
  };
}
