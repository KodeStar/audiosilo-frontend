import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useIsFocused } from 'expo-router';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { create } from 'zustand';

import { qk, useCapability, useReadalong, useServerReadingProgress } from '@/api/hooks';
import { useCid } from '@/api/provider';
import { onReconnect } from '@/api/reachability';
import type { Book, Chapter, ReadingProgress } from '@/api/types';
import { useDownloadedReadalong } from '@/downloads/store';
import { contentKey, isKeyOf } from '@/lib/content-key';
import { describePlace, MOVE_THRESHOLD_S, timeOf } from '@/playback/place-reconcile';
import {
  getDeviceId,
  knownSkew,
  type PlacedProgress,
  placeKey,
  serverTimeOf,
} from '@/playback/progress-sync';
import { canRead } from '@/reader/can-read';
import { readalongReady } from '@/reader/readalong-gating';
import { timeAtCfi } from '@/reader/readalong-map';
import { onReadingSaved } from '@/reader/reading-progress';
import { downloadedReadalongQuery, readalongSource } from '@/reader/use-book-readalong';
import { onConnectionRemoved } from '@/stores/session';

import { OfferLine, type Target } from './listening-offer';

// "Listen from where you read" (v2.8.0 B3b, decisions 11 to 17): the book page offers to play
// from the sentence the listener's reading place is at (another device's, an e-reader's
// through KOReader sync, or this one's), read through the book's read-along map. Client-only:
// the server's reading row and the map, nothing new on the wire. It only ever offers; nothing
// moves by itself, and the listening place is never touched until a press plays there.

/** The reading row's fields the offer reads. */
type Reading = Pick<ReadingProgress, 'cfi' | 'updated_at' | 'device_id' | 'device_name' | 'source'>;

/** Where the listener is: the place Resume plays from (the player's while this book is
 * loaded), when that place was written by this device's clock (ms; 0: no readable stamp),
 * and whether the book is finished. Null: never started. */
export type ListeningSide = { position: number; savedAt: number; finished: boolean } | null;

/** What reads the two sides' stamps on one clock, this device's: its id, and how far the
 * server's clock is ahead of it (ms, `knownSkew`). */
export type DeviceClock = { deviceId: string; skewMs: number };

/** "Listen from there": the reading place's narration time, and who read there. */
export type ReadingOffer = {
  /** Whole-book seconds: the start of the sentence the reading place is at. */
  position: number;
  /** "" when the server has no name for the device. */
  deviceName: string;
  /** `'koreader'`: an e-reader's place, through KOReader sync. */
  source?: 'koreader';
  /** This device's own reader saved the place. */
  here: boolean;
  /** The reading row's `device_id|updated_at`: pressed once, the line goes. */
  key: string;
};

/** A device's stamp further ahead of the server's clock than this is replaced by the
 * server's own time (`plausibleUpdatedAt`, audiosilo-server `internal/catalog`). */
const SERVER_RESTAMP_MS = 5 * 60_000;

/**
 * When a reading row was saved, by this device's clock (ms; 0: no readable stamp), from whose
 * clock stamped it (a listening row is always the server's; a reading row is not):
 * - a KOReader push: the server's clock;
 * - this device's own save: this device's, so as it stands, unless this clock is so far ahead
 *   that the server put its own time on it;
 * - another device's save: a clock nothing here knows. It agrees with this device's or with
 *   the server's (whichever of the two is right), so the later of those readings: a row taken
 *   as too new only offers, one taken as too old hides the offer. Pure.
 */
export function readingSavedAt(
  reading: Pick<Reading, 'updated_at' | 'device_id' | 'source'>,
  { deviceId, skewMs }: DeviceClock,
): number {
  const asServer = serverTimeOf(reading.updated_at, skewMs) || 0;
  if (reading.source === 'koreader') return asServer;
  const asDevice = timeOf(reading.updated_at);
  if (reading.device_id === deviceId && skewMs >= -SERVER_RESTAMP_MS) return asDevice;
  return Math.max(asDevice, asServer);
}

/**
 * The map-free half of the gate (decision 17): a reading row, written after the listening
 * place (or no listening place), and the book not finished. Only then is the map worth
 * asking for. No test on the row's `progression` against the share of the audio heard: pages
 * and audio do not line up (front and back matter, a recording of part of the book), so a
 * place further on in the narration can read as behind; the map's time is the test. Pure.
 */
export function readingNewer({
  reading,
  listening,
  clock,
}: {
  reading: Reading | null | undefined;
  listening: ListeningSide;
  clock: DeviceClock;
}): boolean {
  if (!reading) return false;
  if (!listening) return true;
  if (listening.finished) return false;
  return !listening.savedAt || readingSavedAt(reading, clock) > listening.savedAt;
}

/**
 * The offer (decision 15), or null: `readingNewer`, and the narration's time at the reading
 * place (`time`, `timeAtCfi` over the map; undefined for no map, a stale one, or a place
 * before its first sentence) more than `MOVE_THRESHOLD_S` past the listening place. Never an
 * offer to move back, nor within 30 s. Pure.
 */
export function listenFromReadingOffer({
  reading,
  listening,
  clock,
  time,
}: {
  reading: Reading | null | undefined;
  listening: ListeningSide;
  clock: DeviceClock;
  time: number | undefined;
}): ReadingOffer | null {
  if (!reading || !readingNewer({ reading, listening, clock })) return null;
  if (time === undefined || !(time > (listening?.position ?? 0) + MOVE_THRESHOLD_S)) return null;
  return {
    position: time,
    deviceName: reading.device_name ?? '',
    source: reading.source,
    here: reading.device_id === clock.deviceId,
    key: placeKey(reading),
  };
}

/**
 * The listening side of the offer, from the place Resume plays from. Its stamp by this
 * device's clock: the place is this device's own record (its clock), with the server's row
 * beside it when there is one, or that row itself (it has a version), which the server's
 * clock stamped; the newer of the two. A record read from this device alone (its server not
 * reached) may be a server's row kept for a download, which it no longer says: the earlier of
 * the two readings (as `mirrorIsNewest`), since one taken as too new hides the offer. Pure.
 */
export function listeningSideOf(
  progress: PlacedProgress | null | undefined,
  here: number | undefined,
  skewMs: number,
): ListeningSide {
  if (!progress) {
    return here !== undefined && here > 0 ? { position: here, savedAt: 0, finished: false } : null;
  }
  const row = progress.server ?? (progress.version > 0 ? progress : undefined);
  const own = progress === row ? 0 : timeOf(progress.updated_at) - (row ? 0 : Math.max(0, skewMs));
  const savedAt = Math.max(own, row ? serverTimeOf(row.updated_at, skewMs) || 0 : 0);
  return { position: here ?? progress.position, savedAt, finished: progress.finished };
}

/** What a book's read-along map said, kept after the map itself is let go: the narration
 * time of the reading place last put on it (`timeAtCfi`'s answer; undefined: before the
 * first sentence), or that it could not be read, and until when it is not asked for again
 * (ms). `generatedAt` names the map. */
type MapNote = { generatedAt: string } & (
  { cfi: string; time: number | undefined } | { retryAt: number }
);

/** The last `MapNote` of each book, by `contentKey`: the book page visited again asks for no
 * map while the same reading place stands, nor for one that just failed. One per book, so a
 * book read page after page pushes out no other's. Memory only. */
const useMapNotes = create<{ notes: ReadonlyMap<string, MapNote> }>()(() => ({
  notes: new Map(),
}));
/** How many books' notes are kept (the one noted longest ago goes first). */
const MAP_NOTES_MAX = 64;
/** How long a map that could not be read is left alone (up to 16 MiB a try), unless its
 * server was down and answers again. */
const MAP_RETRY_MS = 10 * 60_000;
/** How long the query cache holds the map once its place is read: long enough for a press
 * that opens the reader or the companion's Text tab, which keep the map they show
 * themselves. */
const MAP_CACHE_MS = 30_000;

onConnectionRemoved((id) =>
  useMapNotes.setState(({ notes }) => ({
    notes: new Map([...notes].filter(([key]) => !isKeyOf(key, id))),
  })),
);
// A server that was down answers again: a map that failed meanwhile said nothing of itself, so
// it is asked for again now, by the page still open too (with the failure noted nothing
// observes its query, so the provider's refetch on reconnect passes it by).
onReconnect((id) =>
  useMapNotes.setState(({ notes }) => ({
    notes: new Map([...notes].filter(([key, note]) => !('retryAt' in note && isKeyOf(key, id)))),
  })),
);

function noteMap(bookKey: string, note: MapNote): void {
  useMapNotes.setState(({ notes }) => {
    const others = [...notes].filter(([key]) => key !== bookKey);
    return { notes: new Map([...others, [bookKey, note] as const].slice(-MAP_NOTES_MAX)) };
  });
}

/**
 * The narration's time at the reading place `cfi` (undefined: not known, or before the first
 * sentence), off the book's read-along map, asked only while `wanted` and only for a place
 * no `MapNote` answers. The map is the download's copy while it is that same map, else the
 * server's (the reader's rule, `readalongSource`; a copy that can't be read gives way to the
 * server's). Once the place is read the query cache lets the map go (`subscribed`,
 * `MAP_CACHE_MS`).
 */
function useTimeAtReading({
  target: { connectionId, libraryId, path },
  book,
  readable,
  serves,
  cfi,
  wanted,
}: {
  target: Target;
  book: Pick<Book, 'ebook' | 'readalong'> | undefined;
  readable: boolean;
  serves: boolean | undefined;
  cfi: string | undefined;
  wanted: boolean;
}): number | undefined {
  const bookKey = contentKey(connectionId, libraryId, path);
  const generatedAt = book?.readalong?.generated_at ?? '';
  const [openedAt] = useState(() => Date.now());
  const latest = useMapNotes((s) => s.notes.get(bookKey));
  const note = latest?.generatedAt === generatedAt ? latest : undefined;
  const placed = note && 'cfi' in note && note.cfi === cfi ? note : undefined;
  const failed = !!note && 'retryAt' in note && openedAt < note.retryAt;
  const asking = wanted && cfi !== undefined && !placed && !failed;

  const copy = useDownloadedReadalong(connectionId, libraryId, path);
  const source = readalongSource({ serves, book, readable, kept: copy });
  const local = useQuery({
    ...downloadedReadalongQuery({ connectionId, libraryId, path }, copy),
    enabled: asking && source === 'local',
    subscribed: asking,
    gcTime: MAP_CACHE_MS,
  });
  const fromServer = source === 'server' || local.isError || local.data === null;
  const server = useReadalong(
    libraryId,
    path,
    { enabled: asking && fromServer, generatedAt, subscribed: asking, gcTime: MAP_CACHE_MS },
    connectionId,
  );
  const map = fromServer ? server.data : local.data;
  const failedAt =
    fromServer && server.isError && !server.isFetching ? server.errorUpdatedAt : null;
  // Nothing is asking once this is noted.
  useEffect(() => {
    if (!asking) return;
    if (map) {
      noteMap(bookKey, { generatedAt, cfi, time: timeAtCfi(map, cfi) });
    } else if (failedAt !== null) {
      noteMap(bookKey, { generatedAt, retryAt: Math.max(failedAt, openedAt) + MAP_RETRY_MS });
    }
  }, [asking, map, failedAt, bookKey, generatedAt, cfi, openedAt]);
  return placed?.time;
}

/** This device's id and its server's clock skew, read again whenever `when` changes (a
 * reading or listening row answered: the answer, or a sync since, may have measured the
 * skew); null until known, and while `when` is null. */
function useDeviceClock(connectionId: string, when: string | null): DeviceClock | null {
  const [clock, setClock] = useState<(DeviceClock & { connectionId: string }) | null>(null);
  useEffect(() => {
    if (when === null) return;
    let live = true;
    void Promise.all([getDeviceId(), knownSkew(connectionId)])
      .then(([deviceId, skewMs]) => live && setClock({ connectionId, deviceId, skewMs }))
      // No device id to be had: no offer (as `useListeningOffer`).
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [connectionId, when]);
  return when !== null && clock?.connectionId === connectionId ? clock : null;
}

/**
 * The book page's reading offer, or null. Asks nothing until the map-free gates hold: the
 * place Resume plays from is known (`progress` undefined: still on its way, or its read
 * failed; null: none), the server serves maps and the book's is ready and readable
 * (`readalongReady`), no Track W offer is showing or may still come (`otherOffer`: its line
 * wins), the book is not playing (playing makes listening the newer) and not finished. Then
 * the server's reading row (the Read button's query: small, 30 s fresh, and kept current by
 * this device's own reader saves); the map only once `readingNewer` holds on one clock
 * (`useDeviceClock`), once per place (`useTimeAtReading`), and only while the page's screen is
 * focused: it stays mounted under the reader, where every page read is a new place, and the
 * map let go between two of them would be read again for each.
 */
export function useListenFromReading({
  target,
  book,
  progress,
  here,
  playing,
  otherOffer,
}: {
  target: Target;
  book: Pick<Book, 'ebook' | 'readalong'> | undefined;
  progress: PlacedProgress | null | undefined;
  here: number | undefined;
  playing: boolean;
  otherOffer: boolean;
}): ReadingOffer | null {
  const { connectionId, libraryId, path } = target;
  const qc = useQueryClient();
  const cid = useCid(connectionId);
  const focused = useIsFocused();
  const readalong = useCapability('readalong', connectionId);
  const ebooks = useCapability('ebooks', connectionId);
  const readable = canRead(ebooks, book);
  const ready = readalongReady(readalong, book, readable);
  const asked = progress !== undefined && ready && !otherOffer && !playing && !progress?.finished;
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
  const clock = useDeviceClock(
    cid,
    asked && reading ? `${placeKey(reading)}|${progress?.updated_at}|${progress?.version}` : null,
  );
  const listening = listeningSideOf(progress, here, clock?.skewMs ?? 0);
  const newer = clock !== null && readingNewer({ reading, listening, clock });
  const time = useTimeAtReading({
    target: { connectionId: cid, libraryId, path },
    book,
    readable,
    serves: readalong,
    cfi: reading?.cfi,
    wanted: newer && focused,
  });
  return newer ? listenFromReadingOffer({ reading, listening, clock, time }) : null;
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
      : offer.here
        ? t('book.readingOffer.here', { place })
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
