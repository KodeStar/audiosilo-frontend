import type { InfiniteData, QueryClient, QueryState } from '@tanstack/react-query';

import { qk } from './hooks';
import type { Book, PodcastEpisode, PodcastEpisodePage } from './types';

/** A show's cached episode list: an order's pages (`usePodcastEpisodes`) or Home's one page
 * of the newest (`latestEpisodesQuery`). */
type EpisodeList = InfiniteData<PodcastEpisodePage> | PodcastEpisodePage;

/**
 * An episode its server has now (a fetch it waited for ended `ready`, fe#280): the show's
 * cached episode lists (both orders, Home's newest) say so, with what `book` (its item, read
 * once it was there) says of the file (its size and length), instead of every list being
 * read again for the one row. A list that does not hold the episode is left as it is, and one
 * not cached is read when it is next shown, as before. An item that does not say the episode
 * is there (its read failed: the cache's older answer) has nothing to mark the lists with:
 * they are read again instead.
 */
export function markEpisodeOnServer(
  qc: QueryClient,
  connectionId: string,
  libraryId: number,
  show: string,
  path: string,
  book: Book,
): void {
  const queryKey = qk.podcastEpisodesOfShow(connectionId, libraryId, show);
  const info = book.episode;
  if (!info?.downloaded) {
    void qc.invalidateQueries({ queryKey });
    return;
  }
  markEpisode(qc, queryKey, path, ({ fetch: _fetched, ...ep }) => ({
    ...ep,
    downloaded: true,
    size: book.size,
    duration: book.duration,
    duration_source: info.duration_source,
  }));
}

/** An episode its server let go of (its item says so): the show's cached lists that still have
 * it there say so too, or whoever plans from them would ask for it again and again. */
export function markEpisodeGone(
  qc: QueryClient,
  connectionId: string,
  libraryId: number,
  show: string,
  path: string,
): void {
  const queryKey = qk.podcastEpisodesOfShow(connectionId, libraryId, show);
  markEpisode(qc, queryKey, path, (ep) =>
    ep.downloaded ? { ...ep, downloaded: false, size: 0 } : ep,
  );
}

/** `mark` the episode at `path` in every cached list under `queryKey` that holds it. */
function markEpisode(
  qc: QueryClient,
  queryKey: readonly unknown[],
  path: string,
  mark: (ep: PodcastEpisode) => PodcastEpisode,
): void {
  const inPage = (page: PodcastEpisodePage): PodcastEpisodePage => {
    const episodes = page.episodes.map((ep) => (ep.path === path ? mark(ep) : ep));
    return episodes.every((ep, i) => ep === page.episodes[i]) ? page : { ...page, episodes };
  };
  for (const query of qc.getQueryCache().findAll({ queryKey })) {
    const { data: list, dataUpdatedAt, isInvalidated } = query.state as QueryState<EpisodeList>;
    if (!list) continue;
    let marked: EpisodeList;
    if ('pages' in list) {
      const pages = list.pages.map(inPage);
      marked = pages.every((p, i) => p === list.pages[i]) ? list : { ...list, pages };
    } else {
      marked = inPage(list);
    }
    if (marked === list) continue;
    // One row marked is not the list read again: it keeps its date (and a read a write left
    // it waiting for), so it is refreshed exactly when it would have been (`keepFirstPage`).
    qc.setQueryData<EpisodeList>(query.queryKey, marked, { updatedAt: dataUpdatedAt });
    if (isInvalidated) {
      void qc.invalidateQueries({ queryKey: query.queryKey, exact: true, refetchType: 'none' });
    }
  }
}
