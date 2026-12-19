import { hashKey, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { apiErrorKind } from '@/api/client';
import { CapabilityError, myPodcastsQuery, qk, useFollowPodcastByUrl } from '@/api/hooks';
import { useOptionalApi } from '@/api/provider';
import type { MyPodcasts, OpmlImportRow, PodcastRequest } from '@/api/types';
import { toast } from '@/components/ui/toast';
import { FOLLOW_REQUEST_POLL_MS } from '@/lib/podcast-requests';
import { noteRequestFeeds } from '@/lib/request-feeds';
import { onForeground } from '@/lib/when-active';
import { mayActFor } from '@/stores/profiles';

import {
  canRetryImportRow,
  followByUrlErrorKey,
  OPML_MAX_BYTES,
  rememberEnded,
} from './find-shows-model';
import { opmlText, outlineEntries, rowFeedUrl } from './opml-feeds';
import type { PickedOpml } from './opml-pick';
import { isQueuedRow, OpmlWaves, type WaveState } from './opml-waves';

/** A row the listener followed again by its address (its Try again): on its way, or what
 * the follow answered, which stands over the waves' answer for that row. */
type RowRetry = { kind: 'busy' } | { kind: 'answered'; row: OpmlImportRow };

/** The rows with each one followed again by hand in its answer's place. */
export function withRetries(
  rows: readonly OpmlImportRow[],
  retries: Readonly<Record<number, RowRetry>>,
): OpmlImportRow[] {
  return rows.map((r) => {
    const retry = retries[r.outline_index];
    return retry?.kind === 'answered' ? retry.row : r;
  });
}

/** An import the page could not start: the file is over the limit, or could not be
 * read. */
export type OpmlLocalProblem = 'tooLarge' | 'unreadable';

const NO_ENDED: ReadonlyMap<number, PodcastRequest> = new Map();

/** The page's import (`useOpmlImport`). */
export type OpmlImport = ReturnType<typeof useOpmlImport>;

/**
 * One OPML import on the Find shows page (Bridge Phase 2d-2): the wave controller
 * (`OpmlWaves`) for a picked list, living as long as the page (the bytes are kept in
 * memory here only). It reads the follow requests through the shared cache entry (so the
 * Shows mode's notice moves too), pauses in the background, checks `mayActFor` before
 * each upload, and reads the library's shows again after each wave. A file over 1 MiB is
 * refused here, before any upload. A retryable failed or cancelled row has its own Try again
 * (`retryRow`): a single follow by the address the list holds at that place
 * (`rowFeedUrl`), which the server always tries again (a wave never does: it answers a
 * feed that failed within the hour `recently_failed`).
 */
export function useOpmlImport(connectionId: string, libraryId: number) {
  const { t } = useTranslation();
  const client = useOptionalApi(connectionId);
  const qc = useQueryClient();
  // The stable call alone: the mutation's result changes identity with its state.
  const { mutateAsync: followByUrl } = useFollowPodcastByUrl(connectionId);
  const [state, setState] = useState<WaveState | null>(null);
  /** The list's feed addresses and names by `outline_index`, once its bytes are read. */
  const [outline, setOutline] = useState<ReturnType<typeof outlineEntries> | null>(null);
  const feeds = outline?.feeds ?? null;
  const titles = outline?.titles ?? null;
  // The rows followed again by hand, with the list they belong to (`list`, one more for
  // each new list or none): a follow answered after another list was picked must not land
  // on that list's row at the same place.
  const [retryState, setRetryState] = useState<{
    list: number;
    rows: Record<number, RowRetry>;
  }>({ list: 0, rows: {} });
  const { list, rows: retries } = retryState;
  const currentList = useRef(list);
  useEffect(() => {
    currentList.current = list;
  }, [list]);
  // The rows whose Try again is on its way (`<list>:<index>`), read at the press: a second
  // tap before the busy state renders sends nothing.
  const retrying = useRef(new Set<string>());
  const [problem, setProblem] = useState<OpmlLocalProblem | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  // The follow requests seen ended while an import is the page's, by id (fe#126), whichever
  // section shows: a row whose request the list no longer holds (dismissed in the requests
  // list, or on another device) stays as it ended (`withEndedRequests`), never queued again.
  // Read off the shared cache entry, so it asks nothing and renders nothing until one ends.
  const [ended, setEnded] = useState(NO_ENDED);
  const importing = state !== null;
  useEffect(() => {
    if (!importing) return;
    const hash = hashKey(qk.myPodcasts(connectionId));
    return qc.getQueryCache().subscribe((e) => {
      if (e.query.queryHash !== hash) return;
      const requests = (e.query.state.data as MyPodcasts | undefined)?.requests;
      if (requests) setEnded((seen) => rememberEnded(seen, requests));
    });
  }, [importing, qc, connectionId]);
  // The feed each row's request is for, so Shows being added keeps one row for a feed that
  // was followed by its address too (`requestsByFeed`).
  const rows = state?.rows;
  useEffect(() => {
    if (!rows || !feeds) return;
    const made = rows.flatMap((r) => {
      const feedUrl = r.request_id === null ? null : rowFeedUrl(feeds, r);
      return feedUrl === null ? [] : [{ id: r.request_id!, feedUrl }];
    });
    noteRequestFeeds(connectionId, made);
  }, [rows, feeds, connectionId]);
  const waves = useRef<OpmlWaves | null>(null);
  const drop = useCallback(() => {
    waves.current?.dispose();
    waves.current = null;
  }, []);

  useEffect(() => {
    const stopWatching = onForeground(
      () => waves.current?.resume(),
      () => waves.current?.pause(),
    );
    return () => {
      stopWatching();
      drop();
    };
  }, [drop]);

  // A new list (or none): its rows, held addresses, row retries and ended requests start
  // over.
  const reset = useCallback((why: OpmlLocalProblem | null) => {
    setState(null);
    setProblem(why);
    setOutline(null);
    setRetryState((r) => ({ list: r.list + 1, rows: {} }));
    setEnded(NO_ENDED);
  }, []);

  // The page moved to another connection or library: the import was the other one's, so
  // it ends and its rows go (the search and address sections are keyed the same way).
  const scope = `${connectionId}:${libraryId}`;
  const [lastScope, setLastScope] = useState(scope);
  if (scope !== lastScope) {
    setLastScope(scope);
    reset(null);
    setFileName(null);
  }
  useEffect(() => drop, [connectionId, libraryId, drop]);

  const start = useCallback(
    (file: PickedOpml) => {
      drop();
      reset(null);
      setFileName(file.name);
      if (file.size > OPML_MAX_BYTES) {
        setProblem('tooLarge');
        return;
      }
      if (!client) {
        setProblem('unreadable');
        return;
      }
      setProblem(null);
      const run = new OpmlWaves({
        upload: (signal) => client.importOpml(libraryId, file.body, signal),
        // A read the page's own follow-request poll made a moment ago stands (a wave's
        // invalidation below makes the next one fresh).
        listRequests: async () =>
          (
            await qc.fetchQuery({
              ...myPodcastsQuery(connectionId, client),
              staleTime: FOLLOW_REQUEST_POLL_MS / 2,
            })
          ).requests,
        mayAct: () => mayActFor(connectionId),
        onChange: setState,
        // A followed row is in the show list and the followed shows now; a queued one is a
        // follow request (the show list follows when it ends done: `myPodcastsQuery`). An
        // already queued one may be one the cache has not seen (another device's), and the
        // panel reads every queued row's request live, so either reads the requests again.
        // No answer: the server may still be following the list's rows.
        onNoAnswer: () => {
          void qc.invalidateQueries({ queryKey: qk.podcastShows(connectionId, libraryId) });
          void qc.invalidateQueries({ queryKey: qk.myPodcasts(connectionId) });
        },
        onWave: ({ rows }) => {
          const followed = rows.some((r) => r.status === 'followed');
          if (followed) {
            void qc.invalidateQueries({ queryKey: qk.podcastShows(connectionId, libraryId) });
          }
          if (followed || rows.some(isQueuedRow)) {
            void qc.invalidateQueries({ queryKey: qk.myPodcasts(connectionId) });
          }
        },
      });
      waves.current = run;
      run.start();
      // The addresses the rows' Try again follows, and the rows' names (only while this
      // list is the page's).
      void opmlText(file.body).then(
        (text) => {
          if (waves.current !== run) return;
          setOutline(outlineEntries(text));
        },
        () => undefined,
      );
    },
    [client, connectionId, libraryId, qc, drop, reset],
  );

  const retryRow = useCallback(
    (row: OpmlImportRow) => {
      const feedUrl = rowFeedUrl(feeds, row);
      const index = row.outline_index;
      const key = `${list}:${index}`;
      if (!canRetryImportRow(row) || !feedUrl || retrying.current.has(key)) return;
      retrying.current.add(key);
      const settle = (next: RowRetry) => {
        if (next.kind !== 'busy') retrying.current.delete(key);
        setRetryState((r) => {
          if (r.list !== list) return r;
          return { list, rows: { ...r.rows, [index]: next } };
        });
      };
      settle({ kind: 'busy' });
      // The list's name for the show labels its new request, as the wave's own would.
      followByUrl({ libraryId, feedUrl, title: titles?.get(index) }).then(
        (answer) =>
          settle({
            kind: 'answered',
            row:
              answer.state === 'following'
                ? {
                    ...row,
                    status: 'followed',
                    path: answer.show.path,
                    request_id: null,
                    error: null,
                  }
                : { ...row, status: 'queued', request_id: answer.request.id, error: null },
          }),
        (e: unknown) => {
          settle({
            kind: 'answered',
            row: {
              ...row,
              status: 'error',
              request_id: null,
              error: { code: apiErrorKind(e), message: '' },
            },
          });
          if (currentList.current === list && !(e instanceof CapabilityError))
            toast({ title: t(followByUrlErrorKey(e)) });
        },
      );
    },
    [feeds, titles, list, followByUrl, libraryId, t],
  );

  return {
    state,
    problem,
    fileName,
    start,
    /** The file could not be picked or read. */
    unreadable: useCallback(() => {
      drop();
      reset('unreadable');
    }, [drop, reset]),
    stop: useCallback(() => waves.current?.stop(), []),
    retry: useCallback(() => waves.current?.retry(), []),
    /** Each row's name in the list, by `outline_index` (`outlineTitles`). */
    titles,
    /** The follow requests seen ended during the import, by id (`withEndedRequests`). */
    ended,
    /** The rows followed again by hand, by `outline_index` (`withRetries`). */
    retries,
    /** Whether retrying the same address can help and the list holds its address. */
    canRetryRow: useCallback(
      (row: OpmlImportRow) => canRetryImportRow(row) && !!rowFeedUrl(feeds, row),
      [feeds],
    ),
    retryRow,
  };
}
