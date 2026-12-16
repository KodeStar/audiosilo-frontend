import { useCapability } from '@/api/hooks';
import type { Book, Chapter, Progress } from '@/api/types';
import type { PlacedProgress } from '@/playback/progress-sync';

import { ListenFromReadingLine, useListenFromReading } from './listen-from-reading';
import { ListeningOfferLine, useListeningOffer } from './listening-offer';

type Target = { connectionId: string; libraryId: number; path: string };

/**
 * The book page's one place offer under its actions: another device's listening place (Track
 * W's `ListeningOfferLine`, Sync v2) when there is one, else a reading place further on
 * ("Listen from where you read", `ListenFromReadingLine`, v2.8.0 B3b). Track W's wins: while
 * it offers (answered or not), the reading offer asks nothing. Either press plays from the
 * place through `onPlay`; nothing moves by itself.
 */
export function PlaceOfferLine({
  target,
  book,
  progress,
  row,
  here,
  playing,
  duration,
  chapters,
  onPlay,
}: {
  target: Target;
  book: Pick<Book, 'ebook' | 'readalong'> | undefined;
  /** The place Resume plays from (`useBookProgress`). */
  progress: PlacedProgress | null | undefined;
  /** The server's own row of it (`serverRowOf`). */
  row: Progress | null | undefined;
  /** Where a press on the primary plays from. */
  here: number | undefined;
  /** The book is loaded and playing. */
  playing: boolean;
  duration: number;
  chapters: Pick<Chapter, 'book_offset' | 'title'>[];
  onPlay: (position: number) => void;
}) {
  // A Sync v2 offer: only a server with `listening_sync` keeps the other place.
  const synced = useCapability('listening_sync', target.connectionId) === true;
  const listeningOffer = useListeningOffer(target, synced ? row : null, here);
  const readingOffer = useListenFromReading({
    target,
    book,
    progress,
    here,
    duration,
    playing,
    otherOffer: !!listeningOffer,
  });
  if (listeningOffer && row) {
    return (
      <ListeningOfferLine
        target={target}
        row={row}
        offer={listeningOffer}
        chapters={chapters}
        onPlay={onPlay}
      />
    );
  }
  return readingOffer ? (
    <ListenFromReadingLine offer={readingOffer} chapters={chapters} onPlay={onPlay} />
  ) : null;
}
