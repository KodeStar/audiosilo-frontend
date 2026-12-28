import { resolveClient } from '@/api/connection-clients';
import { chaptersQuery, fetchFailFast, itemQuery } from '@/api/hooks';
import { markEpisodeGone } from '@/api/podcast-cache';
import { queryClient } from '@/api/provider';
import { contentKeyOf } from '@/lib/content-key';
import { canAutoDownload } from '@/lib/network';
import { isAbsentEpisode } from '@/playback/episode-fetch-rules';
import { useSettings } from '@/stores/settings';

import { statusSignature } from './downloads-view';
import { engine } from './engine';
import {
  pendingBytes,
  planKeepAhead,
  type AheadBook,
  type KeepAheadPlan,
  type KeepAheadSlot,
  type KeepAheadStatus,
  type NetworkGate,
} from './keep-ahead';
import { isDeclined, useDownloads } from './store';
import {
  type DownloadOrigin,
  type DownloadOutcome,
  type DownloadStatus,
  makesWay,
  type StorageEstimate,
} from './types';

/**
 * Acting on a `planKeepAhead` plan, and planning again when something changes: what "Keep
 * the next books ready" (`keep-ahead-controller.ts`) and "Keep the latest episodes"
 * (`latest-episodes-controller.ts`) share. Each decides its own window and what it watches;
 * the rules both obey (the network rule asked again before each start, a decline, the
 * reserve, a download the store turned away) live here once.
 */

/** Wait this long after anything changes before planning: skimming through books or
 * tapping the setting several times plans once, and the book just started is queued
 * first. */
export const SETTLE_MS = 4000;

export async function networkGate(): Promise<NetworkGate> {
  const mode = useSettings.getState().autoDownloadNext;
  if (mode === 'never') return 'never';
  return (await canAutoDownload(mode)) ? 'allowed' : 'metered';
}

/** Books this device can't keep offline (the downloads store said `transcoded`: a web
 * browser that plays them through the server's transcoder), by `contentKeyOf`. Memory
 * only, like the decline mark: whether the server transcodes can change between runs of
 * the app. One set for every planner: it is about the file and this browser, whoever asks. */
const unavailable = new Set<string>();

/** Books the downloads store turned away for room although the plan let them start (its
 * estimate came from the list shape, the store's from the full item), and the registry
 * as it was then. While the registry stays the same, nothing freed room, so planning them
 * again would only be turned away again; once it changes they are planned afresh. Each
 * planner has its own: the room depends on who asks (waiting episodes make way for a book,
 * `makesWay`, never the other way round), and one's mark must not renew another's. */
const tooBig = new Map<DownloadOrigin, { registry: string; keys: ReadonlySet<string> }>();

/** The books turned away for room for `origin`, while the registry is as it was then. */
export function tooBigFor(origin: DownloadOrigin): ReadonlySet<string> {
  const marks = tooBig.get(origin);
  return marks?.registry === registrySignature() ? marks.keys : new Set();
}

export function markTooBig(origin: DownloadOrigin, key: string) {
  const keys = new Set([...tooBigFor(origin), key]);
  tooBig.set(origin, { registry: registrySignature(), keys });
}

/** Download one planned book with its full item and chapters (the lists it was planned
 * from give no files), unless something changed while it waited.
 * Resolves what the downloads store did with it, the network rule's answer when it no longer
 * lets it start, or `gone` for a latest episode its server let go of since the list said it was
 * there: the lists now say so, which plans again without it. */
export async function startOne(
  book: AheadBook,
  origin: DownloadOrigin,
  current: () => boolean,
): Promise<DownloadOutcome | Exclude<NetworkGate, 'allowed'> | 'gone'> {
  const { connectionId: cid, libraryId, path } = book;
  const client = resolveClient(cid);
  if (!client) return 'declined';
  // A fresh answer, as the store's own download asks (`chaptersQuery` alone trusts a
  // cached one for 30 minutes): the files downloaded are the ones the server has now. An
  // episode's item is always read: one cached moments before its server fetched the file would
  // mark it gone in lists that rightly have it there. Nor are its reads held for the network
  // or a retry: both wait for a hidden tab to be looked at, and that tab would keep every
  // other from planning (`inOneTab`) until then.
  const itemOptions = itemQuery(cid, client, libraryId, path);
  const chaptersOptions = { ...chaptersQuery(cid, client, libraryId, path), staleTime: 30_000 };
  const kept = origin === 'episodes';
  const [item, chapters] = await Promise.all(
    kept
      ? [fetchFailFast({ ...itemOptions, staleTime: 0 }), fetchFailFast(chaptersOptions)]
      : [
          queryClient.fetchQuery({ ...itemOptions, staleTime: 30_000 }),
          queryClient.fetchQuery(chaptersOptions),
        ],
  );
  if (kept && item.episode && isAbsentEpisode(item)) {
    markEpisodeGone(queryClient, cid, libraryId, item.episode.show_path, path);
    return 'gone';
  }
  // The reads can take long (a book's are held while the device has no network), and the
  // network that comes back may be mobile data: the network rule is asked again
  // before anything starts. The network's change plans again, with the rule as it is then.
  const gate = await networkGate();
  if (gate !== 'allowed') return gate;
  if (!current()) return 'declined';
  // Not an errored one either: a planner never retries a failure on its own. The store
  // applies the automatic rules (declined this session, the reserve).
  if (useDownloads.getState().entries[contentKeyOf(book)]) return 'exists';
  return useDownloads.getState().download(cid, libraryId, item, chapters, origin);
}

/** What the registry's downloads still have to write, as a plan of `origin` counts it: not a
 * waiting one that makes way for it (the store has it step aside, `queueBook`), so queued
 * episodes never make the next book read as not fitting. */
function pendingFor(origin: DownloadOrigin): number {
  const { entries, elsewhere } = useDownloads.getState();
  return pendingBytes(
    Object.entries(entries)
      .filter(([key, e]) => !makesWay(e, origin, !!elsewhere[key]))
      .map(([, e]) => e),
  );
}

/** What `window` means now, on the registry, the declines and the marks as they are. */
export function planWindow({
  count,
  network,
  window,
  origin,
  storage,
  refused = new Set(),
}: {
  count: number;
  network: NetworkGate;
  window: readonly AheadBook[];
  origin: DownloadOrigin;
  storage: StorageEstimate | null;
  /** Turned away for good by this run, with no mark of the listener's. */
  refused?: ReadonlySet<string>;
}): KeepAheadPlan {
  const { entries } = useDownloads.getState();
  return planKeepAhead({
    count,
    network,
    window,
    entries: new Map(
      Object.entries(entries).map(([k, e]): [string, DownloadStatus] => [k, e.status]),
    ),
    declined: new Set(
      window
        .filter((b) => isDeclined(b.connectionId, b.libraryId, b.path))
        .map(contentKeyOf)
        .concat([...refused]),
    ),
    unavailable,
    tooBig: tooBigFor(origin),
    storage,
    pending: pendingFor(origin),
  });
}

/** Plan `window` and start what the plan says, telling `publish` what it is doing. Resolves
 * the plan it carried out, or null once something changed meanwhile that plans again
 * (`current` says so, or an episode is `gone`). */
export async function carryOutPlan({
  count,
  network,
  window,
  origin,
  current,
  publish,
}: {
  count: number;
  network: NetworkGate;
  window: readonly AheadBook[];
  origin: DownloadOrigin;
  current: () => boolean;
  publish: (status: KeepAheadStatus, slots: KeepAheadSlot[]) => void;
}): Promise<KeepAheadPlan | null> {
  const storage = await engine.storageEstimate();
  // A book the downloads store turns away is planned again at once without it (so the
  // status doesn't stay "working" on a book that never starts, and the room it was
  // given goes to the next): each pass marks at least one more, or finds the network rule
  // no longer lets anything start, so this ends.
  let plan: KeepAheadPlan | null = null;
  let gate = network;
  const refused = new Set<string>();
  for (let pass = 0; pass <= window.length + 1; pass++) {
    if (!current()) return null;
    plan = planWindow({ count, network: gate, window, origin, storage, refused });
    publish(plan.status, plan.slots);
    let turnedAway = false;
    for (const book of plan.start) {
      if (!current()) return null;
      let outcome: Awaited<ReturnType<typeof startOne>>;
      try {
        outcome = await startOne(book, origin, current);
      } catch {
        continue; // This book's item didn't load: the next plan tries again.
      }
      const key = contentKeyOf(book);
      if (outcome === 'gone') return null;
      if (outcome === 'transcoded') unavailable.add(key);
      else if (outcome === 'no-space') markTooBig(origin, key);
      else if (outcome === 'declined') {
        if (!current()) return null;
        refused.add(key);
      } else if (outcome === 'metered' || outcome === 'never') gate = outcome;
      else continue;
      turnedAway = true;
      break; // the books after it were planned with its room
    }
    if (!turnedAway) break;
  }
  return plan;
}

/** The registry's shape that matters to a plan: whether it can keep books here (the
 * launch's offline check can say no after the registry is read), which books, in which
 * state (not the byte counts, which move on every progress tick). */
export function registrySignature(): string {
  const { entries, hydrated, supported } = useDownloads.getState();
  return `${hydrated}|${supported}|${statusSignature(entries)}`;
}

/** Call `fn` when what `registrySignature` reads may have changed. */
export function onRegistryChange(fn: () => void): () => void {
  return useDownloads.subscribe((s, prev) => {
    if (
      s.entries !== prev.entries ||
      s.hydrated !== prev.hydrated ||
      s.supported !== prev.supported
    )
      fn();
  });
}

/**
 * Runs `plan` `SETTLE_MS` after the last `schedule()`, one at a time (a change during a run
 * plans again once it ends), until `stop()`. `watch` schedules when a signature changes, and
 * returns its unsubscribe. `cancel` drops the plan that is waiting.
 */
export function planLoop(plan: (active: () => boolean) => Promise<void>) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let active = true;
  let running = false;
  let again = false;

  const run = async () => {
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      await plan(() => active);
    } finally {
      running = false;
      if (active && again) {
        again = false;
        schedule();
      }
    }
  };
  const cancel = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    again = false;
  };
  function schedule() {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void run();
    }, SETTLE_MS);
  }
  const watch = (
    signature: () => string,
    subscribe: (fn: () => void) => () => void,
    changed: () => void = schedule,
  ) => {
    let last = signature();
    return subscribe(() => {
      const next = signature();
      if (next === last) return;
      last = next;
      changed();
    });
  };
  const stop = () => {
    active = false;
    cancel();
  };
  return { schedule, watch, cancel, stop };
}
