import { useBook, useCapability, useReadalongEstimate, useServerInfo } from '@/api/hooks';
import type { Book } from '@/api/types';
import { useDownloadedEbook } from '@/downloads/store';
import { canRead } from '@/reader/can-read';
import { mayMakeFromNarration, mayMakeReadalong } from '@/reader/readalong-gating';
import { type BookReadalongMap, useBookReadalong } from '@/reader/use-book-readalong';
import { useSession } from '@/stores/session';

import type { PlayTarget } from '../use-play-book';
import { textTab } from './companion-model';

/** The companion's Text tab for the playing book (see `useTextTab`): the book's
 * read-along (`useBookReadalong`, but `offline`, which only decides `shown`,
 * and `possible`: the tab opens the book only for a map), and: */
export type TextTabModel = Omit<BookReadalongMap, 'offline' | 'possible'> & {
  /** The tab shows (`textTab`). */
  shown: boolean;
  book: Book | undefined;
  /** Phase 3d: the book has no ebook, and an admin may make its read-along from the
   * narration (the estimate's `from_narration`): the tab offers Make with its own hint. */
  fromNarration: boolean;
};

/**
 * Whether the playing book has a Text tab, and what it holds (Bridge Phase 3c): its
 * read-along map (`useBookReadalong`: the download's copy offline, else the server's, only
 * `ready` ones), for a book that reads (`canRead`: its EPUB, from the server or the
 * download); for an admin who may make one (`mayMakeReadalong`), also the Make offer where
 * there is no map to follow (none yet, or a stale one). Phase 3d: for a loaded book with no
 * ebook (never a podcast episode), an admin whose Bridge makes read-alongs from the narration
 * (`mayMakeFromNarration`) gets the tab once the book's estimate says it would
 * (`from_narration`: the library's switch, which the player never sees); the estimate is
 * asked for nobody else and no other book, and the tab never shows before it answers (no
 * Make that vanishes). Call it inside the book's `ConnectionScope`.
 */
export function useTextTab(target: PlayTarget): TextTabModel {
  const { connectionId, libraryId, path } = target;
  const { data: book } = useBook(libraryId, path, connectionId);
  const ebooks = useCapability('ebooks', connectionId);
  const savedEbook = useDownloadedEbook(connectionId, libraryId, path);
  const readable = canRead(ebooks, book, !!savedEbook);
  const {
    offline,
    possible: _,
    ...readalong
  } = useBookReadalong(target, book, readable, true, {
    reselectOnDownloadChange: true,
  });
  const user = useSession((s) => s.connections.find((c) => c.id === connectionId)?.user);
  const server = useServerInfo(connectionId).data;
  // Never for a podcast episode: the estimate refuses a podcast library (409
  // `not_book_library`), and a failed answer is asked again on every mount.
  const narrationAsked =
    !!book && !book.ebook && !book.episode && mayMakeFromNarration(user, server);
  // Its answer moves only with the library's switch or the Bridge's features: the tab and
  // the chip mount often, so a minute's answer stands (the confirmation reads afresh).
  const estimate = useReadalongEstimate(libraryId, path, connectionId, {
    enabled: narrationAsked,
    staleTime: 60_000,
  });
  const fromNarration = narrationAsked && estimate.data?.from_narration === true;
  const mayMake = (readable || fromNarration) && mayMakeReadalong(user, server);
  const shown = textTab({
    map: readalong.map !== null,
    failed: readalong.failure !== null,
    offline,
    mayMake,
  });
  return { ...readalong, shown, book, fromNarration };
}
