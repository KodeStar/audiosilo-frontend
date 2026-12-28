import { pathLeaf } from '@/lib/paths';
import { swRegistrationFailed } from '@/lib/sw-registration';

import { type DownloadEntry, type StorageEstimate, turnOf } from './types';

/**
 * The Downloads page's arithmetic, pure: which rows go where, how much each server
 * holds, and what the storage bar draws. The screen (`components/downloads/`) only
 * renders what these return.
 */

/** Bytes a download holds on the device (written so far; the total once finished). A
 * download finished today saves its total as its bytes (fe#153); the `max` is for one an
 * older app saved with the sizes the book lists. */
export function entryBytes(e: Pick<DownloadEntry, 'bytes' | 'totalBytes' | 'status'>): number {
  return e.status === 'downloaded' ? Math.max(e.bytes, e.totalBytes) : e.bytes;
}

/** Which books the registry holds, in which state, as one string: it changes when a
 * download starts, lands, fails or goes, never on a progress tick. */
export function statusSignature(entries: Record<string, DownloadEntry>): string {
  return Object.entries(entries)
    .map(([k, e]) => `${k}=${e.status}`)
    .sort()
    .join('|');
}

/** `statusSignature` with what else orders the lists (`splitDownloads`): whose each download is
 * and when it was saved, which a waiting next book changes as it is started. */
export function listSignature(entries: Record<string, DownloadEntry>): string {
  return Object.entries(entries)
    .map(([k, e]) => `${k}=${e.status}|${e.origin ?? ''}|${e.manifest.savedAt}`)
    .sort()
    .join('|');
}

/** The paths of one library's downloaded books, sorted and newline-joined: a value
 * that only changes when a book finishes downloading or goes, for a selector that must
 * not re-render on every progress tick. */
export function downloadedPaths(
  entries: Record<string, DownloadEntry>,
  connectionId: string,
  libraryId: number,
): string {
  const out: string[] = [];
  for (const e of Object.values(entries)) {
    if (e.status === 'downloaded' && e.connectionId === connectionId && e.libraryId === libraryId)
      out.push(e.path);
  }
  return out.sort().join('\n');
}

/** Whether a download is a podcast episode (fe#166): the Downloads page lists those in a
 * section of their own. */
export function isEpisodeEntry(e: Pick<DownloadEntry, 'manifest'>): boolean {
  return !!e.manifest.book.episode;
}

/** An episode download's show, for its second line: the title kept with it, else the name
 * of the show's folder. */
export function episodeShowTitle(e: Pick<DownloadEntry, 'manifest'>): string {
  return e.manifest.showTitle || pathLeaf(e.manifest.book.episode?.show_path ?? '');
}

/** Bytes still to fetch for a running download, when its total is known. */
export function bytesToGo(e: Pick<DownloadEntry, 'bytes' | 'totalBytes'>): number | null {
  return e.totalBytes > 0 ? Math.max(0, e.totalBytes - e.bytes) : null;
}

const newestFirst = (a: DownloadEntry, b: DownloadEntry) =>
  b.manifest.savedAt.localeCompare(a.manifest.savedAt);

const ACTIVE_ORDER = { downloading: 0, queued: 1, error: 2 } as const;

/** The two lists: in progress (running first, then waiting in the order they go: `turnOf`,
 * then the order asked, but the book started last before those started earlier, as the store's
 * queue has them; then failed) and ready offline (newest first). */
export function splitDownloads(entries: Iterable<DownloadEntry>): {
  active: DownloadEntry[];
  ready: DownloadEntry[];
} {
  const active: DownloadEntry[] = [];
  const ready: DownloadEntry[] = [];
  for (const e of entries) (e.status === 'downloaded' ? ready : active).push(e);
  active.sort(
    (a, b) =>
      ACTIVE_ORDER[a.status as keyof typeof ACTIVE_ORDER] -
        ACTIVE_ORDER[b.status as keyof typeof ACTIVE_ORDER] ||
      (a.status === 'queued' ? turnOf(a.origin) - turnOf(b.origin) : 0) ||
      (a.status === 'queued' && a.origin === 'auto' ? newestFirst(a, b) : newestFirst(b, a)),
  );
  ready.sort(newestFirst);
  return { active, ready };
}

/**
 * The downloads a person may see: the entries of `connectionIds` (the person listening's,
 * Phase 8 profiles), split as `splitDownloads` splits them. The device keeps every
 * person's downloads (and they keep playing for their owner), but each surface lists only
 * the listener's: the Downloads page, the car's Downloads tab and kids mode's offline
 * stories all read them here.
 */
export function visibleDownloads(
  entries: Record<string, DownloadEntry>,
  connectionIds: readonly string[],
): { active: DownloadEntry[]; ready: DownloadEntry[] } {
  const theirs = new Set(connectionIds);
  return splitDownloads(Object.values(entries).filter((e) => theirs.has(e.connectionId)));
}

/**
 * Downloads no connection in the session holds ("Not signed in"): left by a connection that
 * went without its purge (a token that could not be read dropped it from the session, an
 * identity the key migration could not move). Nobody else would ever list them, so their
 * room would be taken for good: the Downloads page lists them to remove (signing in to the
 * account again shows them in their place). `sessionIds` is every connection's id, every
 * person's: another person's downloads are theirs, not orphans. Only with a session that
 * was read (`settled`): before that, or after a failed read, every download would look
 * orphaned. Newest first, whatever their state.
 */
export function orphanDownloads(
  entries: Record<string, DownloadEntry>,
  sessionIds: readonly string[],
  settled: boolean,
): DownloadEntry[] {
  if (!settled) return [];
  const known = new Set(sessionIds);
  return Object.values(entries)
    .filter((e) => !known.has(e.connectionId))
    .sort(newestFirst);
}

export type ServerRef = { id: string; name: string };

export type ServerGroup = {
  connectionId: string;
  /** The server's name; empty for a connection no longer signed in. */
  name: string;
  entries: DownloadEntry[];
  bytes: number;
};

/** Ready downloads grouped by server, in the order the servers are listed (unknown
 * connections last), keeping each group's order. */
export function groupByServer(
  entries: readonly DownloadEntry[],
  servers: readonly ServerRef[],
): ServerGroup[] {
  const groups = new Map<string, ServerGroup>();
  for (const e of entries) {
    let g = groups.get(e.connectionId);
    if (!g) {
      g = {
        connectionId: e.connectionId,
        name: servers.find((s) => s.id === e.connectionId)?.name ?? '',
        entries: [],
        bytes: 0,
      };
      groups.set(e.connectionId, g);
    }
    g.entries.push(e);
    g.bytes += entryBytes(e);
  }
  const rank = (id: string) => {
    const i = servers.findIndex((s) => s.id === id);
    return i < 0 ? servers.length : i;
  };
  return [...groups.values()].sort((a, b) => rank(a.connectionId) - rank(b.connectionId));
}

/** The storage bar has five categorical colours (`chart-1..5`); a sixth server and on
 * fold into one "other servers" segment. */
const CHART_COLOURS = 5;

/** The order servers take the chart colours in: `chart-1` is the brand pink, and the
 * Downloads page already has its one pink thing (progress, a switch that is on), so the
 * bar starts at `chart-2` (blue) and reaches pink only for a fifth server (STYLEGUIDE:
 * "One pink thing per view"; don't put pink charts beside pink controls). */
export const CHART_ORDER = [2, 3, 4, 5, 1] as const;

export type StorageSegment =
  | { kind: 'server'; connectionId: string; name: string; bytes: number; colour: number }
  | { kind: 'more-servers'; count: number; bytes: number }
  | { kind: 'other-apps'; bytes: number };

export type StorageBar = {
  /** What the bar's full width stands for: the device's disk, the browser's quota, or
   * (when neither is knowable) just the downloads. */
  scale: number;
  segments: StorageSegment[];
  /** Everything on this device's or browser's books, in bytes. */
  used: number;
};

/**
 * The "Storage per server" bar. Each server with books on the device is a segment in
 * `CHART_ORDER` (a sixth and on fold into one); on a device, the rest of the used
 * disk is "Other apps" (knowable there: capacity - free - ours). A browser can't see
 * other apps (its quota is per site), so it never shows that segment. `used` prefers
 * the engine's measurement (`totalBytesUsed`, which also counts files the registry no
 * longer lists) over the registry's sum.
 */
export function storageBar(
  groups: readonly Pick<ServerGroup, 'connectionId' | 'name' | 'bytes'>[],
  estimate: StorageEstimate | null,
  measured: number | null,
  growing = 0,
  grownSinceMeasure = 0,
): StorageBar {
  const listed = groups.filter((g) => g.bytes > 0);
  const sum = listed.reduce((s, g) => s + g.bytes, 0);
  // The downloads under way count as they grow (PLAYER-05): `growing` beside the listed
  // books, and `grownSinceMeasure` (`grownSince`) beside `measured`, which is read only as
  // a book lands or goes and already holds what they had written by then. `measured` also
  // counts what the list doesn't (covers, another person's books), so it is often the
  // larger, and must grow too. With no measure there is nothing to grow beside: the list
  // alone.
  const used = Math.max(sum + growing, measured === null ? 0 : measured + grownSinceMeasure);
  const segments: StorageSegment[] = listed.slice(0, CHART_COLOURS).map((g, i) => ({
    kind: 'server',
    connectionId: g.connectionId,
    name: g.name,
    bytes: g.bytes,
    colour: CHART_ORDER[i],
  }));
  const rest = listed.slice(CHART_COLOURS);
  if (rest.length > 0)
    segments.push({
      kind: 'more-servers',
      count: rest.length,
      bytes: rest.reduce((s, g) => s + g.bytes, 0),
    });
  if (estimate?.scope === 'device') {
    // `free` is read with the measure, so the disk it tells of holds none of what was
    // written since: other apps' share is that disk less what was ours then, or it would
    // shrink as a download grows and come back as it lands.
    const other = estimate.capacity - estimate.free - Math.max(0, used - grownSinceMeasure);
    if (other > 0) segments.push({ kind: 'other-apps', bytes: other });
  }
  const scale = estimate ? Math.max(estimate.capacity, used) : used;
  return { scale, segments, used };
}

const GROWING_STEP = 1024 * 1024;

/** `bytes` in whole megabytes: a value for a selector that moves as downloads grow without
 * changing on every progress tick. */
const wholeSteps = (bytes: number) => Math.floor(bytes / GROWING_STEP) * GROWING_STEP;

/** What the given connections' unfinished downloads hold, in whole megabytes
 * (`storageBar`'s `growing`): a running one what it has written (`heldBytes`), and one that
 * failed, or waits to try again, the files its attempt finished, which stay on the device
 * (fe#358: they dropped out of the figure as the download failed). */
export function growingBytes(
  entries: Record<string, DownloadEntry>,
  connectionIds: readonly string[],
): number {
  let sum = 0;
  for (const e of Object.values(entries)) {
    if (e.status === 'downloaded' || !connectionIds.includes(e.connectionId)) continue;
    sum += e.status === 'downloading' ? heldBytes(e) : keptBytes(e);
  }
  return wholeSteps(sum);
}

/** The files a download has finished, in bytes. */
const keptBytes = (e: DownloadEntry) =>
  e.manifest.files.reduce((sum, f) => sum + (f.bytes ?? 0), 0);

/** Bytes a download holds on the device, whatever its state: `entryBytes`, or the files it
 * has kept when they are more (a retry counts from 0 again, and only then passes the files
 * its failed attempt finished, which never left the device). */
function heldBytes(e: DownloadEntry): number {
  if (e.status === 'downloaded') return entryBytes(e);
  return Math.max(e.bytes, keptBytes(e));
}

/** What every download holds, by its key: what the engine's measure counted of each as it
 * was read, for `grownSince` to count from. */
export function heldByKey(entries: Record<string, DownloadEntry>): Record<string, number> {
  const held: Record<string, number> = {};
  for (const [key, e] of Object.entries(entries)) held[key] = heldBytes(e);
  return held;
}

/**
 * What the downloads (every person's, as the engine's measure counts) have written since
 * `held` was read (`heldByKey`), in whole megabytes: `storageBar`'s `grownSinceMeasure`.
 * Each download by its own growth, so one that began since counts whole, one that landed
 * since keeps what it added until the measure is read again (no dip in between), and a
 * retry counts only past the files its failed attempt kept, which the measure already
 * holds.
 */
export function grownSince(
  entries: Record<string, DownloadEntry>,
  held: Readonly<Record<string, number>>,
): number {
  let sum = 0;
  for (const [key, e] of Object.entries(entries))
    sum += Math.max(0, heldBytes(e) - (held[key] ?? 0));
  return wholeSteps(sum);
}

/** Why downloads can't work in this browser, most fundamental first:
 * `insecure` (Cache API and service workers need https or localhost), `no-cache` (no
 * Cache API at all), `blocked` (the browser has no service worker or refused to register
 * one: a private window, fe#600), `no-worker` (the offline service worker isn't serving). */
export type UnsupportedReason = 'insecure' | 'no-cache' | 'blocked' | 'no-worker';

/** The sentence (an i18n key) that says why, for each `UnsupportedReason`. */
export const UNSUPPORTED_KEY = {
  insecure: 'downloads.unsupported.insecure',
  'no-cache': 'downloads.unsupported.noCache',
  blocked: 'downloads.unsupported.blocked',
  'no-worker': 'downloads.unsupported.noWorker',
} as const satisfies Record<UnsupportedReason, string>;

export function unsupportedReason(env: {
  secure: boolean;
  caches: boolean;
  blocked?: boolean;
}): UnsupportedReason {
  if (!env.secure) return 'insecure';
  if (!env.caches) return 'no-cache';
  if (env.blocked) return 'blocked';
  return 'no-worker';
}

/** `unsupportedReason` for this browser (only asked on web: native always can). A failed
 * registration is `blocked` only with no worker in control, as the engine's check reads it
 * (`engine.web.ts`): one in control still serves, so its check failed for another reason. */
export function webUnsupportedReason(): UnsupportedReason {
  const secure = typeof window !== 'undefined' && window.isSecureContext !== false;
  const controlled = typeof navigator !== 'undefined' && !!navigator.serviceWorker?.controller;
  return unsupportedReason({
    secure,
    caches: typeof caches !== 'undefined',
    blocked: swRegistrationFailed() && !controlled,
  });
}
