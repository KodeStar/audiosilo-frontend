import type { QueryState } from '@tanstack/react-query';
import { create } from 'zustand';

import type { ApiClient } from '@/api/client';
import { resolveClient } from '@/api/connection-clients';
import {
  allProgressQuery,
  fetchFailFast,
  isAllProgressKey,
  isFollowedShowsKey,
  latestEpisodesQuery,
  librariesQuery,
  myPodcastsQuery,
  qk,
} from '@/api/hooks';
import { queryClient } from '@/api/provider';
import { onReconnect } from '@/api/reachability';
import type { PodcastEpisode, PodcastEpisodePage, PodcastShow, Progress } from '@/api/types';
import { isOffScreen, onAppStateEdge } from '@/lib/app-activity';
import { contentKey, contentKeyOf } from '@/lib/content-key';
import { isPodcastLibrary } from '@/lib/library-kind';
import { mapLimit } from '@/lib/map-limit';
import { onNetworkChange } from '@/lib/network';
import { isInProgress } from '@/lib/progress-view';
import { sharedStart } from '@/lib/shared-start';
import { tabLock } from '@/lib/tab-lock';
import { readLocalPlaces, resumeLookupOf } from '@/playback/progress-sync';
import { selectBookKey, usePlayer } from '@/playback/store';
import { activeProfile, profileConnectionIds, useProfiles } from '@/stores/profiles';
import { useSession } from '@/stores/session';
import { useSettings } from '@/stores/settings';

import type { KeepAheadStatus } from './keep-ahead';
import {
  type EpisodePlace,
  type FollowedEpisodes,
  LATEST_LISTED,
  latestByShow,
  latestWindow,
  outdated,
} from './latest-episodes';
import {
  carryOutPlan,
  networkGate,
  onRegistryChange,
  planLoop,
  registrySignature,
} from './plan-runner';
import { useDownloads } from './store';

/**
 * "Keep the latest episodes" (fe#279): reads what the person listening follows on each of
 * their servers, downloads each show's newest episodes under the books' automatic rules
 * (`plan-runner.ts`) and removes the older ones it downloaded itself (`latest-episodes.ts`
 * decides both).
 *
 * Each connection stands alone: its shows, its progress and its downloads, and one that
 * can't be read this time keeps everything it has. Only the active person's connections are
 * planned (`profileConnectionIds`), none in kids mode (it shows no podcasts); another
 * person's kept episodes stay until they listen again.
 *
 * With the setting off (the default), or automatic downloads on Never, it asks nothing,
 * watches nothing but the settings and arms no timer. It polls nothing: it plans when
 * something it reads changed, and when the app comes back in front.
 */
export const useLatestEpisodes = create<{ status: KeepAheadStatus }>()(() => ({ status: 'off' }));

/** How many shows' lists are read at once from one server. */
const LISTS_AT_ONCE = 3;

/** What one connection answered. */
type Followed = { connectionId: string; shows: FollowedEpisodes[]; progress: Progress[] };

/** What the lists of a show held when its newest episodes were last read (`newestEpisodes`):
 * an answer read again unchanged stays the same object. */
const weighed = new WeakSet<object>();

/** Whether this rule keeps an episode of `show` that `page`, read `at`, doesn't list,
 * downloaded since: another tab planned from a later list than this one. A date still to come
 * (the clock was set back) says nothing: no list read now is newer, and it would be read again
 * for as long as that lasts. */
function keepsLater(
  cid: string,
  show: PodcastShow,
  { data: page, dataUpdatedAt: at }: { data?: PodcastEpisodePage; dataUpdatedAt: number },
): boolean {
  const since = (savedAt: number) => savedAt > at && savedAt <= Date.now();
  return Object.values(useDownloads.getState().entries).some(
    (e) =>
      e.origin === 'episodes' &&
      e.connectionId === cid &&
      e.libraryId === show.library_id &&
      e.manifest.book.episode?.show_path === show.path &&
      since(Date.parse(e.manifest.savedAt)) &&
      !page?.episodes.some((ep) => ep.path === e.path),
  );
}

/** A show's newest episodes. The app coming back in front marks every cached answer stale
 * (`refreshAfterResume`), which would read every followed show again at each glance at the
 * phone: an answer still young by the clock is taken as it is, unless a list of the show
 * read since (its page, Home's) or a download (`keepsLater`) says something new. */
async function newestEpisodes(
  cid: string,
  client: ApiClient,
  show: PodcastShow,
): Promise<readonly PodcastEpisode[]> {
  const options = latestEpisodesQuery(cid, client, show.library_id, show.path, LATEST_LISTED);
  const own = queryClient.getQueryState<PodcastEpisodePage>(options.queryKey);
  const lists = queryClient
    .getQueryCache()
    .findAll({ queryKey: qk.podcastEpisodesOfShow(cid, show.library_id, show.path) })
    .map((q) => q.state as QueryState<object>);
  if (
    own?.data &&
    Date.now() - own.dataUpdatedAt < Number(options.staleTime) &&
    lists.every((s) => s.dataUpdatedAt <= own.dataUpdatedAt || (s.data && weighed.has(s.data))) &&
    !keepsLater(cid, show, own)
  )
    return own.data.episodes;
  const { episodes } = await fetchFailFast({ ...options, staleTime: 0 });
  for (const { data } of lists) if (data) weighed.add(data);
  return episodes;
}

/** Where `cid`'s listener is in everything, as its server says (at most a minute old). */
const readProgress = (cid: string, client: ApiClient): Promise<Progress[]> =>
  fetchFailFast({ ...allProgressQuery(cid, client), staleTime: 60_000 });

/** `followed` with its listener's places as they are now, or null when they can't be read. */
async function withPlacesNow(followed: Followed): Promise<Followed | null> {
  const client = resolveClient(followed.connectionId);
  if (!client) return null;
  try {
    return { ...followed, progress: await readProgress(followed.connectionId, client) };
  } catch {
    return null;
  }
}

/** What `cid`'s listener follows and where they are, or null for a server with no podcast
 * library (asked nothing more). Rejects when the server can't be read. */
async function readFollowed(cid: string): Promise<Followed | null> {
  const client = resolveClient(cid);
  if (!client) return null;
  const libraries = await fetchFailFast({ ...librariesQuery(cid, client), staleTime: Infinity });
  if (!libraries.some(isPodcastLibrary)) return null;
  const [mine, progress] = await Promise.all([
    fetchFailFast(myPodcastsQuery(cid, client)),
    readProgress(cid, client),
  ]);
  const shows = await mapLimit(
    mine.shows,
    LISTS_AT_ONCE,
    async (show): Promise<FollowedEpisodes> => ({
      connectionId: cid,
      libraryId: show.library_id,
      path: show.path,
      episodes: await newestEpisodes(cid, client, show).catch(() => null),
    }),
  );
  return { connectionId: cid, shows, progress };
}

/** Where the listener is in an episode of the connections read, by content key: the server's
 * row or this device's own newer place (an episode listened to offline is in progress before
 * its server hears of it). One with listening still to be sent and no place saved yet is in
 * progress too: another tab has just started it. */
async function placesIn(read: readonly Followed[]): Promise<(key: string) => EpisodePlace> {
  const rows = new Map(
    read.flatMap(({ connectionId, progress }) =>
      progress.map((p) => [contentKey(connectionId, p.library_id, p.path), p] as const),
    ),
  );
  const local = await readLocalPlaces();
  const known = new Map<string, EpisodePlace>();
  const note = (cid: string, libraryId: number, path: string) => {
    const key = contentKey(cid, libraryId, path);
    if (known.has(key)) return;
    const place = resumeLookupOf(rows.get(key) ?? null, local, cid, libraryId, path);
    const at = place.kind === 'progress' ? place.progress : null;
    if (at?.finished) known.set(key, 'finished');
    else if ((at && isInProgress(at)) || local.pending.has(key)) known.set(key, 'started');
  };
  for (const { connectionId, shows } of read) {
    for (const show of shows)
      for (const ep of show.episodes ?? []) note(connectionId, show.libraryId, ep.path);
  }
  for (const e of Object.values(useDownloads.getState().entries)) {
    if (e.origin === 'episodes') note(e.connectionId, e.libraryId, e.path);
  }
  return (key) => known.get(key) ?? 'new';
}

/** Whether the player holds this episode (it may have started since the places were read). */
function isLoaded(key: string): boolean {
  return selectBookKey(usePlayer.getState()) === key;
}

/** Plan once and act on it. Never throws: what can't be read is left as it is. */
export async function runLatestEpisodes(active = () => true): Promise<void> {
  const count = useSettings.getState().keepEpisodes;
  const publish = (status: KeepAheadStatus) => useLatestEpisodes.setState({ status });

  if (count === 0) return publish('off');
  const { supported, hydrated } = useDownloads.getState();
  const people = peopleSignature();
  // Until the registry and the people on this device have been read, everything looks
  // missing, or everyone's: wait for them.
  if (!hydrated || !useProfiles.getState().hydrated) return publish('unknown');
  if (!supported) return publish('idle');
  if (activeProfile()?.kids) return publish('idle');
  const settings = settingsSignature();
  const current = () =>
    active() && settingsSignature() === settings && peopleSignature() === people;
  const network = await networkGate();
  if (!current()) return;
  if (network === 'never') return publish('never');
  try {
    // Null: nothing to follow there; undefined: it could not be read.
    const answers = await Promise.all(
      profileConnectionIds().map((cid) => readFollowed(cid).catch(() => undefined)),
    );
    const read = answers.filter((a): a is Followed => !!a);
    const unread =
      answers.includes(undefined) || read.some((r) => r.shows.some((s) => s.episodes === null));
    const placeAtStart = await placesIn(read);
    const shows = latestByShow(
      read.flatMap((r) => r.shows),
      count,
      Object.values(useDownloads.getState().entries),
      placeAtStart,
    );
    const plan = await carryOutPlan({
      count,
      network,
      window: latestWindow(shows, placeAtStart),
      origin: 'episodes',
      current,
      // Nothing to keep is only true of lists that were read.
      publish: (status) => publish(status === 'idle' && unread ? 'unknown' : status),
    });
    if (!plan) return;
    // The starts can take long (each reads its item from its server), and one of
    // these can have been listened to meanwhile: what goes is decided on the places as they
    // are now, and a server that can't give them keeps everything.
    const still = (await Promise.all(read.map(withPlacesNow))).filter((r) => r !== null);
    const placeOf = await placesIn(still);
    // After the starts: what is still to come keeps an older one in its place meanwhile. The
    // registry changes with each that goes, so a plan held back for room is made again.
    const old = outdated({
      entries: Object.values(useDownloads.getState().entries),
      connectionIds: new Set(still.map((r) => r.connectionId)),
      shows,
      slots: plan.slots,
      placeOf,
      inUse: isLoaded,
    });
    for (const e of old) {
      if (!current()) return;
      if (isLoaded(contentKeyOf(e))) continue;
      await useDownloads.getState().prune(e.connectionId, e.libraryId, e.path);
    }
  } catch {
    if (current()) publish('unknown');
  }
}

function settingsSignature(): string {
  const s = useSettings.getState();
  return `${s.keepEpisodes}|${s.autoDownloadNext}`;
}

/** Whose shows are kept: the active person's connections, and whether they are in kids mode. */
function peopleSignature(): string {
  const read = useProfiles.getState().hydrated;
  return `${read}|${!!activeProfile()?.kids}|${profileConnectionIds().join('|')}`;
}

const finishedCount = (rows: unknown): number =>
  Array.isArray(rows) ? (rows as Progress[]).filter((p) => p.finished).length : 0;

/** One tab of the web player plans at a time: they share their downloads and hear of the same
 * changes at once, and the second then finds what the first queued instead of fetching it too. */
const inOneTab = tabLock('audiosilo-latest-episodes');

/**
 * Plan whenever an input changes: the two settings, the person listening, the downloads
 * registry, the followed shows or an episode list read again (or marked to be: a follow or an
 * unfollow, with nothing on screen that reads them), an item finished, the network (native:
 * Wi-Fi coming back), a server answering again after it was down, and the app coming back in
 * front. All but the settings are watched only while the settings let it work. Returns a
 * teardown. Not started by the car's stack: a car session starts what it needs to play.
 */
export const startLatestEpisodes = sharedStart(runLatestEpisodesController);

function runLatestEpisodesController(): () => void {
  const { schedule, watch, cancel, stop } = planLoop((active) =>
    inOneTab(() => runLatestEpisodes(active)),
  );
  const on = () => {
    const s = useSettings.getState();
    return s.keepEpisodes > 0 && s.autoDownloadNext !== 'never';
  };

  let inputs: (() => void)[] = [];
  const watchInputs = () => {
    for (const off of inputs) off();
    inputs = [];
    if (!on()) return;
    // The progress lists are read again as a book plays: only a finish changes the plan.
    const finished = new Map<unknown, number>();
    inputs = [
      watch(peopleSignature, (fn) => {
        const offs = [useProfiles.subscribe(fn), useSession.subscribe(fn)];
        return () => offs.forEach((off) => off());
      }),
      watch(registrySignature, onRegistryChange),
      queryClient.getQueryCache().subscribe((event) => {
        if (event.type !== 'updated') return;
        const { type } = event.action;
        if (type !== 'success' && type !== 'invalidate') return;
        const key = event.query.queryKey;
        if (isFollowedShowsKey(key)) schedule();
        else if (isAllProgressKey(key)) {
          const n = finishedCount(event.query.state.data);
          const before = finished.get(event.query.queryHash);
          finished.set(event.query.queryHash, n);
          if (n !== before) schedule();
        }
      }),
      onNetworkChange(schedule),
      // Another Wi-Fi or a VPN can look like the same network there: a server answering again
      // says it.
      onReconnect((cid) => {
        if (profileConnectionIds().includes(cid)) schedule();
      }),
      onAppStateEdge(isOffScreen, (away) => {
        if (!away) schedule();
      }),
    ];
  };

  /** The settings changed (or were read): watch and plan, or rest. */
  const follow = () => {
    watchInputs();
    if (on()) schedule();
    else {
      cancel();
      useLatestEpisodes.setState({ status: 'off' });
    }
  };
  let last = settingsSignature();
  const unsubscribe = useSettings.subscribe(() => {
    if (settingsSignature() === last) return;
    last = settingsSignature();
    follow();
  });
  follow();

  return () => {
    stop();
    unsubscribe();
    for (const off of inputs) off();
  };
}
