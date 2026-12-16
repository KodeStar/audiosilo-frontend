import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { qk, useCapability, useReadalong, useServerReadingProgress } from '@/api/hooks';
import { useCid } from '@/api/provider';
import type { Book, Chapter, ReadingProgress } from '@/api/types';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { describePlace, MOVE_THRESHOLD_S } from '@/playback/place-reconcile';
import { type PlacedProgress, serverRowOf } from '@/playback/progress-sync';
import { canRead } from '@/reader/can-read';
import { readalongReady } from '@/reader/readalong-gating';
import { timeAtCfi } from '@/reader/readalong-map';
import { onReadingSaved } from '@/reader/reading-progress';
import { tabularNums } from '@/theme/tabular-nums';

// "Listen from where you read" (v2.8.0 B3b, decisions 11 to 17): the book page offers to play
// from the sentence the listener's reading place is at (another device's, an e-reader's
// through KOReader sync, or this one's), read through the book's read-along map. Client-only:
// the server's reading row and the map, nothing new on the wire. It only ever offers; nothing
// moves by itself, and the listening place is never touched until a press plays there.

type Target = { connectionId: string; libraryId: number; path: string };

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

const timeOf = (iso: string | undefined): number => {
  const ms = iso ? Date.parse(iso) : NaN;
  return Number.isNaN(ms) ? 0 : ms;
};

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
    ...(reading.source === 'koreader' ? { source: reading.source } : {}),
    key: `${reading.device_id}|${reading.updated_at}`,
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

/**
 * The book page's reading offer, or null. Asks nothing until the map-free gates hold: the
 * server serves maps and the book's is ready and readable (`readalongReady`), no Track W
 * offer is showing (`otherOffer`: its line wins), the book is not playing (playing makes
 * listening the newer) and not finished. Then the server's reading row (small, 30 s fresh,
 * and kept current by this device's own reader saves); the map (`useReadalong`, once per
 * map) only once `readingAhead` holds.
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
  const asked = ready && !otherOffer && !playing && !listening?.finished;
  const reading = useServerReadingProgress(libraryId, path, connectionId, asked).data;
  // A save of this device's reader answers with the server's row: that is the row now.
  useEffect(
    () =>
      onReadingSaved((heard) => {
        if (heard.connectionId !== cid || heard.libraryId !== libraryId || heard.path !== path)
          return;
        qc.setQueryData(qk.readingProgress(cid, libraryId, path), heard.saved.reading_progress);
      }),
    [qc, cid, libraryId, path],
  );
  const ahead = asked && readingAhead({ reading, listening, duration });
  const map = useReadalong(
    libraryId,
    path,
    { enabled: ahead, generatedAt: book?.readalong?.generated_at ?? '' },
    connectionId,
  ).data;
  if (!ahead || !reading) return null;
  const time = map ? timeAtCfi(map, reading.cfi) : undefined;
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
    <View testID="listen-from-reading" className="flex-row flex-wrap items-center gap-x-2 gap-y-1">
      <Text variant="muted" style={tabularNums}>
        {label}
      </Text>
      <Button
        variant="link"
        size="sm"
        title={t('book.readingOffer.listen')}
        accessibilityLabel={t('book.readingOffer.listenLabel', { place })}
        onPress={play}
      />
    </View>
  );
}
