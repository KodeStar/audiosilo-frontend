import { create } from 'zustand';

import { urlEndpoint } from '@/lib/url-host';
import { onConnectionRemoved } from '@/stores/session';

/**
 * Which feed each follow request this app made is for, by connection and request id
 * (fe#608). The server lists a request by its feed's host only (`RedactURL`), which can't
 * tell two shows on one host from one show asked for twice; what was asked for here can.
 * In memory only, as the addresses may be private feeds': after a restart the requests
 * list rows each on their own again.
 */
const useFeeds = create<Record<string, ReadonlyMap<number, string>>>(() => ({}));

const NONE: ReadonlyMap<number, string> = new Map();

/** A feed address as the server tells feeds apart (`feed.NormalizeFeedURL`): scheme and
 * host in lower case, no default port, no fragment, `/` for no path; the user info, the path
 * and the query as they are. Null for no web address. */
export function feedIdentity(feedUrl: string): string | null {
  const at = urlEndpoint(feedUrl);
  const m = /^[a-z]+:\/\/([^/?#]*)([^#]*)/i.exec(feedUrl.trim());
  if (!at || !m || !/^https?$/.test(at.scheme)) return null;
  const user = m[1].slice(0, m[1].lastIndexOf('@') + 1);
  const rest = m[2].startsWith('/') ? m[2] : `/${m[2]}`;
  return `${at.scheme}://${user}${at.host.replace(/\.$/, '')}:${at.port}${rest}`;
}

/** Remember the feed each request is for (a request already known keeps its own). */
export function noteRequestFeeds(
  connectionId: string,
  requests: readonly { id: number; feedUrl: string }[],
) {
  const known = useFeeds.getState()[connectionId] ?? NONE;
  const next = new Map(known);
  for (const { id, feedUrl } of requests) {
    const feed = feedIdentity(feedUrl);
    if (feed !== null && !next.has(id)) next.set(id, feed);
  }
  if (next.size !== known.size) useFeeds.setState({ [connectionId]: next });
}

/** The feed of each request known on a connection, by request id. */
export function useRequestFeeds(connectionId: string): ReadonlyMap<number, string> {
  return useFeeds((s) => s[connectionId]) ?? NONE;
}

// A removed connection's feeds go with it: they may be private ones.
onConnectionRemoved((id) => useFeeds.setState(({ [id]: _gone, ...rest }) => rest, true));
