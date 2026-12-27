import { notifyManager, type Query, replaceEqualDeep } from '@tanstack/react-query';
import { useMemo, useSyncExternalStore } from 'react';

import type { SourcedProgress } from '@/api/hooks';
import { queryClient } from '@/api/provider';
import type { ChaptersResponse } from '@/api/types';
import { contentKey } from '@/lib/content-key';

import { type PlacedProgress, savedTimeline } from './progress-sync';

type Row = SourcedProgress & PlacedProgress;
type Timeline = Pick<ChaptersResponse, 'duration' | 'files'>;

/** The timelines of the books whose chapters the query cache has held while a list is on
 * screen, by content key. One whose chapters left the cache keeps its timeline, so a percent
 * never changes back by itself. Replaced, never changed in place (`placedRows`). */
let known: ReadonlyMap<string, Timeline> = new Map();
const listeners = new Set<() => void>();
let stop: (() => void) | undefined;

/** The timeline a cached query holds, when it is a book's chapters (`qk.chapters`). */
function timelineIn(query: Query): [string, Timeline] | null {
  const [name, cid, libraryId, path] = query.queryKey;
  const data = query.state.data as ChaptersResponse | undefined;
  if (name !== 'chapters' || !data) return null;
  const { duration, files } = data;
  return [contentKey(cid as string, libraryId as number, path as string), { duration, files }];
}

const cached = () =>
  new Map(
    queryClient
      .getQueryCache()
      .getAll()
      .map(timelineIn)
      .filter((entry) => entry !== null),
  );

function subscribe(notify: () => void) {
  listeners.add(notify);
  if (listeners.size === 1) {
    known = cached();
    stop = queryClient.getQueryCache().subscribe((e) => {
      if (e.type !== 'added' && !(e.type === 'updated' && e.action.type === 'success')) return;
      const entry = timelineIn(e.query);
      if (!entry) return;
      known = new Map(known).set(...entry);
      for (const listener of listeners) listener();
    });
  }
  return () => {
    listeners.delete(notify);
    if (listeners.size > 0) return;
    stop?.();
    known = new Map();
  };
}

/** A row's place and length as Home's Now card and the player read them (`savedTimeline`). */
function onTimeline(row: Row, timelines: ReadonlyMap<string, Timeline>): Row {
  if (row.finished) return row;
  const timeline = timelines.get(contentKey(row.connectionId, row.library_id, row.path));
  if (!timeline) return row;
  const { position, total } = savedTimeline(row, timeline);
  return position === row.position && total === row.duration
    ? row
    : { ...row, position, duration: total };
}

/** `rows` as a store React can follow: read again only when a timeline came in, and the same
 * array (and rows) while nothing in it changed. */
function placedRows(rows: readonly Row[]) {
  let last: ReadonlyMap<string, Timeline> | null = null;
  let value = rows;
  return {
    // Batched as React Query's own hooks are, so a chapters write made while another component
    // renders never updates this one mid-render.
    follow: (notify: () => void) => subscribe(notifyManager.batchCalls(notify)),
    read: () => {
      const timelines = listeners.size > 0 ? known : cached();
      if (timelines !== last) {
        last = timelines;
        value = replaceEqualDeep(
          value,
          rows.map((row) => onTimeline(row, timelines)),
        );
      }
      return value;
    },
  };
}

/**
 * The listed places, each on its book's own timeline once the cache holds the book's chapters
 * (never asked for from here): a server's row can carry another length than its chapters add up
 * to, and a place saved in a download's order counts on its files, so a list said 55% beside
 * the Now card's 54%. The one place every list of saved places goes through
 * (`useAllProgressAll`), so they all say the same. A row nothing changed keeps its identity.
 */
export function useOnSavedTimelines(rows: readonly Row[]): readonly Row[] {
  const { follow, read } = useMemo(() => placedRows(rows), [rows]);
  return useSyncExternalStore(follow, read, read);
}
