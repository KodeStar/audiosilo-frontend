import { useMemo } from 'react';

import type { Book } from '@/api/types';
import { contentKey } from '@/lib/content-key';
import { fileName, pathKey } from '@/lib/paths';
import {
  type BookQueue,
  fileOf,
  filesInOrder,
  fileStartsOf,
  hasTiedFiles,
} from '@/playback/book-queue';
import { selectBookKey, usePlayer } from '@/playback/store';

/** One audio file of a book on its whole-book timeline (seconds): where it starts, and its
 * length (0: unknown). `path` is relative to the book's folder (`fileName`), as a `pathKey`. */
type AudioFile = { path: string; start: number; duration: number };

/** A book's audio files as the player lays them out, for a read-along map's times
 * (`mapOnAudio`). `key` is the same for the same files at the same places. */
export type BookAudio = { files: AudioFile[]; key: string };

/** `files` by their library-relative paths. Null for one file or none: with nothing before
 * it, it starts at 0 whatever its length. Null too where files share a start (one of unknown
 * length before the last): whole-book seconds don't say which of them a sentence is in. */
function bookAudio(bookPath: string, files: AudioFile[]): BookAudio | null {
  if (files.length < 2 || hasTiedFiles(files.map((f) => f.start))) return null;
  const folder = pathKey(bookPath);
  const named = files.map((f) => ({ ...f, path: fileName(pathKey(f.path), folder) }));
  return { files: named, key: JSON.stringify(named) };
}

/** The files of a book's item, in play order; null when it lists none (a list row) or one. */
function audioOfBook(bookPath: string, files: Book['files']): BookAudio | null {
  const ordered = filesInOrder(files ?? []);
  const starts = fileStartsOf(ordered);
  return bookAudio(
    bookPath,
    ordered.map(({ path, duration }, i) => ({ path, start: starts[i], duration })),
  );
}

/** The files of a loaded book's queue. */
function audioOfQueue(bookPath: string, libraryId: number, queue: BookQueue): BookAudio | null {
  return bookAudio(
    bookPath,
    queue.tracks.map((t, i) => ({
      path: fileOf({ libraryId, queue }, i) ?? '',
      start: queue.offsets[i],
      duration: t.duration ?? 0,
    })),
  );
}

/**
 * The audio files of the book `ref` on the timeline its narration is played on: the player's
 * queue while the book is loaded (the place followed and a tap's seek are on its starts,
 * which can be older than the server's answer, or a download's), else the files `book` (its
 * item) lists. Null when they place nothing (`bookAudio`), when neither names any, or while
 * not `wanted` (there is no map to place).
 */
export function useBookAudio(
  ref: { connectionId: string; libraryId: number; path: string },
  book: Pick<Book, 'files'> | undefined,
  wanted: boolean,
): BookAudio | null {
  const { connectionId, libraryId, path } = ref;
  const bookKey = contentKey(connectionId, libraryId, path);
  const queue = usePlayer((s) => (selectBookKey(s) === bookKey ? s.nowPlaying?.queue : undefined));
  const files = book?.files;
  return useMemo(
    () =>
      !wanted ? null : queue ? audioOfQueue(path, libraryId, queue) : audioOfBook(path, files),
    [wanted, queue, files, path, libraryId],
  );
}
