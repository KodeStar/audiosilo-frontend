import { useState } from 'react';

import { useCapability } from '@/api/hooks';
import type { Book, Chapter } from '@/api/types';
import { type PlacedProgress, serverRowOf } from '@/playback/progress-sync';

import { ListenFromReadingLine, useListenFromReading } from './listen-from-reading';
import { ListeningOfferLine, type Target, useListeningOffer } from './listening-offer';

/**
 * The book page's one place offer under its actions: another device's listening place (Track
 * W's `ListeningOfferLine`, Sync v2) when there is one, else a reading place further on
 * ("Listen from where you read", `ListenFromReadingLine`, v2.8.0 B3b). Track W's wins: while
 * it offers (answered or not) or may still offer (this device's id and mirror still being
 * read), the reading offer asks for nothing of its own (the Read button reads the same row).
 * Either press plays from the place through `onPlay`; nothing moves by itself. A pressed
 * offer's key is held here, for the page's life: its line unmounts while the book plays or the
 * other line shows, and an offer that comes back unchanged (its row not read again yet) stays
 * answered.
 */
export function PlaceOfferLine({
  target,
  book,
  progress,
  here,
  playing,
  chapters,
  onPlay,
}: {
  target: Target;
  book: Pick<Book, 'ebook' | 'readalong'> | undefined;
  /** The place Resume plays from (`useBookProgress`): undefined until it is known (still on
   * its way, or its read failed), null for none. */
  progress: PlacedProgress | null | undefined;
  /** Where a press on the primary plays from. */
  here: number | undefined;
  /** The book is loaded and playing. */
  playing: boolean;
  chapters: Pick<Chapter, 'book_offset' | 'title'>[];
  onPlay: (position: number) => void;
}) {
  // A Sync v2 offer: only a server with `listening_sync` keeps the other place.
  const synced = useCapability('listening_sync', target.connectionId) === true;
  const row = progress && serverRowOf(progress);
  const listeningOffer = useListeningOffer(target, synced ? row : null, here);
  const readingOffer = useListenFromReading({
    target,
    book,
    progress,
    here,
    playing,
    // An offer, or one not known yet (`undefined`).
    otherOffer: listeningOffer !== null,
  });
  const [pressed, setPressed] = useState<readonly string[]>([]);
  const playFrom = (key: string) => (position: number) => {
    setPressed((keys) => (keys.includes(key) ? keys : [...keys, key]));
    onPlay(position);
  };
  if (listeningOffer && row) {
    return pressed.includes(listeningOffer.key) ? null : (
      <ListeningOfferLine
        target={target}
        row={row}
        offer={listeningOffer}
        chapters={chapters}
        onPlay={playFrom(listeningOffer.key)}
      />
    );
  }
  return readingOffer && !pressed.includes(readingOffer.key) ? (
    <ListenFromReadingLine
      offer={readingOffer}
      chapters={chapters}
      onPlay={playFrom(readingOffer.key)}
    />
  ) : null;
}
