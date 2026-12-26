import type { PodcastEpisode } from '@/api/types';
import { contentKey, contentKeyOf } from '@/lib/content-key';

import type { AheadBook, KeepAheadSlot, SlotState } from './keep-ahead';
import type { DownloadEntry } from './types';

/**
 * "Keep the latest episodes" (fe#279): the pure rules. For each show the listener follows,
 * its newest `count` episodes that are on their server are kept on this device, and the
 * older ones this rule downloaded go. What may start, and when, is the books' plan
 * (`planKeepAhead`, over `latestWindow`'s episodes); the controller is
 * `latest-episodes-controller.ts`.
 *
 * - An episode counts once its server holds it (the app never asks a server to fetch one for
 *   this), and goes on counting while this device keeps it, also after the server dropped
 *   the file. Trailers never count, and one the feed took back only while it is kept here.
 * - A finished, declined or failed episode keeps its place: an older one is never pulled in
 *   for it. A finished one does so even once it is gone from here and from its server.
 * - Only a download of this rule's own (origin `episodes`) is ever removed (`outdated`).
 */

/** How many of a show's newest episodes are read to find the ones to keep: those not on the
 * server, and trailers, are passed over. */
export const LATEST_LISTED = 20;

/** A followed show and its newest episodes, newest first (the server's order); null when the
 * list could not be read, so nothing is known about its episodes. */
export type FollowedEpisodes = {
  connectionId: string;
  libraryId: number;
  /** The show's folder (`PodcastShow.path`). */
  path: string;
  episodes: readonly PodcastEpisode[] | null;
};

/** The listener's place in an episode. */
export type EpisodePlace = 'new' | 'started' | 'finished';

/** One show's episodes to keep, newest first, finished ones among them. `beyond`: the places
 * its list left unfilled, when the show can have episodes past the ones read. */
type ShowLatest = { show: FollowedEpisodes; latest: AheadBook[]; beyond: number };

/** A show's newest `count` episodes. `counts`: whether one counts that its server doesn't
 * hold (`latestByShow`). */
function latestOf(
  show: FollowedEpisodes,
  count: number,
  counts: (key: string) => boolean,
): AheadBook[] {
  const { connectionId, libraryId } = show;
  const out: AheadBook[] = [];
  for (const ep of show.episodes ?? []) {
    if (out.length >= count) break;
    if (ep.episode_type === 'trailer') continue;
    const onServer = ep.downloaded && !ep.removed;
    if (!onServer && !counts(contentKey(connectionId, libraryId, ep.path))) continue;
    out.push({
      connectionId,
      libraryId,
      path: ep.path,
      title: ep.title,
      size: ep.size,
      duration: ep.duration,
      source: 'show',
    });
  }
  return out;
}

/** Each show's newest `count` episodes. This rule's own downloads that are here (`entries`) go
 * on counting whatever their server holds, and so do the finished ones (`placeOf`): one is
 * pruned first, and its server may let it go too, but nothing older takes its place. */
export function latestByShow(
  shows: readonly FollowedEpisodes[],
  count: number,
  entries: readonly DownloadEntry[],
  placeOf: (key: string) => EpisodePlace,
): ShowLatest[] {
  const kept = new Set(
    entries.filter((e) => e.origin === 'episodes' && e.status === 'downloaded').map(contentKeyOf),
  );
  const counts = (key: string) => kept.has(key) || placeOf(key) === 'finished';
  return shows.map((show) => {
    const latest = latestOf(show, count, counts);
    const cut = (show.episodes?.length ?? 0) >= LATEST_LISTED;
    return { show, latest, beyond: cut ? count - latest.length : 0 };
  });
}

/** The episodes to have on the device, in the order to download them: every show's newest,
 * then every show's second newest, and so on, so a short room or a slow network leaves each
 * show with something. Finished ones are out (their place is not given away). */
export function latestWindow(
  shows: readonly ShowLatest[],
  placeOf: (key: string) => EpisodePlace,
): AheadBook[] {
  const out: AheadBook[] = [];
  const longest = Math.max(0, ...shows.map((s) => s.latest.length));
  for (let rank = 0; rank < longest; rank++) {
    for (const { latest } of shows) {
      const ep = latest[rank];
      if (ep && placeOf(contentKeyOf(ep)) !== 'finished') out.push(ep);
    }
  }
  return out;
}

/** A place in a show's latest still to be filled: the newest older download stands in for
 * it, so a phone away from Wi-Fi is not left with nothing until the new one lands. Not while
 * there is no room (the older one's room is what the new one needs), nor for one that will
 * not come (declined, unavailable). */
const STILL_TO_COME: ReadonlySet<SlotState> = new Set([
  'start',
  'active',
  'later',
  'waiting',
  'failed',
]);

/** Newest first; an undated episode counts as the oldest. */
const byPublished = (a: DownloadEntry, b: DownloadEntry): number =>
  (Date.parse(b.manifest.book.episode?.published ?? '') || 0) -
    (Date.parse(a.manifest.book.episode?.published ?? '') || 0) || b.path.localeCompare(a.path);

/**
 * The downloads to remove now: this rule's own that are finished, no longer among their
 * show's latest (the oldest beyond what the show still waits for, `STILL_TO_COME`, and the
 * places nothing newer fills, `beyond`: a server that fetched none of a daily show's last
 * twenty takes nothing away), or of a show no longer followed. Never one the listener is in
 * the middle of or has loaded (`inUse`), nor one being transferred (it is looked at again when
 * it lands).
 */
export function outdated({
  entries,
  connectionIds,
  shows,
  slots,
  placeOf,
  inUse,
}: {
  entries: Iterable<DownloadEntry>;
  /** The connections whose followed shows were read: another's downloads are left alone. */
  connectionIds: ReadonlySet<string>;
  shows: readonly ShowLatest[];
  /** The plan's slots (`planKeepAhead` over `latestWindow`). */
  slots: readonly KeepAheadSlot[];
  placeOf: (key: string) => EpisodePlace;
  inUse: (key: string) => boolean;
}): DownloadEntry[] {
  const states = new Map(slots.map((s) => [contentKeyOf(s.book), s.state]));
  const byShow = new Map(
    shows.map((s) => [contentKey(s.show.connectionId, s.show.libraryId, s.show.path), s]),
  );
  const wanted = new Set(shows.flatMap((s) => s.latest.map(contentKeyOf)));
  const out: DownloadEntry[] = [];
  const older = new Map<string, DownloadEntry[]>();
  for (const e of entries) {
    if (e.origin !== 'episodes' || !connectionIds.has(e.connectionId)) continue;
    const key = contentKeyOf(e);
    if (e.status === 'downloading' || inUse(key)) continue;
    const place = placeOf(key);
    if (place === 'started') continue;
    if (place === 'finished') {
      out.push(e);
      continue;
    }
    if (wanted.has(key)) continue;
    const showKey = contentKey(
      e.connectionId,
      e.libraryId,
      e.manifest.book.episode?.show_path ?? '',
    );
    if (byShow.get(showKey)?.show.episodes === null) continue;
    // Not on the device (waiting its turn, failed): it can't stand in for anything.
    if (e.status !== 'downloaded') out.push(e);
    else older.set(showKey, [...(older.get(showKey) ?? []), e]);
  }
  for (const [showKey, held] of older) {
    const of = byShow.get(showKey);
    const waitedFor = (of?.latest ?? []).filter((b) => {
      const state = states.get(contentKeyOf(b));
      return state !== undefined && STILL_TO_COME.has(state);
    }).length;
    out.push(...held.sort(byPublished).slice(waitedFor + (of?.beyond ?? 0)));
  }
  return out;
}
