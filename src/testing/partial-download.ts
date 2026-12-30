import type { Book, ChaptersResponse } from '@/api/types';
import type { DownloadEntry } from '@/downloads/types';
import type { BookRef } from '@/playback/types';

/** A three-file book and downloads of its first files, for the store's partial-download tests (D3). */
export const ref: BookRef = { connectionId: 'c1', libraryId: 2, path: 'B' };
export const FILES = [
  { rel_path: 'B/1.mp3', seq: 0, duration: 100, format: 'mp3', size: 1 },
  { rel_path: 'B/2.mp3', seq: 1, duration: 60, format: 'mp3', size: 1 },
  { rel_path: 'B/3.mp3', seq: 2, duration: 600, format: 'mp3', size: 1 },
];
export const book = {
  id: 1,
  library_id: 2,
  rel_path: 'B',
  is_folder: true,
  title: 'B',
  author: 'Author',
  series: '',
  series_index: 0,
  narrator: '',
  duration: 760,
  format: 'mp3',
  size: 0,
} satisfies Partial<Book> as Book;
const chaptersOf = (files: typeof FILES): ChaptersResponse => ({
  library_id: 2,
  path: 'B',
  duration: files.reduce((sum, f) => sum + f.duration, 0),
  is_folder: true,
  files,
  chapters: [],
});
/** The server's chapters of the whole book. */
export const served = chaptersOf(FILES);

/** A download of the first `count` files, made when the book had no more. */
export function download(
  count: number,
  end: { endsBefore?: string; bookDuration?: number } = {},
): DownloadEntry {
  const files = FILES.slice(0, count);
  return {
    connectionId: 'c1',
    libraryId: 2,
    path: 'B',
    title: 'B',
    status: 'downloaded',
    progress: 1,
    bytes: 0,
    totalBytes: 0,
    manifest: {
      book: { ...book, duration: chaptersOf(files).duration },
      chapters: chaptersOf(files),
      files: files.map((f) => ({ relPath: f.rel_path, localUri: `file:///d/${f.rel_path}` })),
      coverUri: null,
      savedAt: '2026-01-01T00:00:00.000Z',
      ...end,
    },
  };
}
/** The first two files of the book, known to end before its third. */
export const short = () => download(2, { endsBefore: 'B/3.mp3', bookDuration: 760 });
