import {
  bytesToGo,
  downloadedPaths,
  entryBytes,
  episodeShowTitle,
  groupByServer,
  isEpisodeEntry,
  orphanDownloads,
  splitDownloads,
  growingBytes,
  grownSince,
  heldByKey,
  storageBar,
  unsupportedReason,
  visibleDownloads,
} from './downloads-view';
import type { DownloadEntry, DownloadStatus } from './types';

const GB = 1024 ** 3;
const MB = 1024 ** 2;

function entry(
  path: string,
  status: DownloadStatus,
  p: Partial<DownloadEntry> & { savedAt?: string } = {},
): DownloadEntry {
  return {
    connectionId: 'a',
    libraryId: 1,
    path,
    title: path,
    status,
    progress: 0,
    bytes: 0,
    totalBytes: 0,
    ...p,
    manifest: {
      book: {} as DownloadEntry['manifest']['book'],
      chapters: null,
      files: [],
      coverUri: null,
      savedAt: p.savedAt ?? '2026-10-01T00:00:00Z',
    },
  };
}

describe('entryBytes / bytesToGo', () => {
  it('counts a finished download at its full size', () => {
    expect(entryBytes(entry('x', 'downloaded', { bytes: 90, totalBytes: 100 }))).toBe(100);
    expect(entryBytes(entry('x', 'downloaded', { bytes: 90, totalBytes: 0 }))).toBe(90);
    expect(entryBytes(entry('x', 'downloading', { bytes: 40, totalBytes: 100 }))).toBe(40);
  });
  it('knows what is left only with a total', () => {
    expect(bytesToGo({ bytes: 40, totalBytes: 100 })).toBe(60);
    expect(bytesToGo({ bytes: 40, totalBytes: 0 })).toBeNull();
  });
});

describe('splitDownloads', () => {
  it('puts running first, then waiting by age, then failed; ready newest first', () => {
    const { active, ready } = splitDownloads([
      entry('failed', 'error'),
      entry('q2', 'queued', { savedAt: '2026-10-03T00:00:00Z' }),
      entry('q1', 'queued', { savedAt: '2026-10-02T00:00:00Z' }),
      entry('run', 'downloading'),
      entry('old', 'downloaded', { savedAt: '2026-09-01T00:00:00Z' }),
      entry('new', 'downloaded', { savedAt: '2026-10-05T00:00:00Z' }),
    ]);
    expect(active.map((e) => e.path)).toEqual(['run', 'q1', 'q2', 'failed']);
    expect(ready.map((e) => e.path)).toEqual(['new', 'old']);
  });
});

it('lists the waiting downloads in the order they go: whose they are, then age, the book started last first', () => {
  const waiting = (path: string, origin: DownloadEntry['origin'], day: number) =>
    entry(path, 'queued', { origin, savedAt: `2026-10-0${day}T00:00:00Z` });
  const { active } = splitDownloads([
    waiting('episode', 'episodes', 1),
    waiting('ahead', 'keep-ahead', 2),
    waiting('mine', undefined, 3),
    waiting('mine too', 'listener', 4),
    waiting('started', 'auto', 5),
    waiting('started last', 'auto', 6),
  ]);
  expect(active.map((e) => e.path)).toEqual([
    'started last',
    'started',
    'mine',
    'mine too',
    'ahead',
    'episode',
  ]);
});

describe('visibleDownloads', () => {
  it("splits only the given connections' (the person listening's) downloads", () => {
    const entries = {
      mine: entry('mine', 'downloaded', { connectionId: 'a' }),
      running: entry('running', 'downloading', { connectionId: 'a' }),
      theirs: entry('theirs', 'downloaded', { connectionId: 'b' }),
    };
    const { active, ready } = visibleDownloads(entries, ['a']);
    expect(active.map((e) => e.path)).toEqual(['running']);
    expect(ready.map((e) => e.path)).toEqual(['mine']);
    expect(visibleDownloads(entries, [])).toEqual({ active: [], ready: [] });
  });
});

describe('groupByServer', () => {
  it('groups in server order with their sizes, unknown servers last', () => {
    const groups = groupByServer(
      [
        entry('gone', 'downloaded', { connectionId: 'zzz', totalBytes: 5 }),
        entry('b1', 'downloaded', { connectionId: 'b', totalBytes: 10 }),
        entry('a1', 'downloaded', { totalBytes: 1 }),
        entry('a2', 'downloaded', { totalBytes: 2 }),
      ],
      [
        { id: 'a', name: 'Home' },
        { id: 'b', name: "Maya's Shelf" },
      ],
    );
    expect(groups.map((g) => [g.name, g.bytes, g.entries.length])).toEqual([
      ['Home', 3, 2],
      ["Maya's Shelf", 10, 1],
      ['', 5, 1],
    ]);
  });
});

describe('storageBar', () => {
  const g = (connectionId: string, bytes: number) => ({ connectionId, name: connectionId, bytes });

  it('gives each server a colour in order, pink last, and shows other apps on a device', () => {
    const bar = storageBar(
      [g('a', 2 * GB), g('b', GB)],
      { scope: 'device', capacity: 128 * GB, free: 100 * GB },
      null,
    );
    expect(bar.used).toBe(3 * GB);
    expect(bar.scale).toBe(128 * GB);
    expect(bar.segments).toEqual([
      { kind: 'server', connectionId: 'a', name: 'a', bytes: 2 * GB, colour: 2 },
      { kind: 'server', connectionId: 'b', name: 'b', bytes: GB, colour: 3 },
      { kind: 'other-apps', bytes: 25 * GB },
    ]);
  });

  it('never claims to know other apps in a browser', () => {
    const bar = storageBar(
      [g('a', GB)],
      { scope: 'browser', capacity: 60 * GB, free: 50 * GB },
      null,
    );
    expect(bar.segments.map((s) => s.kind)).toEqual(['server']);
    expect(bar.scale).toBe(60 * GB);
  });

  it('folds a sixth server and on into one segment', () => {
    const bar = storageBar(
      ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id) => g(id, 1)),
      null,
      null,
    );
    expect(bar.segments.slice(5)).toEqual([{ kind: 'more-servers', count: 2, bytes: 2 }]);
    // Five colours, pink (chart-1) only for the fifth server.
    expect(bar.segments.slice(0, 5).map((s) => (s.kind === 'server' ? s.colour : 0))).toEqual([
      2, 3, 4, 5, 1,
    ]);
    expect(bar.scale).toBe(7);
  });

  // PLAYER-05: the figure grows while a download runs, not only once it lands.
  it('counts what the downloads under way have written', () => {
    expect(storageBar([g('a', 10 * MB)], null, 12 * MB, 5 * MB).used).toBe(15 * MB);
    // A measure read mid-download that already holds those bytes is not counted twice.
    expect(storageBar([g('a', 10 * MB)], null, 18 * MB, 5 * MB).used).toBe(18 * MB);
    // A measure above the list (covers, another person's books) grows by what was written
    // since it was read.
    expect(storageBar([g('a', 10 * MB)], null, 900 * MB, 5 * MB, 3 * MB).used).toBe(903 * MB);
    // No measure: another person's running download is not counted on this person's list.
    expect(storageBar([g('a', 10 * MB)], null, null, 5 * MB, 30 * MB).used).toBe(15 * MB);
  });

  // `free` is as old as the measure: what was written since is ours, never taken off the
  // other apps' share (it would shrink while a download runs and come back as it lands).
  it("keeps other apps' share while a download grows", () => {
    const disk = { scope: 'device' as const, capacity: 128 * GB, free: 100 * GB };
    const other = (grown: number) =>
      storageBar([g('a', 2 * GB)], disk, 3 * GB, 0, grown).segments.find(
        (s) => s.kind === 'other-apps',
      )?.bytes;
    expect(other(0)).toBe(25 * GB);
    expect(other(GB)).toBe(25 * GB);
    expect(storageBar([g('a', 2 * GB)], disk, 3 * GB, 0, GB).used).toBe(4 * GB);
  });

  it('prefers the measured total, and skips empty servers', () => {
    const bar = storageBar([g('a', 10), g('b', 0)], null, 25);
    expect(bar.used).toBe(25);
    expect(bar.segments).toHaveLength(1);
  });
});

describe('unsupportedReason', () => {
  it('names the most fundamental cause', () => {
    expect(unsupportedReason({ secure: false, caches: false })).toBe('insecure');
    expect(unsupportedReason({ secure: true, caches: false })).toBe('no-cache');
    expect(unsupportedReason({ secure: true, caches: true })).toBe('no-worker');
    // fe#600: the browser has no worker or refused it (a private window).
    expect(unsupportedReason({ secure: true, caches: true, blocked: true })).toBe('blocked');
    expect(unsupportedReason({ secure: true, caches: false, blocked: true })).toBe('no-cache');
  });
});

describe('webUnsupportedReason', () => {
  const g = globalThis as Record<string, unknown>;
  const nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const hadCaches = 'caches' in g;
  afterEach(() => {
    if (nav) Object.defineProperty(globalThis, 'navigator', nav);
    if (!hadCaches) delete g.caches;
  });

  // Read as the engine's check reads it: a worker in control still serves, so a failed
  // registration is not why its check failed.
  it('says blocked for a failed registration only with no worker in control', () => {
    g.caches = {};
    const reasonWith = (controller: object | null) => {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { serviceWorker: { controller } },
      });
      let reason = '';
      jest.isolateModules(() => {
        /* eslint-disable @typescript-eslint/no-require-imports */
        (
          require('@/lib/sw-registration') as typeof import('@/lib/sw-registration')
        ).noteSwRegistrationFailed();
        reason = (
          require('./downloads-view') as typeof import('./downloads-view')
        ).webUnsupportedReason();
        /* eslint-enable @typescript-eslint/no-require-imports */
      });
      return reason;
    };
    expect(reasonWith(null)).toBe('blocked');
    expect(reasonWith({})).toBe('no-worker');
  });
});

describe('downloadedPaths', () => {
  it("lists one library's downloaded books, unmoved by a running download's progress", () => {
    const entries = {
      x: entry('B', 'downloaded'),
      y: entry('A', 'downloaded'),
      z: entry('C', 'downloading', { progress: 0.4 }),
      w: entry('D', 'downloaded', { libraryId: 2 }),
      v: entry('E', 'downloaded', { connectionId: 'b' }),
    };
    expect(downloadedPaths(entries, 'a', 1)).toBe('A\nB');
    const ticked = { ...entries, z: entry('C', 'downloading', { progress: 0.5 }) };
    expect(downloadedPaths(ticked, 'a', 1)).toBe(downloadedPaths(entries, 'a', 1));
  });
});

describe('orphanDownloads', () => {
  const e = (connectionId: string, savedAt: string) =>
    ({
      connectionId,
      libraryId: 1,
      path: savedAt,
      status: 'downloaded',
      manifest: { savedAt },
    }) as unknown as DownloadEntry;

  it("lists the entries of connections the session doesn't hold, newest first, once it was read", () => {
    const entries = { a: e('a.1', '1'), b: e('gone.2', '2'), c: e('gone.3', '3') };
    expect(orphanDownloads(entries, ['a.1'], true).map((x) => x.connectionId)).toEqual([
      'gone.3',
      'gone.2',
    ]);
    expect(orphanDownloads(entries, ['a.1'], false)).toEqual([]);
  });
});

// fe#166: episodes have their own section, under their show's name.
describe('episode downloads', () => {
  const withBook = (book: object, showTitle?: string): DownloadEntry => {
    const e = entry('Show/Monday.mp3', 'downloaded');
    return {
      ...e,
      manifest: {
        ...e.manifest,
        book: book as DownloadEntry['manifest']['book'],
        ...(showTitle ? { showTitle } : {}),
      },
    };
  };

  it('tells an episode from a book', () => {
    expect(isEpisodeEntry(withBook({ episode: { show_path: 'Show' } }))).toBe(true);
    expect(isEpisodeEntry(withBook({}))).toBe(false);
  });

  it("names the show by the title kept with it, else its folder's name", () => {
    expect(episodeShowTitle(withBook({ episode: { show_path: 'Pods/Daily' } }, 'The Daily'))).toBe(
      'The Daily',
    );
    expect(episodeShowTitle(withBook({ episode: { show_path: 'Pods/Daily' } }))).toBe('Daily');
  });
});

describe('growingBytes', () => {
  const entry = (connectionId: string, status: DownloadEntry['status'], bytes: number, kept = 0) =>
    ({
      connectionId,
      status,
      bytes,
      manifest: { files: kept ? [{ relPath: 'a.mp3', localUri: 'file:///a', bytes: kept }] : [] },
    }) as unknown as DownloadEntry;

  it("sums the listener's running downloads, in whole megabytes", () => {
    const entries = {
      a: entry('c1', 'downloading', 3 * MB + 500),
      b: entry('c1', 'queued', 0),
      c: entry('c1', 'error', MB),
      d: entry('c1', 'downloaded', 40 * MB),
      e: entry('c2', 'downloading', 9 * MB),
    };
    expect(growingBytes(entries, ['c1'])).toBe(3 * MB);
    expect(growingBytes(entries, [])).toBe(0);
  });

  // fe#358: a failed download keeps the files it finished; they stay in the figure (the part
  // it was writing when it failed does not).
  it('keeps the files a failed or waiting download finished', () => {
    const entries = {
      a: entry('c1', 'error', 7 * MB, 5 * MB),
      b: entry('c1', 'queued', 0, 2 * MB),
      // A retry under way: its own count, or the kept files while it is below them.
      c: entry('c1', 'downloading', MB, 4 * MB),
    };
    expect(growingBytes(entries, ['c1'])).toBe(11 * MB);
  });
});

describe('grownSince', () => {
  const kept = (e: DownloadEntry, bytes: number): DownloadEntry => ({
    ...e,
    manifest: { ...e.manifest, files: [{ relPath: 'a.mp3', localUri: 'file:///a', bytes }] },
  });

  it("counts each download's own growth since the measure, every person's", () => {
    const before = {
      a: entry('a', 'downloading', { bytes: 10 * MB }),
      b: entry('b', 'downloaded', { bytes: 40 * MB, totalBytes: 40 * MB }),
      c: entry('c', 'downloading', { connectionId: 'other', bytes: 5 * MB }),
    };
    const held = heldByKey(before);
    expect(grownSince(before, held)).toBe(0);
    const after = {
      ...before,
      a: entry('a', 'downloading', { bytes: 30 * MB + 500 }),
      c: entry('c', 'downloading', { connectionId: 'other', bytes: 7 * MB }),
      // Began after the measure: all of it.
      d: entry('d', 'downloading', { bytes: 3 * MB }),
    };
    expect(grownSince(after, held)).toBe(25 * MB);
  });

  it('keeps what a download added once it lands, until the measure is read again', () => {
    const held = heldByKey({ a: entry('a', 'downloading', { bytes: 10 * MB }) });
    const landed = { a: entry('a', 'downloaded', { bytes: 50 * MB, totalBytes: 50 * MB }) };
    expect(grownSince(landed, held)).toBe(40 * MB);
    expect(grownSince(landed, heldByKey(landed))).toBe(0);
  });

  // The files a failed attempt finished stay on the device, so the measure holds them: a
  // retry counts from 0 and passes them at once, which is no growth.
  it('counts a retry only past the files its failed attempt kept', () => {
    const failed = kept(entry('a', 'error', { bytes: 310 * MB }), 300 * MB);
    const held = heldByKey({ a: failed });
    const queued = kept(entry('a', 'queued'), 300 * MB);
    expect(grownSince({ a: queued }, held)).toBe(0);
    const passing = kept(entry('a', 'downloading', { bytes: 300 * MB }), 300 * MB);
    expect(grownSince({ a: passing }, held)).toBe(0);
    // A measure read while it waited to run again holds the kept files too.
    expect(grownSince({ a: passing }, heldByKey({ a: queued }))).toBe(0);
    const further = kept(entry('a', 'downloading', { bytes: 350 * MB }), 300 * MB);
    expect(grownSince({ a: further }, held)).toBe(40 * MB);
  });

  it('counts nothing for a download that went', () => {
    const held = heldByKey({ a: entry('a', 'downloading', { bytes: 10 * MB }) });
    expect(grownSince({}, held)).toBe(0);
  });
});
