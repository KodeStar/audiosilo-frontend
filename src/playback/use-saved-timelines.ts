import { notifyManager, type Query, replaceEqualDeep } from '@tanstack/react-query';
import { useMemo, useSyncExternalStore } from 'react';

import { queryClient } from '@/api/provider';
import type { ChaptersResponse } from '@/api/types';
import { isPartChapters } from '@/downloads/kept-offline';
import { contentKey } from '@/lib/content-key';
import { useOutOfReach } from '@/lib/server-away';

import { type PlacedProgress, savedTimeline } from './progress-sync';

type Row = PlacedProgress & { connectionId: string };
/** `part`: a download's, that ends before its book does (`isPartChapters`). */
type Timeline = Pick<ChaptersResponse, 'duration' | 'files'> & { part: boolean };

/** The timelines of the books whose chapters the query cache has held while a list is on
 * screen, by content key, read once for every list. One whose chapters left the cache keeps its
 * timeline, so a percent never changes back by itself. Replaced, never changed in place
 * (`placedRows`). Null: to be read (`timelines`). */
let known: ReadonlyMap<string, Timeline> | null = null;
const listeners = new Set<() => void>();
let stop: (() => void) | undefined;

/** The timeline a cached query holds, when it is a book's chapters (`qk.chapters`). */
function timelineIn(query: Query): [string, Timeline] | null {
  const [name, cid, libraryId, path] = query.queryKey;
  const data = query.state.data as ChaptersResponse | undefined;
  if (name !== 'chapters' || !data) return null;
  const { duration, files } = data;
  return [
    contentKey(cid as string, libraryId as number, path as string),
    { duration, files, part: isPartChapters(data) },
  ];
}

const cached = () =>
  new Map(
    queryClient
      .getQueryCache()
      .getAll()
      .map(timelineIn)
      .filter((entry) => entry !== null),
  );

const timelines = () => (known ??= cached());

/** Whether `timeline` is news: chapters read again unchanged are the same objects. */
function note(key: string, timeline: Timeline): boolean {
  const had = timelines().get(key);
  if (had && had.files === timeline.files && had.duration === timeline.duration) return false;
  known = new Map(timelines()).set(key, timeline);
  return true;
}

// Batched as React Query's own hooks are, so a chapters write made while another component
// renders never updates a list mid-render.
const tell = notifyManager.batchCalls(() => {
  for (const listener of listeners) listener();
});

/** One function for every list and render, so a list whose rows change stays subscribed and
 * the timelines stand. */
function subscribe(notify: () => void) {
  listeners.add(notify);
  if (listeners.size === 1) {
    // What was read before any list followed the cache can be older.
    cached().forEach((timeline, key) => note(key, timeline));
    stop = queryClient.getQueryCache().subscribe((e) => {
      if (e.type !== 'added' && !(e.type === 'updated' && e.action.type === 'success')) return;
      const entry = timelineIn(e.query);
      if (entry && note(...entry)) tell();
    });
  }
  return () => {
    listeners.delete(notify);
    if (listeners.size > 0) return;
    stop?.();
    known = null;
  };
}

/** A row's place and length as Home's Now card and the player read them (`savedTimeline`): on a
 * download's part of its book only while its server is `outOfReach`, as they do. */
function onTimeline<R extends Row>(
  row: R,
  on: ReadonlyMap<string, Timeline>,
  outOfReach: (cid: string) => boolean,
): R {
  if (row.finished) return row;
  const timeline = on.get(contentKey(row.connectionId, row.library_id, row.path));
  if (!timeline || (timeline.part && !outOfReach(row.connectionId))) return row;
  const { position, total } = savedTimeline(row, timeline);
  return position === row.position && total === row.duration
    ? row
    : { ...row, position, duration: total };
}

/** `rows` as a snapshot React can follow: read again only when a timeline came in, and the same
 * array (and rows) while nothing in it changed. */
function placedRows<R extends Row>(rows: readonly R[], outOfReach: (cid: string) => boolean) {
  let last: ReadonlyMap<string, Timeline> | null = null;
  let value = rows;
  return () => {
    const now = timelines();
    if (now !== last) {
      last = now;
      value = replaceEqualDeep(
        value,
        rows.map((row) => onTimeline(row, now, outOfReach)),
      );
    }
    return value;
  };
}

/**
 * The listed places, each on its book's own timeline once the cache holds the book's chapters
 * (never asked for from here): a server's row can carry another length than its chapters add up
 * to, and a place saved in a download's order counts on its files, so a list said 55% beside
 * the Now card's 54%. The one place every list of saved places (`useAllProgressAll`) and every
 * tile's own (`useSavedProgress`) goes through, so they all say the same. A row nothing changed keeps its identity.
 */
export function useOnSavedTimelines<R extends Row>(rows: readonly R[]): readonly R[] {
  const outOfReach = useOutOfReach();
  const read = useMemo(() => placedRows(rows, outOfReach), [rows, outOfReach]);
  return useSyncExternalStore(subscribe, read, read);
}
