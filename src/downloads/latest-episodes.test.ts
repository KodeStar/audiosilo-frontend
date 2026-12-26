import type { Book, PodcastEpisode } from '@/api/types';
import { contentKey, contentKeyOf } from '@/lib/content-key';
import { podcastEpisode } from '@/testing/podcast-fixtures';

import { planKeepAhead, type KeepAheadInput } from './keep-ahead';
import {
  type EpisodePlace,
  type FollowedEpisodes,
  LATEST_LISTED,
  latestByShow,
  latestWindow,
  outdated,
} from './latest-episodes';
import type { DownloadEntry, DownloadStatus } from './types';

const GB = 1024 ** 3;
const MB = 1024 ** 2;

/** Episode `n` of a show: a higher number is newer. */
function ep(n: number, over: Partial<PodcastEpisode> = {}): PodcastEpisode {
  return podcastEpisode({
    path: `Show/${n}.mp3`,
    title: `Episode ${n}`,
    published: `2026-12-${String(n).padStart(2, '0')}T00:00:00Z`,
    episode: n,
    size: 50 * MB,
    ...over,
  });
}

const show = (
  episodes: PodcastEpisode[] | null,
  over: Partial<FollowedEpisodes> = {},
): FollowedEpisodes => ({
  connectionId: 'c1',
  libraryId: 7,
  path: 'Show',
  episodes,
  ...over,
});

/** This rule's download of episode `n`. */
function held(n: number, over: Partial<DownloadEntry> = {}, showPath = 'Show'): DownloadEntry {
  const e = ep(n);
  const path = over.path ?? `${showPath}/${n}.mp3`;
  return {
    connectionId: 'c1',
    libraryId: 7,
    path,
    title: e.title,
    status: 'downloaded',
    progress: 1,
    bytes: e.size,
    totalBytes: e.size,
    origin: 'episodes',
    manifest: {
      book: {
        rel_path: path,
        size: e.size,
        duration: e.duration,
        episode: { show_path: showPath, published: e.published },
      } as Book,
      chapters: null,
      files: [],
      coverUri: null,
      savedAt: '',
    },
    ...over,
  };
}

const paths = (list: readonly { path: string }[]) => list.map((b) => b.path);

/** The whole rule over one state of the device: what starts, and what goes. */
function plan({
  shows,
  count = 3,
  entries = [],
  places = {},
  declined = [],
  network = 'allowed',
  free = 60 * GB,
  loaded,
}: {
  shows: FollowedEpisodes[];
  count?: number;
  entries?: DownloadEntry[];
  /** By path, on the default connection. */
  places?: Record<string, EpisodePlace>;
  declined?: string[];
  network?: KeepAheadInput['network'];
  free?: number;
  loaded?: string;
}) {
  const keyOf = (path: string) => contentKey('c1', 7, path);
  const byKey = new Map(Object.entries(places).map(([p, place]) => [keyOf(p), place]));
  const placeOf = (key: string) => byKey.get(key) ?? 'new';
  const latest = latestByShow(shows, count, entries, placeOf);
  const result = planKeepAhead({
    count,
    network,
    window: latestWindow(latest, placeOf),
    entries: new Map(entries.map((e): [string, DownloadStatus] => [contentKeyOf(e), e.status])),
    declined: new Set(declined.map(keyOf)),
    unavailable: new Set(),
    tooBig: new Set(),
    storage: { scope: 'device', capacity: 64 * GB, free },
    pending: 0,
  });
  const gone = outdated({
    entries,
    connectionIds: new Set(['c1']),
    shows: latest,
    slots: result.slots,
    placeOf,
    inUse: (key) => loaded !== undefined && key === keyOf(loaded),
  });
  return { status: result.status, start: paths(result.start), gone: paths(gone).sort() };
}

describe('which episodes are kept', () => {
  it("downloads each show's newest, every show's first before any show's second", () => {
    const other = show([ep(9, { path: 'Other/9.mp3' }), ep(8, { path: 'Other/8.mp3' })], {
      path: 'Other',
    });
    const r = plan({ shows: [show([ep(5), ep(4), ep(3)]), other], count: 2 });
    expect(r.start).toEqual(['Show/5.mp3', 'Other/9.mp3', 'Show/4.mp3', 'Other/8.mp3']);
  });

  it('counts only episodes its server holds, never a trailer or one the feed took back', () => {
    const r = plan({
      shows: [
        show([
          ep(9, { downloaded: false }),
          ep(8, { episode_type: 'trailer' }),
          ep(7, { removed: true }),
          ep(6),
          ep(5),
          ep(4),
        ]),
      ],
      count: 2,
    });
    expect(r.start).toEqual(['Show/6.mp3', 'Show/5.mp3']);
  });

  it('goes on counting one kept here that its server let go, or the feed took back', () => {
    const r = plan({
      shows: [show([ep(5), ep(4, { downloaded: false }), ep(3, { removed: true }), ep(2)])],
      entries: [held(4), held(3)],
      count: 3,
    });
    expect(r).toMatchObject({ start: ['Show/5.mp3'], gone: [] });
  });

  it('gives no finished or declined place to an older episode', () => {
    const r = plan({
      shows: [show([ep(5), ep(4), ep(3), ep(2)])],
      places: { 'Show/5.mp3': 'finished' },
      declined: ['Show/4.mp3'],
      count: 3,
    });
    expect(r.start).toEqual(['Show/3.mp3']);
  });
});

// The finished episode is pruned, so nothing here holds its place, and a server that keeps
// its own newest ones can let the file go as well.
it.each<[string, Partial<PodcastEpisode>]>([
  ['its server still has', {}],
  ['its server let go', { downloaded: false, size: 0 }],
  ['the feed took back', { removed: true }],
])('pulls nothing older in for a finished one, pruned, that %s', (_what, now) => {
  const r = plan({
    shows: [show([ep(5, now), ep(4), ep(3), ep(2)])],
    entries: [held(4), held(3)],
    places: { 'Show/5.mp3': 'finished' },
    count: 3,
  });
  expect(r).toEqual({ status: 'ready', start: [], gone: [] });
});

describe('what is removed', () => {
  const four = [show([ep(5), ep(4), ep(3), ep(2)])];

  it('removes the oldest beyond N once the number shrinks', () => {
    const entries = [held(5), held(4), held(3)];
    expect(plan({ shows: four, entries, count: 1 }).gone).toEqual(['Show/3.mp3', 'Show/4.mp3']);
    expect(plan({ shows: four, entries, count: 3 }).gone).toEqual([]);
  });

  it('keeps an older one until the new episode is on the device', () => {
    const entries = [held(4)];
    const at = (over: Partial<Parameters<typeof plan>[0]>) =>
      plan({ shows: four, entries, count: 1, ...over }).gone;
    // Away from Wi-Fi, starting, on its way, failed: episode 4 stands in for 5.
    expect(at({ network: 'metered' })).toEqual([]);
    expect(at({})).toEqual([]);
    for (const status of ['queued', 'downloading', 'error'] as const) {
      expect(at({ entries: [held(4), held(5, { status })] })).toEqual([]);
    }
    expect(at({ entries: [held(4), held(5)] })).toEqual(['Show/4.mp3']);
  });

  it('lets the newest older ones stand in, one for each still to come', () => {
    const entries = [held(3), held(2), held(4)];
    const r = plan({ shows: [show([ep(6), ep(5), ep(4), ep(3), ep(2)])], entries, count: 2 });
    expect(r).toMatchObject({ start: ['Show/6.mp3', 'Show/5.mp3'], gone: ['Show/2.mp3'] });
  });

  it('keeps older ones while none of the newest it reads is on the server', () => {
    const absent = (n: number) =>
      Array.from({ length: n }, (_, i) =>
        ep(28 - i, { downloaded: false, path: `Show/new-${i}.mp3` }),
      );
    const entries = [held(3), held(2), held(1)];
    const gone = (episodes: PodcastEpisode[]) =>
      plan({ shows: [show(episodes)], entries, count: 2 }).gone;
    expect(gone(absent(LATEST_LISTED))).toEqual(['Show/1.mp3']);
    // One newer one that is there takes a place.
    const five = held(5, { path: 'Show/5.mp3' });
    expect(
      plan({
        shows: [show([...absent(LATEST_LISTED - 1), ep(5)])],
        entries: [five, ...entries],
        count: 2,
      }).gone,
    ).toEqual(['Show/1.mp3', 'Show/2.mp3']);
    // A list that ends before twenty is all the show has: these are not of it any more.
    expect(gone(absent(3))).toEqual(['Show/1.mp3', 'Show/2.mp3', 'Show/3.mp3']);
  });

  it('gives its room up when the new one does not fit, or will not come', () => {
    const entries = [held(4)];
    expect(plan({ shows: four, entries, count: 1, free: 6.4 * GB }).gone).toEqual(['Show/4.mp3']);
    expect(plan({ shows: four, entries, count: 1, declined: ['Show/5.mp3'] }).gone).toEqual([
      'Show/4.mp3',
    ]);
  });

  it('removes a finished one, also among the latest', () => {
    const entries = [held(5), held(4)];
    expect(plan({ shows: four, entries, places: { 'Show/5.mp3': 'finished' } })).toMatchObject({
      start: ['Show/3.mp3'],
      gone: ['Show/5.mp3'],
    });
  });

  it('never removes one in progress, loaded or being transferred', () => {
    const newest = [show([ep(9)])];
    const entries = [held(9), held(4), held(3), held(2, { status: 'downloading' }), held(1)];
    const r = plan({
      shows: newest,
      entries,
      count: 1,
      places: { 'Show/4.mp3': 'started', 'Show/3.mp3': 'finished' },
      loaded: 'Show/3.mp3',
    });
    expect(r.gone).toEqual(['Show/1.mp3']);
  });

  it("never removes the listener's own, or one downloaded when it was started", () => {
    const entries = [
      held(5),
      held(4, { origin: 'listener' }),
      held(3, { origin: undefined }),
      held(2, { origin: 'auto' }),
    ];
    expect(plan({ shows: four, entries, count: 1 }).gone).toEqual([]);
    expect(plan({ shows: [], entries, places: { 'Show/4.mp3': 'finished' } }).gone).toEqual([
      'Show/5.mp3',
    ]);
  });

  it("counts the listener's own among the latest, so nothing older is fetched for it", () => {
    const entries = [held(5, { origin: 'listener' }), held(4)];
    expect(plan({ shows: four, entries, count: 1 })).toMatchObject({
      status: 'ready',
      start: [],
      gone: ['Show/4.mp3'],
    });
  });

  it('removes those of a show no longer followed, and leaves a show it could not read', () => {
    const entries = [held(5), held(4), held(3, {}, 'Gone')];
    expect(plan({ shows: four, entries, count: 1, network: 'metered' }).gone).toEqual([
      'Gone/3.mp3',
      'Show/4.mp3',
    ]);
    expect(plan({ shows: [show(null)], entries, count: 1 }).gone).toEqual(['Gone/3.mp3']);
  });

  it('leaves a server it did not read, though its show and episodes have the same paths', () => {
    const elsewhere = held(3, { connectionId: 'c2' });
    const gone = (connectionIds: string[], shows: FollowedEpisodes[]) => {
      const entries = [held(5), held(3), elsewhere];
      const latest = latestByShow(shows, 1, entries, () => 'new');
      return outdated({
        entries,
        connectionIds: new Set(connectionIds),
        shows: latest,
        slots: [],
        placeOf: () => 'new',
        inUse: () => false,
      }).map((e) => `${e.connectionId}:${e.path}`);
    };
    const mine = show([ep(5), ep(3)]);
    expect(gone(['c1'], [mine])).toEqual(['c1:Show/3.mp3']);
    // Both read, each with its own follow of the show: each keeps its own newest.
    const theirs = show([ep(3)], { connectionId: 'c2' });
    expect(gone(['c1', 'c2'], [mine, theirs])).toEqual(['c1:Show/3.mp3']);
    // Read, and no longer following it.
    expect(gone(['c1', 'c2'], [mine])).toEqual(['c1:Show/3.mp3', 'c2:Show/3.mp3']);
  });

  it('keeps a wanted one whose saved item names no show', () => {
    const bare = held(5);
    bare.manifest.book = { ...bare.manifest.book, episode: undefined };
    expect(plan({ shows: four, entries: [bare], count: 1 })).toMatchObject({ start: [], gone: [] });
  });

  it('takes a waiting or failed one that is no longer wanted off too', () => {
    // Episode 5 is still to come: neither can stand in for it, not being here.
    const entries = [held(3, { status: 'queued' }), held(2, { status: 'error' })];
    expect(plan({ shows: four, entries, count: 1 }).gone).toEqual(['Show/2.mp3', 'Show/3.mp3']);
  });
});
