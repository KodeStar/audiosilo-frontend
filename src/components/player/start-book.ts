import { resolveClient } from '@/api/connection-clients';
import { fetchCapabilities } from '@/api/hooks';
import { isReachable } from '@/api/reachability';
import type { Book } from '@/api/types';
import { downloadedEntryOf } from '@/downloads/store';
import { contentKeyOf } from '@/lib/content-key';
import type { BookPlace } from '@/lib/paths';
import { isDeviceOnline, waitForDeviceOnline } from '@/lib/device-online';
import { type BookSource, bookSourceOf, fetchBookSource } from '@/playback/book-source';
import { engineTimeout } from '@/playback/engine-ticks';
import {
  overtaken,
  pausedAfter,
  playPressed,
  startPressed,
  type StartPress,
} from '@/playback/latest-press';
import { bookPlayPressed, newerTabPlay } from '@/playback/playing-claim';
import { readPlaceEarly } from '@/playback/progress-sync';
import {
  cancelEpisodeFetchOf,
  cancelEpisodeFetchUnless,
  isEpisodeFetchStarting,
  needsEpisodeFetch,
  requestEpisodeFetch,
} from '@/playback/episode-fetch';
import { isAbsentEpisode } from '@/playback/episode-fetch-rules';
import { selectIsTransportLive, usePlayer } from '@/playback/store';
import { mayActFor } from '@/stores/profiles';
import { withTimeout } from '@/lib/with-timeout';

import type { PlayTarget } from './play-route';
import { dropStartedBook } from './drop-started';
import { selectIsLoaded } from './playing-target';

/** Where `startBookInPlace` starts a book, when not from its saved place. */
export type StartOptions = BookPlace & {
  /** The speed to play at, from the start (else the book's saved speed, which the store
   * restores at an explicit `position` too, from what this device knows). */
  speed?: number;
};

/** How long a downloaded book waits for its server's item and chapters before it starts
 * from its download's copy (under a car's 10 s wait for a start). Its place is read in the
 * same wait (`readPlaceEarly`), so a frozen server holds the start this long, once. */
export const FRESH_SOURCE_WAIT_MS = 3_000;

/**
 * Where a book starts from. A downloaded one still asks its server first, as a streamed one
 * does: a download saved from a list row can hold no chapters (and the list shape of its
 * item), and a server's chapters can change after a download (a rescan, community chapters
 * fitted on), which only an answer from the server picks up. It never waits long: offline,
 * refused, or slower than `FRESH_SOURCE_WAIT_MS`, it starts from its download's copy, so a
 * downloaded book still starts offline. With nothing to ask (the device has no network, or
 * its server is marked unreachable) it starts from that copy at once: Play offline showed a
 * spinner for the whole wait. Else `bookSourceOf` (a streamed book through the query cache,
 * or null when its connection is gone).
 */
async function startSourceOf(
  target: PlayTarget,
  client: ReturnType<typeof resolveClient>,
): Promise<BookSource | null> {
  if (client) {
    try {
      return await withTimeout(
        fetchBookSource(target, client),
        FRESH_SOURCE_WAIT_MS,
        'slow server',
      );
    } catch {
      // The download's own copy (below).
    }
  }
  return bookSourceOf(target);
}

/**
 * Start a book WITHOUT opening any screen: its item and chapters through the query cache
 * (the player never starts before its chapters; a book whose page is open starts without
 * asking again), a downloaded book from its download when its server doesn't answer quickly
 * (so it starts offline, as from the car; `startSourceOf`), then the store's `playBook`,
 * which resumes from the saved place
 * unless `opts.position` says where. The one way a book starts outside the player route:
 * a browse surface's play button (`usePlayBook`), Previously on's resume, the car, and the
 * end of a book (`advanceTo`), which can run while the app is in the background, where
 * presenting the player modal is not possible (iOS cannot present a view controller from
 * the background; the app came back to a black screen). Resolves `false` when the book is
 * not downloaded and its connection is gone, or it is not the listening person's
 * (`mayActFor`: refused before anything is fetched); rejects when the book could not be
 * fetched. A book that starts leaves Up next (`dropStartedBook`).
 *
 * A path that is not the book's own (a stale Up next entry: a part path the server now
 * resolves to the folder book holding it) whose book is the one already loaded starts
 * nothing: the book plays on from where it is, as the loaded book does everywhere else, and
 * the entry leaves Up next (fe#147, `playsOnLoaded`).
 *
 * A start asked for again while the same one is on its way (the same book from the same
 * place: a second tap while its item, chapters and place are looked up, before the player
 * shows it; 8b-1, D2) joins it, never a second start. Only while it is the latest start: a
 * start of another book after it (a tap on story B between two on A) takes over the
 * player, so asking for A again starts A again, as the last tap must win. Nor once the loaded
 * book was played or paused since: that start ends, or loads paused.
 *
 * A play of the loaded book after the press, from anywhere, or a start of another book ends a
 * start still on its way, and a pause leaves its book loaded, paused (`latest-press.ts`, fe#716).
 * A start ended so resolves `false`, also when its reads fail (or as the later start of the same
 * book does): a caller that says why a start failed asks `overtaken` with the press it took
 * (`how.press`) first.
 *
 * An episode its server has not fetched yet (Bridge Phase 2d-1) goes to the episode fetch
 * (`requestEpisodeFetch`), which starts it here again once it is ready, unless a start of
 * something else (or a Cancel) came first; any other start ends a fetch on its way. One
 * downloaded to this device plays from it with no fetch.
 */
export function startBookInPlace(
  target: PlayTarget,
  opts: StartOptions = {},
  how: StartHow = {},
): Promise<boolean> {
  // Its caller read something first, and the listener pressed something else meanwhile: that
  // stands, its episode's fetch included.
  if (how.press !== undefined && overtaken(how.press)) return Promise.resolve(false);
  // A start of anything else ends an episode's fetch on its way (the last tap wins).
  cancelEpisodeFetchUnless(contentKeyOf(target));
  const key = JSON.stringify([
    contentKeyOf(target),
    opts.position,
    opts.file ?? opts.track,
    opts.speed,
    !!how.fetched,
    // A start that may be called off (the car's) is never joined by one that may not.
    !!how.wanted,
  ]);
  const running = starting.get(key);
  if (running && latest === running && !overtaken(running.press) && !pausedAfter(running.press)) {
    return running.start;
  }
  // Taken only here: a tap that joins is the press of the start it joins.
  const press = how.press ?? startPressed();
  const askedAt = how.askedAt ?? bookPlayPressed(target.connectionId);
  // On its way before the start's first line runs, which reads it.
  const self = enrol(key, contentKeyOf(target), press);
  self.start = startNow(target, opts, how, askedAt, self).finally(self.end);
  return self.start;
}

/** How a start is made (`startBookInPlace`), beside where it starts. */
export type StartHow = {
  /** The original press when a fetched episode is ready to play. */
  askedAt?: number;
  /** The press among the listener's (`startPressed`), from a caller that took it before a read
   * of its own; else the start is pressed now. */
  press?: StartPress;
  /** The episode's fetch has just finished (`episode-fetch.ts`): start it, never hand it
   * back to the fetch. */
  fetched?: boolean;
  /** Whether the start is still wanted, asked before the book loads and again before it
   * plays (the store's `playBook`): the car's, which its native side can give up on while a
   * slow server holds the start. Called off before the load, nothing starts (an episode
   * handed to its fetch included, which ends); after it, the book stays loaded, paused. */
  wanted?: () => boolean;
  /** Called off for a play that took its place (the car's tap on the loaded book, which its
   * native side played on, fe#350): asked with `wanted`, and once it says yes the start loads
   * nothing, as for a start of another book made since (the last tap wins). */
  superseded?: () => boolean;
};

/** Whether `book` is an episode its server must fetch before it plays (`podcast_fetch`
 * from the cached flags, read once when the cache holds none). */
async function needsFetch(target: PlayTarget, book: Book): Promise<boolean> {
  if (!isAbsentEpisode(book)) return false;
  const client = resolveClient(target.connectionId);
  if (!client) return false;
  const caps = await fetchCapabilities(target.connectionId, client).catch(() => null);
  return needsEpisodeFetch(book, caps?.podcast_fetch);
}

/** The starts on their way, by book and options (`startBookInPlace`). */
const starting = new Map<string, LatestStart>();
/** A start asked for (`startBookInPlace`, `routeStartPressed`): its key, its book
 * (`contentKeyOf`), its press, and the start itself. */
type LatestStart = {
  key: string;
  book: string;
  press: StartPress;
  start: Promise<boolean>;
  /** Settles once nothing waits for it any more: it ended, or `READ_WAIT_MS` passed. */
  over: Promise<void>;
  /** Its book is read: the store's read of its place has as long again. */
  read: () => void;
  /** It ended. */
  end: () => void;
};
/** The start asked for last, by the start itself, not its key: the same book asked again after
 * another book is a new start (fe#468). */
let latest: LatestStart | null = null;

/**
 * The start was asked by a path that is not the book's own (the server resolved a part
 * path to the folder book holding it) and that book is the one loaded: it plays on from
 * where it is, never loaded a second time, and both paths leave Up next. Only a start from
 * the saved place (one that names a place or a speed starts as asked), and never an ended
 * or failed book, which starts again through the resume lookup like any other.
 */
async function playsOnLoaded(
  target: PlayTarget,
  book: Book,
  opts: StartOptions,
  askedAt: number,
  press: StartPress,
): Promise<boolean> {
  if (book.rel_path === target.path) return false;
  if (
    opts.position !== undefined ||
    opts.track !== undefined ||
    opts.file ||
    opts.speed !== undefined
  ) {
    return false;
  }
  const player = usePlayer.getState();
  if (!selectIsLoaded({ ...target, path: book.rel_path })(player)) return false;
  const state = player.snapshot.state;
  if (state === 'ended' || state === 'error') return false;
  // Paused since it was asked for: it stays so.
  const plays = !selectIsTransportLive(player) && !pausedAfter(press);
  // The loaded book is what was asked for last: an earlier start already looking its place up in
  // the store ends (told here, as `toggle` with a date tells of none).
  playPressed();
  if (plays) await player.toggle(askedAt);
  dropStartedBook(target.connectionId, target.libraryId, book.rel_path, target.path);
  return true;
}

/** A start the player route makes: on its way (`startUnderWay`) from its press until `end` says
 * whether its book started. */
export type RouteStart = {
  press: StartPress;
  /** The route has read its book and hands the start to the store (`LatestStart.read`). */
  read: () => void;
  /** It is over: its book plays (or its server fetches the episode), or nothing starts. Told
   * once; a later word changes nothing. */
  end: (started: boolean) => void;
};

/** How long a start stands while its book is read, by the route or in place, and again while the
 * store reads its place: a little longer than the client's own two tries (15 s each, a second
 * apart). With the screen off on Android neither those timeouts nor the retry ever run, and the end
 * of the loaded book would wait for good. A book read later still starts, unless something else was
 * started or played since. */
export const READ_WAIT_MS = 35_000;

/** A start is on its way (`startUnderWay`) from here until its `end`, or for `READ_WAIT_MS`,
 * counted afresh from its `read`. Its caller sets `start`. */
function enrol(key: string, book: string, press: StartPress): LatestStart {
  let settle!: () => void;
  const over = new Promise<void>((resolve) => (settle = resolve));
  // Only its own entry: a later start of the same book may have replaced it.
  const own = () => starting.get(key) === self;
  const end = () => {
    timer.cancel();
    if (own()) starting.delete(key);
    settle();
  };
  const read = () => {
    if (!own()) return;
    // The new limit first: with none for a moment, the native tick would be let go and asked for
    // again (`engineTimeout`).
    const before = timer;
    timer = engineTimeout(end, READ_WAIT_MS);
    before.cancel();
  };
  const self: LatestStart = { key, book, press, start: Promise.resolve(false), over, read, end };
  let timer = engineTimeout(end, READ_WAIT_MS);
  latest = self;
  starting.set(key, self);
  return self;
}

/** The player route was asked to start `book` (its content key): by a link, now, or by Retry.
 * The route reads the book's item and chapters itself, so it says when the start is over. */
export function routeStartPressed(book: string): RouteStart {
  const press = startPressed();
  const self = enrol(`route ${press}`, book, press);
  let settle!: (started: boolean) => void;
  self.start = new Promise<boolean>((resolve) => (settle = resolve));
  // Read for too long, it is over with nothing started.
  void self.over.then(() => settle(false));
  const end = (started: boolean) => {
    settle(started);
    self.end();
  };
  return { press, read: self.read, end };
}

/** How long a tap's start stands without the player route taking it, or while the route waits
 * for something that may never come (its server's flags): the end credits and the next book wait
 * for it. Timed by `engineTimeout`: Android stops a plain timer with the screen off, while the
 * loaded book plays on to its end. */
export const ROUTE_START_WAIT_MS = 10_000;

// A phone's tap opens the player route, which starts the book once it is on screen: another
// press, or the end of the loaded book, can come in between.
let opening: { book: string; start: RouteStart; timer: { cancel(): void } } | null = null;

/** `book` (its content key) was asked to start by opening the player route. */
export function rememberRouteStart(book: string): void {
  dropRouteStart();
  const start = routeStartPressed(book);
  const timer = engineTimeout(() => start.end(false), ROUTE_START_WAIT_MS);
  opening = { book, start, timer };
}

/** The start that opened the player route for `book`, taken once. Undefined for a route no press
 * opened (a link), and one of another book is dropped. */
export function takeRouteStart(book: string): RouteStart | undefined {
  if (opening?.book !== book) {
    dropRouteStart();
    return undefined;
  }
  const { start, timer } = opening;
  timer.cancel();
  opening = null;
  return start;
}

/** No route starts the book tapped last. */
export function dropRouteStart(): void {
  if (!opening) return;
  opening.timer.cancel();
  opening.start.end(false);
  opening = null;
}

/** Whether a start of the listener's is on its way and stands, from the player route's press
 * on: one the player would make by itself (the next book after an end, a move to another
 * address) waits for the listener's. */
export function startUnderWay(): boolean {
  return latest !== null && starting.get(latest.key) === latest && !overtaken(latest.press);
}

/** Resolves once no start is on its way (`startUnderWay`), however the last one ended:
 * a book that one won over knows then whether anything is loaded in its place. False when the
 * listener played the loaded book since the last of them. */
export async function startsSettled(): Promise<boolean> {
  while (startUnderWay()) await latest?.over;
  return !latest || !overtaken(latest.press);
}

async function startNow(
  target: PlayTarget,
  opts: StartOptions,
  how: StartHow,
  askedAt: number,
  self: LatestStart,
): Promise<boolean> {
  const { press } = self;
  if (!mayActFor(target.connectionId)) return false;
  // A downloaded book from its saved place: its place is read beside its item and chapters
  // (`readPlaceEarly`), so a frozen server holds the start for one wait, not two.
  const key = contentKeyOf(target);
  // What a start pressed over resolves: as the later start of the same book does (its caller
  // asked for that book, fe#468), else false.
  const asLater = () => (latest?.book === key && latest !== self && latest.start) || false;
  const download = downloadedEntryOf(target);
  const reachableClient = () =>
    isReachable(target.connectionId) ? resolveClient(target.connectionId) : null;
  let online = isDeviceOnline();
  if (download && online === undefined && reachableClient()) {
    online = await waitForDeviceOnline();
    if (!mayActFor(target.connectionId) || how.wanted?.() === false) return false;
    if (overtaken(press)) return asLater();
  }
  const asked = download && online ? reachableClient() : null;
  // A network still unknown starts from the download, but `playBook` still asks the place
  // then (only a known "no network" skips it): begun here, its wait runs beside the rest.
  const placeClient = download && online !== false ? reachableClient() : null;
  const saved = download?.manifest.book;
  if (
    placeClient &&
    saved &&
    opts.position === undefined &&
    opts.track === undefined &&
    !opts.file
  ) {
    readPlaceEarly(placeClient, target.connectionId, target.libraryId, saved.rel_path);
  }
  const source = await startSourceOf(target, asked).catch((err: unknown) => {
    // Pressed over meanwhile: nobody waits for it.
    if (overtaken(press)) return null;
    throw err;
  });
  if (how.wanted && !how.wanted()) return false;
  if (overtaken(press)) return asLater();
  if (!source) return false;
  if (!how.fetched && (await playsOnLoaded(target, source.book, opts, askedAt, press))) return true;
  if (how.fetched) {
    // The fetch's own start, only while it stands: a Cancel, or a start of something else,
    // since the episode was ready wins.
    if (!isEpisodeFetchStarting(key)) return false;
  } else if (
    !source.local &&
    !downloadedEntryOf(target) &&
    (await needsFetch(target, source.book))
  ) {
    // An episode not on its server yet: the fetch waits for it, then starts it here again
    // (`fetched`). The start is handled (the listener sees it on its way). Not when a tap
    // on another book took over while this one was looked up: that one stands. Never one on
    // this device (fe#166): it plays from its download, whatever its server holds (a
    // downloaded book's source is its server's own when it answers, with no `local`).
    if (overtaken(press)) return asLater();
    // Nor once the loaded book was paused since: an episode still to fetch has nothing to load
    // paused, and would sound once ready.
    if (pausedAfter(press)) return false;
    // With its check, when it has one: the fetch ends, and nothing starts, once it says no.
    if (newerTabPlay(target.connectionId, askedAt)) return false;
    requestEpisodeFetch(target, source.book, opts, { wanted: how.wanted, askedAt });
    return true;
  } else {
    // Played here (on its server now, or a server that does not fetch): a fetch of it still
    // on its way ends, or it would start it a second time once ready.
    cancelEpisodeFetchOf(key);
  }
  self.read();
  // The speed goes in with the start: set after it, the book audibly began at another.
  await usePlayer
    .getState()
    .playBook(
      target.connectionId,
      target.libraryId,
      source.book,
      source.chapters,
      opts.position,
      opts.file ?? opts.track,
      opts.speed,
      how.wanted,
      how.superseded,
      askedAt,
      press,
    );
  // Ended while its place was looked up. A press since on this book itself, loading by then, ends
  // nothing.
  const own = { ...target, path: source.book.rel_path };
  if (overtaken(press) && !selectIsLoaded(own)(usePlayer.getState())) return asLater();
  // The book you're on is not up next any more (Up next's own Play now does the same):
  // a queued book started from its page, a browse row or the car leaves the queue, once it
  // is the book loaded (a start another one took over keeps its place). Quiet
  // housekeeping, and nothing is sent for a book that isn't queued.
  dropStartedBook(target.connectionId, target.libraryId, source.book.rel_path, target.path);
  return true;
}
