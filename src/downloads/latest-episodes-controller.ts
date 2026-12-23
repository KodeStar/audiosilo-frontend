import { create } from 'zustand';

import type { ApiClient } from '@/api/client';
import { resolveClient } from '@/api/connection-clients';
import {
  allProgressQuery,
  fetchFailFast,
  isAllProgressKey,
  latestEpisodesQuery,
  librariesQuery,
  myPodcastsQuery,
  qk,
} from '@/api/hooks';
import { queryClient } from '@/api/provider';
import type { PodcastEpisode, PodcastEpisodePage, PodcastShow, Progress } from '@/api/types';
import { isOffScreen, onAppStateEdge } from '@/lib/app-activity';
import { contentKey, contentKeyOf } from '@/lib/content-key';
import { isPodcastLibrary } from '@/lib/library-kind';
import { mapLimit } from '@/lib/map-limit';
import { onNetworkChange } from '@/lib/network';
import { sharedStart } from '@/lib/shared-start';
import { readLocalPlaces, resumeLookupOf } from '@/playback/progress-sync';
import { usePlayer } from '@/playback/store';
import { activeProfile, profileConnectionIds, useProfiles } from '@/stores/profiles';
import { useSession } from '@/stores/session';
import { useSettings } from '@/stores/settings';

import type { KeepAheadSlot, KeepAheadStatus } from './keep-ahead';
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
  type PlanView,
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
 * With the setting off (the default) it asks nothing, watches nothing but the setting and
 * arms no timer; with automatic downloads on Never it rests too. It polls nothing: it plans
 * when something it reads changed, and when the app comes back in front.
 */
export const useLatestEpisodes = create<PlanView>()(() => ({ status: 'off', slots: [] }));

/** How many shows' lists are read at once from one server. */
const LISTS_AT_ONCE = 3;

/** What one connection answered. */
type Followed = { connectionId: string; shows: FollowedEpisodes[]; progress: Progress[] };

/** A show's newest episodes. The app coming back in front marks every cached answer stale
 * (`refreshAfterResume`), which would read every followed show again at each glance at the
 * phone: an answer still young by the clock is taken as it is, unless a list of the show
 * read since (its page) may know more. */
async function newestEpisodes(
  cid: string,
  client: ApiClient,
  show: PodcastShow,
): Promise<readonly PodcastEpisode[]> {
  const options = latestEpisodesQuery(cid, client, show.library_id, show.path, LATEST_LISTED);
  const own = queryClient.getQueryState<PodcastEpisodePage>(options.queryKey);
  const lists = queryClient
    .getQueryCache()
    .findAll({ queryKey: qk.podcastEpisodesOfShow(cid, show.library_id, show.path) });
  if (
    own?.data &&
    Date.now() - own.dataUpdatedAt < Number(options.staleTime) &&
    lists.every((q) => q.state.dataUpdatedAt <= own.dataUpdatedAt)
  )
    return own.data.episodes;
  return (await fetchFailFast({ ...options, staleTime: 0 })).episodes;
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
    fetchFailFast({ ...allProgressQuery(cid, client), staleTime: 60_000 }),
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
 * its server hears of it). */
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
    if (place.kind !== 'progress') return;
    const { finished, position } = place.progress;
    known.set(key, finished ? 'finished' : position > 0 ? 'started' : 'new');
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
  const np = usePlayer.getState().nowPlaying;
  return !!np && contentKeyOf(np) === key;
}

/** Plan once and act on it. Never throws: what can't be read is left as it is. */
export async function runLatestEpisodes(active = () => true): Promise<void> {
  const count = useSettings.getState().keepEpisodes;
  const publish = (status: KeepAheadStatus, slots: KeepAheadSlot[] = []) =>
    useLatestEpisodes.setState({ status, slots });

  if (count === 0) return publish('off');
  const { supported, hydrated } = useDownloads.getState();
  const people = peopleSignature();
  // Until the registry and the people on this device have been read, everything looks
  // missing, or everyone's: wait for them.
  if (!supported || !hydrated || !useProfiles.getState().hydrated) return publish('idle');
  if (activeProfile()?.kids) return publish('idle');
  const settings = settingsSignature();
  const current = () =>
    active() && settingsSignature() === settings && peopleSignature() === people;
  const network = await networkGate();
  if (!current()) return;
  if (network === 'never') return publish('never');
  try {
    const answers = await Promise.all(
      profileConnectionIds().map((cid) => readFollowed(cid).catch(() => null)),
    );
    const read = answers.filter((a): a is Followed => a !== null);
    const placeOf = await placesIn(read);
    if (!current()) return;
    const kept = new Set(
      Object.entries(useDownloads.getState().entries)
        .filter(([, e]) => e.origin === 'episodes' && e.status === 'downloaded')
        .map(([key]) => key),
    );
    const shows = latestByShow(
      read.flatMap((r) => r.shows),
      count,
      kept,
    );
    const plan = await carryOutPlan({
      count,
      network,
      window: latestWindow(shows, placeOf),
      origin: 'episodes',
      current,
      publish,
    });
    if (!plan) return;
    // After the starts: what is still to come keeps an older one in its place meanwhile. The
    // registry changes with each that goes, so a plan held back for room is made again.
    const old = outdated({
      entries: Object.values(useDownloads.getState().entries),
      connectionIds: new Set(read.map((r) => r.connectionId)),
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
    if (current()) publish('idle');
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

/**
 * Plan whenever an input changes: the two settings, the person listening, the downloads
 * registry, the followed shows or an episode list read again, an item finished, the network
 * (native: Wi-Fi coming back), and the app coming back in front. All but the settings are
 * watched only while it is on. Returns a teardown. Not started by the car's stack: a car
 * session starts what it needs to play.
 */
export const startLatestEpisodes = sharedStart(runLatestEpisodesController);

function runLatestEpisodesController(): () => void {
  const { schedule, watch, cancel, stop } = planLoop(runLatestEpisodes);
  const on = () => useSettings.getState().keepEpisodes > 0;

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
        if (event.type !== 'updated' || event.action.type !== 'success') return;
        const key = event.query.queryKey;
        if (key[0] === 'myPodcasts' || key[0] === 'podcastEpisodes') schedule();
        else if (isAllProgressKey(key)) {
          const n = finishedCount(event.query.state.data);
          const before = finished.get(event.query.queryHash);
          finished.set(event.query.queryHash, n);
          if (n !== before) schedule();
        }
      }),
      onNetworkChange(schedule),
      onAppStateEdge(isOffScreen, (away) => {
        if (!away) schedule();
      }),
    ];
  };

  /** The settings changed (or were read): watch and plan, or rest. */
  const follow = () => {
    if (on()) schedule();
    else {
      cancel();
      useLatestEpisodes.setState({ status: 'off', slots: [] });
    }
  };
  watchInputs();
  let last = settingsSignature();
  const unsubscribe = useSettings.subscribe((s, prev) => {
    if (settingsSignature() === last) return;
    last = settingsSignature();
    if (s.keepEpisodes > 0 !== prev.keepEpisodes > 0) watchInputs();
    follow();
  });
  follow();

  return () => {
    stop();
    unsubscribe();
    for (const off of inputs) off();
  };
}
