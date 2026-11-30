import type { Book } from '@/api/types';

import vectors from '../../watch-core/Tests/WatchCoreTests/Fixtures/phone-messages.json';
import { BOOK_CHECK_MS, originalQuality, PART_CHECK_MS } from './original-quality';

const path = 'Été';
const parts = [
  { rel_path: path + '/02.mp4', size: 200, duration: 1800, seq: 1, format: 'mp4' },
  { rel_path: path + '/01.M4A', size: 100, duration: 1800, seq: 0, format: 'm4a' },
];
const folder = {
  rel_path: path,
  is_folder: true,
  codec: 'aac',
  files: parts,
  duration: 7200,
  size: 999,
} as Book;
const single = { ...folder, rel_path: 'Été.M4B', is_folder: false, files: [], size: 400 };
function api(book: Book) {
  return {
    item: jest.fn().mockResolvedValue(book),
    streamUrl: jest.fn((_id, file) => 'media/' + file),
    proxyHeadersFor: jest.fn(() => ({ Proxy: 'value' })),
  };
}

it('checks all parts, sums their sizes, and binds the selection to the watch timeline', async () => {
  const client = api(folder);
  const probe = jest.fn().mockResolvedValue(true);
  expect(await originalQuality(client, 3, path, probe)).toEqual({
    bytes: 300,
    renditionBytes: 22_000_000,
    digest: vectors.original_book.original_files_sha256,
  });
  expect(client.streamUrl.mock.calls).toEqual([
    [3, parts[1].rel_path, true],
    [3, parts[0].rel_path, true],
  ]);
  expect(probe.mock.calls).toEqual(
    [parts[1], parts[0]].map((f) => ['media/' + f.rel_path, { Proxy: 'value' }]),
  );
});

it('uses the stored size for a single m4b with embedded chapters', async () => {
  const book = {
    ...single,
    chapters: [
      {
        index: 0,
        title: 'One',
        file_index: 0,
        file_path: single.rel_path,
        start: 0,
        end: 3600,
        book_offset: 0,
      },
    ],
  } as Book;
  expect(await originalQuality(api(book), 3, book.rel_path)).toMatchObject({ bytes: 400 });
});

it('keeps the rendition if one part has another codec or the phone cannot inspect it', async () => {
  const probe = jest.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  expect(await originalQuality(api(folder), 3, path, probe)).toBeNull();
  expect(await originalQuality(api(folder), 3, path)).toBeNull();
});

it.each([
  { ...single, codec: 'mp3' },
  { ...single, codec: undefined },
  { ...single, size: 0 },
  { ...single, rel_path: 'other.mka' },
  { ...single, rel_path: 'other.mp3' },
  { ...single, duration: 0 },
  { ...folder, files: [] },
  { ...folder, files: [parts[0], { ...parts[1], rel_path: 'other.flac' }] },
])('keeps the rendition without complete AAC container and size information', async (book) => {
  const probe = jest.fn().mockResolvedValue(true);
  expect(await originalQuality(api(book), 3, book.rel_path, probe)).toBeNull();
  expect(probe).not.toHaveBeenCalled();
});

it('checks a long book four parts at a time and stops at the first other codec', async () => {
  const many = Array.from({ length: 40 }, (_, i) => ({
    rel_path: `${path}/${String(i).padStart(2, '0')}.m4b`,
    size: 10,
    duration: 60,
    seq: i,
    format: 'm4b',
  }));
  let active = 0;
  let most = 0;
  const probe = jest.fn(async (url: string) => {
    most = Math.max(most, ++active);
    await new Promise((r) => setTimeout(r, 0));
    active--;
    return !url.endsWith('/10.m4b');
  });
  const book = { ...folder, files: many } as Book;
  expect(await originalQuality(api(book), 3, path, probe)).toBeNull();
  expect(most).toBe(4);
  expect(probe.mock.calls.length).toBeLessThan(16);
  probe.mockImplementation(async () => true);
  expect(await originalQuality(api(book), 3, path, probe)).toMatchObject({ bytes: 400 });
});

describe('time limits', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('counts a part whose check takes too long as not AAC', async () => {
    const probe = jest.fn((url: string) =>
      url.endsWith('01.M4A') ? new Promise<boolean>(() => {}) : Promise.resolve(true),
    );
    const result = originalQuality(api(folder), 3, path, probe);
    await jest.advanceTimersByTimeAsync(PART_CHECK_MS);
    await expect(result).resolves.toBeNull();
  });

  it('offers nothing once the whole book takes too long', async () => {
    const client = api(folder);
    let signal: AbortSignal | undefined;
    client.item.mockImplementation((_id, _path, s: AbortSignal) => {
      signal = s;
      return new Promise(() => {});
    });
    const result = originalQuality(client, 3, path, jest.fn());
    await jest.advanceTimersByTimeAsync(BOOK_CHECK_MS);
    await expect(result).resolves.toBeNull();
    // The item read is dropped too.
    expect(signal?.aborted).toBe(true);
  });

  it('stops at once, with the parts left unchecked, when the caller aborts', async () => {
    const many = Array.from({ length: 12 }, (_, i) => ({
      ...parts[0],
      rel_path: `${path}/${String(i).padStart(2, '0')}.m4b`,
      seq: i,
    }));
    const probe = jest.fn(() => new Promise<boolean>(() => {}));
    const stop = new AbortController();
    const result = originalQuality(
      api({ ...folder, files: many } as Book),
      3,
      path,
      probe,
      stop.signal,
    );
    await jest.advanceTimersByTimeAsync(0);
    expect(probe).toHaveBeenCalledTimes(4);
    stop.abort();
    await expect(result).resolves.toBeNull();
    await jest.advanceTimersByTimeAsync(BOOK_CHECK_MS);
    expect(probe).toHaveBeenCalledTimes(4);
  });
});
