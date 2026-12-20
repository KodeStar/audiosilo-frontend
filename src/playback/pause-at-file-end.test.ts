import { Platform } from 'react-native';

import type { Book, ChaptersResponse } from '@/api/types';
import { END_STEPS, type EndStep, FakeAudio } from '@/testing/fake-audio';

// fe#681: a pause that lands just as a file ends, through the real store and the real web
// engine over a fake `<audio>`. The element has ended by then, so a pause does nothing to it:
// the engine has to wait by what was asked for, and the store to save the boundary.

jest.mock('./service', () => jest.requireActual('./service.web'));
const mockSaveProgress = jest.fn(async (..._args: unknown[]) => {});
jest.mock('./progress-sync', () => ({
  saveProgress: (...args: unknown[]) => mockSaveProgress(...args),
  writeMirror: jest.fn(async () => {}),
  flushQueue: jest.fn(async () => {}),
  flushConnection: jest.fn(async () => {}),
  getDeviceId: jest.fn(async () => 'dev-1'),
  loadInitialProgress: jest.fn(async () => ({ kind: 'empty' })),
  readMirror: jest.fn(async () => null),
}));
jest.mock('@/api/provider', () => ({
  queryClient: {
    invalidateQueries: jest.fn(),
    setQueryData: jest.fn(),
    setQueryDefaults: jest.fn(),
    fetchQuery: jest.fn(async () => ({})),
    getQueryData: jest.fn((k: readonly unknown[]) =>
      k?.[0] === 'server' ? { capabilities: {} } : undefined,
    ),
    cancelQueries: jest.fn(async () => {}),
  },
}));
jest.mock('@/lib/network', () => ({ canAutoDownload: jest.fn(async () => false) }));
const mockClient = {
  coverUrl: (lib: number, path: string) => `https://s/cover/${lib}/${path}`,
  streamUrl: (lib: number, path: string) => `https://s/stream/${lib}/${path}`,
  authHeaders: () => ({}),
  addHistory: jest.fn(async () => {}),
};
jest.mock('@/api/connection-clients', () => ({
  resolveClient: () => mockClient,
  sessionReady: jest.fn(() => true),
}));
jest.mock('@/api/live-client', () => ({ liveClient: () => mockClient }));

/* eslint-disable import/first */
import { useSleepTimer } from './sleep-timer';
import { pausedSincePlay, usePlayer } from './store';
/* eslint-enable import/first */

const FILES = ['A/01.mp3', 'A/02.mp3'];
const book: Book = {
  id: 1,
  library_id: 2,
  rel_path: 'A',
  is_folder: true,
  title: 'A',
  author: 'Author',
  series: '',
  series_index: 0,
  narrator: '',
  duration: 1200,
  format: 'mp3',
  size: 0,
};
const files: ChaptersResponse = {
  library_id: 2,
  path: 'A',
  duration: 1200,
  is_folder: true,
  files: FILES.map((rel_path, seq) => ({ rel_path, seq, duration: 600, format: 'mp3', size: 1 })),
  chapters: [],
};

const realAudio = (globalThis as { Audio?: unknown }).Audio;
const os = Platform.OS;
// The store keeps one engine, and it one element, for every test here.
beforeAll(() => {
  (globalThis as { Audio?: unknown }).Audio = FakeAudio;
  Platform.OS = 'web';
});
afterEach(async () => {
  useSleepTimer.getState().cancel();
  await usePlayer.getState().stop();
});
afterAll(() => {
  (globalThis as { Audio?: unknown }).Audio = realAudio;
  Platform.OS = os;
});

async function flush() {
  for (let i = 0; i < 40; i++) await Promise.resolve();
}
const el = () => FakeAudio.all[FakeAudio.all.length - 1];
const playing = () => el().src.replace('https://s/stream/2/', '');
const state = () => usePlayer.getState().snapshot;
const saves = () => mockSaveProgress.mock.calls.map((c) => c[1] as Record<string, unknown>);

/** The book plays in file `index`, a second from its end. */
async function playNearEndOf(index: number) {
  await usePlayer.getState().playBook('c1', 2, book, files, index * 600 + 590);
  el().emit('loadedmetadata');
  el().emit('playing');
  el().currentTime = 599;
  el().emit('timeupdate');
  await flush();
  expect(state()).toMatchObject({ state: 'playing', trackIndex: index });
  mockSaveProgress.mockClear();
}

/** The file plays out, `press` made at `step` of its end. */
async function endWith(step: EndStep, press: () => unknown) {
  el().currentTime = 600;
  await el().reachEndWith(step, press);
  el().emit('loadedmetadata');
  await flush();
}

const PAUSES: [string, () => unknown][] = [
  ['the Pause button', () => usePlayer.getState().toggle()],
  ['the sleep timer', () => useSleepTimer.getState().fire()],
];

describe.each(PAUSES)('%s as a file ends', (_name, press) => {
  it.each(END_STEPS)(
    "at the '%s': the next file waits, the boundary saved unfinished",
    async (step) => {
      await playNearEndOf(0);
      useSleepTimer.getState().startDuration(30);
      const plays = el().plays;
      await endWith(step, press);
      expect(playing()).toBe(FILES[1]);
      expect(el().paused).toBe(true);
      expect(el().plays).toBe(plays);
      expect(state()).toMatchObject({ state: 'paused', trackIndex: 1, position: 0 });
      expect(saves().at(-1)).toMatchObject({ position: 600, finished: false });
      expect(saves().some((s) => s.finished)).toBe(false);
      // Play goes on from there.
      await usePlayer.getState().toggle();
      el().emit('playing');
      expect(el().plays).toBe(plays + 1);
      expect(state()).toMatchObject({ state: 'playing', trackIndex: 1 });
      expect(pausedSincePlay()).toBe(false);
    },
  );

  it("at the last file's end: the book is finished, and told as paused", async () => {
    await playNearEndOf(1);
    useSleepTimer.getState().startDuration(30);
    await endWith('timeupdate', press);
    expect(state().state).toBe('ended');
    expect(saves().at(-1)).toMatchObject({ finished: true });
    // What keeps the next book from starting by itself (`startBookEndWatch`).
    expect(pausedSincePlay()).toBe(true);
  });
});

it('with no pause it plays on into the next file, and ends as played out', async () => {
  await playNearEndOf(0);
  await endWith('ended', () => {});
  el().emit('playing');
  expect(playing()).toBe(FILES[1]);
  expect(state()).toMatchObject({ state: 'playing', trackIndex: 1 });
  await endWith('ended', () => {});
  expect(state().state).toBe('ended');
  expect(pausedSincePlay()).toBe(false);
});
