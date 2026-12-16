import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { qk, useCapability, useReadalong, useServerReadingProgress } from '@/api/hooks';
import { useCid } from '@/api/provider';
import type { Book, Chapter, ReadingProgress } from '@/api/types';
import { describePlace, MOVE_THRESHOLD_S, timeOf } from '@/playback/place-reconcile';
import { type PlacedProgress, placeKey, serverRowOf } from '@/playback/progress-sync';
import { canRead } from '@/reader/can-read';
import { readalongReady } from '@/reader/readalong-gating';
import { timeAtCfi } from '@/reader/readalong-map';
import { onReadingSaved } from '@/reader/reading-progress';

import { OfferLine, type Target } from './listening-offer';

// "Listen from where you read" (v2.8.0 B3b, decisions 11 to 17): the book page offers to play
// from the sentence the listener's reading place is at (another device's, an e-reader's
// through KOReader sync, or this one's), read through the book's read-along map. Client-only:
// the server's reading row and the map, nothing new on the wire. It only ever offers; nothing
// moves by itself, and the listening place is never touched until a press plays there.

/** The reading row's fields the offer reads. */
type Reading = Pick<
  ReadingProgress,
  'cfi' | 'progression' | 'updated_at' | 'device_id' | 'device_name' | 'source'
>;

/** Where the listener is: the place Resume plays from (the player's while this book is
 * loaded), when that place was written, and whether the book is finished. Null: never
 * started. */
export type ListeningSide = { position: number; updatedAt?: string; finished: boolean } | null;

/** "Listen from there": the reading place's narration time, and who read there. */
export type ReadingOffer = {
  /** Whole-book seconds: the start of the sentence the reading place is at. */
  position: number;
  /** "" when the server has no name for the device. */
  deviceName: string;
  /** `'koreader'`: an e-reader's place, through KOReader sync. */
  source?: 'koreader';
  /** The reading row's `device_id|updated_at`: pressed once, the line goes. */
  key: string;
};

/** How far behind the reading place's progression the listening place may be and still be
 * worth fetching the map for (a progression is pages, a share of time is audio: they differ). */
const PROGRESSION_SLACK = 0.05;

/**
 * The map-free half of the gate (decision 17): a reading row, written after the listening
 * place (or no listening place), the book not finished, and the reading place's progression
 * not clearly behind where the listener is (`position / duration`, less
 * `PROGRESSION_SLACK`). Only then is the map worth asking for. Pure.
 */
export function readingAhead({
  reading,
  listening,
  duration,
}: {
  reading: Reading | null | undefined;
  listening: ListeningSide;
  duration: number;
}): boolean {
  if (!reading) return false;
  if (!listening) return true;
  if (listening.finished) return false;
  if (listening.updatedAt && timeOf(reading.updated_at) <= timeOf(listening.updatedAt)) {
    return false;
  }
  return (
    !(duration > 0) || reading.progression >= listening.position / duration - PROGRESSION_SLACK
  );
}

/**
 * The offer (decision 15), or null: `readingAhead`, and the narration's time at the reading
 * place (`time`, `timeAtCfi` over the map; undefined for no map, a stale one, or a place
 * before its first sentence) more than `MOVE_THRESHOLD_S` past the listening place. Never an
 * offer to move back, nor within 30 s. Pure.
 */
export function listenFromReadingOffer({
  reading,
  listening,
  duration,
  time,
}: {
  reading: Reading | null | undefined;
  listening: ListeningSide;
  duration: number;
  time: number | undefined;
}): ReadingOffer | null {
  if (!reading || !readingAhead({ reading, listening, duration })) return null;
  if (time === undefined || !(time > (listening?.position ?? 0) + MOVE_THRESHOLD_S)) return null;
  return {
    position: time,
    deviceName: reading.device_name ?? '',
    source: reading.source,
    key: placeKey(reading),
  };
}

/** The newer of the place's own stamp and its server row's (the place may be this device's
 * record with the row beside it). */
function listeningOf(progress: PlacedProgress | null | undefined, here: number | undefined) {
  if (!progress) return here !== undefined && here > 0 ? { position: here, finished: false } : null;
  const row = serverRowOf(progress);
  const updatedAt =
    timeOf(row.updated_at) > timeOf(progress.updated_at) ? row.updated_at : progress.updated_at;
  return { position: here ?? progress.position, updatedAt, finished: progress.finished };
}

/** How many `placedTimes` are kept (the oldest goes first). */
const PLACED_TIMES_MAX = 64;

/** `timeAtCfi`'s answers, by connection, book, map (`generated_at`) and reading place: a
 * place already placed needs no map again (the book page visited later, its map collected
 * meanwhile, while the same reading row stands). */
const placedTimes = new Map<string, number | undefined>();

/** A place's narration time already found (undefined: before the first sentence), or null
 * when it was not placed yet. */
function placedTime(key: string | null): number | undefined | null {
  return key !== null && placedTimes.has(key) ? placedTimes.get(key) : null;
}

/** `timeAtCfi` of `cfi` on `map`, kept under `key` (`placedTimes`). */
function placeOnMap(key: string, map: Parameters<typeof timeAtCfi>[0], cfi: string) {
  const time = timeAtCfi(map, cfi);
  placedTimes.delete(key);
  placedTimes.set(key, time);
  for (const old of placedTimes.keys()) {
    if (placedTimes.size <= PLACED_TIMES_MAX) break;
    placedTimes.delete(old);
  }
  return time;
}

/**
 * The book page's reading offer, or null. Asks nothing until the map-free gates hold: the
 * place Resume plays from is known (`progress` undefined: still on its way, or its read
 * failed; null: none), the server serves maps and the book's is ready and readable
 * (`readalongReady`), no Track W offer is showing or may still come (`otherOffer`: its line
 * wins), the book is not playing (playing makes listening the newer) and not finished. Then
 * the server's reading row (small, 30 s fresh, and kept current by this device's own reader
 * saves); the map (`useReadalong`) only once `readingAhead` holds and that place was not
 * placed on that map before (`placedTimes`).
 */
export function useListenFromReading({
  target,
  book,
  progress,
  here,
  duration,
  playing,
  otherOffer,
}: {
  target: Target;
  book: Pick<Book, 'ebook' | 'readalong'> | undefined;
  progress: PlacedProgress | null | undefined;
  here: number | undefined;
  duration: number;
  playing: boolean;
  otherOffer: boolean;
}): ReadingOffer | null {
  const { connectionId, libraryId, path } = target;
  const qc = useQueryClient();
  const cid = useCid(connectionId);
  const readalong = useCapability('readalong', connectionId);
  const ebooks = useCapability('ebooks', connectionId);
  const ready = readalongReady(readalong, book, canRead(ebooks, book));
  const listening = listeningOf(progress, here);
  const asked = progress !== undefined && ready && !otherOffer && !playing && !listening?.finished;
  const reading = useServerReadingProgress(libraryId, path, connectionId, asked).data;
  // A save of this device's reader answers with the server's row: that is the row now. A read
  // of the row already on its way may hold an older one, so it is cancelled first (its answer
  // would land after this and replace it).
  useEffect(
    () =>
      onReadingSaved((heard) => {
        if (heard.connectionId !== cid || heard.libraryId !== libraryId || heard.path !== path)
          return;
        const queryKey = qk.readingProgress(cid, libraryId, path);
        void qc
          .cancelQueries({ queryKey, exact: true })
          .then(() => qc.setQueryData(queryKey, heard.saved.reading_progress));
      }),
    [qc, cid, libraryId, path],
  );
  const ahead = asked && readingAhead({ reading, listening, duration });
  const generatedAt = book?.readalong?.generated_at ?? '';
  const cfi = reading?.cfi;
  const timeKey = cfi ? `${cid}|${libraryId}|${path}|${generatedAt}|${cfi}` : null;
  // A render read held on purpose (CONVENTIONS, "Cache reads at render"): the React Compiler
  // reads it again only for a new `timeKey`, so a place placed in this page's life stays
  // `null` here and its map, already in the cache, still answers below; it is a later page
  // for the same place that needs no map.
  const placed = placedTime(timeKey);
  const map = useReadalong(
    libraryId,
    path,
    { enabled: ahead && placed === null, generatedAt },
    connectionId,
  ).data;
  // Once per map and place, and only while it may be offered: not on every render of the
  // book page, nor while it plays with the map and the row still cached.
  const usable = ahead ? map : undefined;
  const time = useMemo(() => {
    if (placed !== null) return placed;
    return usable && timeKey && cfi ? placeOnMap(timeKey, usable, cfi) : undefined;
  }, [placed, usable, timeKey, cfi]);
  if (!ahead) return null;
  return listenFromReadingOffer({ reading, listening, duration, time });
}

/**
 * The book page's line under its actions when the listener read further than they listened:
 * "Your e-reader (Kobo Clara) is further: Chapter 12, 4:10 · Listen from there". The press
 * plays from that sentence (`onPlay`), which makes listening the newer, so the offer closes;
 * the line goes at once.
 */
export function ListenFromReadingLine({
  offer,
  chapters,
  onPlay,
}: {
  offer: ReadingOffer;
  chapters: Pick<Chapter, 'book_offset' | 'title'>[];
  onPlay: (position: number) => void;
}) {
  const { t } = useTranslation();
  const [answered, setAnswered] = useState<string | null>(null);
  if (answered === offer.key) return null;
  const place = describePlace(chapters, offer.position, { bare: true });
  const device = offer.deviceName;
  const label =
    offer.source === 'koreader'
      ? device
        ? t('book.readingOffer.ereader', { device, place })
        : t('book.readingOffer.ereaderUnnamed', { place })
      : device
        ? t('book.readingOffer.device', { device, place })
        : t('book.readingOffer.unknown', { place });
  const play = () => {
    setAnswered(offer.key);
    onPlay(offer.position);
  };
  return (
    <OfferLine
      testID="listen-from-reading"
      label={label}
      action={t('book.readingOffer.listen')}
      actionLabel={t('book.readingOffer.listenLabel', { place })}
      onPress={play}
    />
  );
}
