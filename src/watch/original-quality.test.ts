import type { Book } from '@/api/types';

import vectors from '../../watch-core/Tests/WatchCoreTests/Fixtures/phone-messages.json';
import { originalQuality } from './original-quality';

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
