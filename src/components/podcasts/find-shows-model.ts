import type { ParseKeys } from 'i18next';

import { ApiError, apiErrorKind } from '@/api/client';
import type { AdminModules, OpmlImportRow, PodcastRequest, PodcastShow } from '@/api/types';
import { FIND_SHOWS_SECTIONS, type FindShowsSection } from '@/lib/paths';
import { isOpenRequest, requestShow } from '@/lib/podcast-requests';
import { utf8 } from '@/lib/sha256';

import {
  type AccountRefusal,
  canRetryImportFailure,
  isQueuedRow,
  NO_ANSWER,
  SERVER_TIMEOUT,
} from './opml-waves';
import { requestReasonKey } from './podcast-model';

/**
 * Find shows' pure rules (Bridge Phase 2d-2): which sections a server offers, the search
 * text as the server cleans it, a feed address's local check, and every refusal in the
 * listener's words (never the server's English, never "Bridge"), and why shows can't be
 * added at all, for the server's admin (`podcastsBlock`).
 */

/** The sections a server offers: Search with `podcast_discovery`, Import with
 * `podcast_opml`, a feed address always (absent flags read as unsupported). */
export function availableSections(caps: {
  discovery: boolean | undefined;
  opml: boolean | undefined;
}): FindShowsSection[] {
  return FIND_SHOWS_SECTIONS.filter(
    (s) => s === 'address' || (s === 'search' ? caps.discovery === true : caps.opml === true),
  );
}

/** Why the server can't add shows now, for its admin: the Podcasts module is off, or on
 * with no Bridge heard from lately (`offline`, also when none is paired) or with one that
 * does not offer podcasts (`noFeature`). `ready`: nothing stops it any more, so the
 * `/server` answer that closed the page is out of date. Null when the modules don't say (not
 * read, an older server, a state this build doesn't know). */
export type PodcastsBlock = 'off' | 'offline' | 'noFeature' | 'ready';

export function podcastsBlock(modules: AdminModules | undefined): PodcastsBlock | null {
  const m = modules?.modules.find((x) => x.id === 'podcasts');
  if (!m) return null;
  if (m.active) return 'ready';
  if (!m.enabled) return 'off';
  switch (m.bridge_state) {
    case 'offline':
      return 'offline';
    case 'no_feature':
      return 'noFeature';
    default:
      return null;
  }
}

/** The section to show: the link's when the server offers it, else the first offered. */
export function resolveSection(
  asked: FindShowsSection | null,
  offered: FindShowsSection[],
): FindShowsSection {
  return asked && offered.includes(asked) ? asked : (offered[0] ?? 'address');
}

/** The search text as the server reads it: trimmed, runs of whitespace one space. */
export function cleanSearchText(q: string): string {
  return q.trim().replace(/\s+/g, ' ');
}

/** The least search text the server takes, in code points (as the server counts it: one
 * emoji is one, not two UTF-16 units). */
export const MIN_SEARCH_LENGTH = 2;

/** The longest feed address the server takes, in bytes. */
const MAX_FEED_URL_BYTES = 2048;

/** What is wrong with a feed address before anything is sent, or null when it may go:
 * empty, not http(s) with a host, or over 2,048 bytes. The server checks it again. */
export function feedAddressProblem(raw: string): 'empty' | 'notHttp' | 'tooLong' | null {
  const url = raw.trim();
  if (!url) return 'empty';
  if (!/^https?:\/\/[^\s/?#]+(?:[/?#]\S*)?$/i.test(url)) return 'notHttp';
  if (utf8(url).length > MAX_FEED_URL_BYTES) return 'tooLong';
  return null;
}

/** The largest OPML file the server reads (1 MiB). */
export const OPML_MAX_BYTES = 1_048_576;

/** A refused search in the listener's words, and the wait it asked for when known. */
export function searchErrorCopy(e: unknown): { key: ParseKeys; seconds?: number } {
  const seconds = e instanceof ApiError ? e.retryAfterSeconds : undefined;
  const waits = seconds !== undefined && seconds > 0;
  switch (apiErrorKind(e)) {
    case 'discovery_rate_limited':
    case 'too_many':
      return waits
        ? { key: 'podcasts.find.searchError.rateLimitedWait', seconds: Math.ceil(seconds) }
        : { key: 'podcasts.find.searchError.rateLimited' };
    case 'provider_rate_limited':
      return waits
        ? { key: 'podcasts.find.searchError.providerBusyWait', seconds: Math.ceil(seconds) }
        : { key: 'podcasts.find.searchError.providerBusy' };
    case 'discovery_busy':
      return { key: 'podcasts.find.searchError.busy' };
    case 'discovery_timeout':
      return { key: 'podcasts.find.searchError.timeout' };
    case 'provider_rejected':
      return { key: 'podcasts.find.searchError.rejected' };
    case 'discovery_unavailable':
      return { key: 'podcasts.find.searchError.unavailable' };
    case 'provider_unavailable':
      return { key: 'podcasts.find.searchError.providerUnavailable' };
    case 'discovery_off':
      return { key: 'podcasts.find.searchError.off' };
    case 'invalid_query':
      return { key: 'podcasts.find.searchError.invalidQuery' };
    case 'invalid_country':
      return { key: 'podcasts.find.searchError.invalidCountry' };
    // On search this is the app, not a library share: a client the server shows no
    // podcasts to (an older or unidentified player).
    case 'no_library_access':
      return { key: 'podcasts.find.searchError.noAccess' };
    default:
      return { key: accountRefusalKey(apiErrorKind(e)) ?? 'podcasts.find.searchError.other' };
  }
}

/** Each account refusal's copy (`ACCOUNT_REFUSALS`). */
const ACCOUNT_REFUSAL_KEYS: Record<AccountRefusal, ParseKeys> = {
  module_off: 'podcasts.find.refusal.moduleOff',
  kid_account: 'podcasts.find.refusal.kid',
  demo_account: 'podcasts.find.refusal.demo',
  no_library_access: 'podcasts.find.refusal.noAccess',
  not_podcast_library: 'podcasts.find.refusal.notPodcastLibrary',
};

/** The copy for a refusal any of these routes can give a caller who may not use them here
 * (`ACCOUNT_REFUSALS`, by error code). Null for others. */
function accountRefusalKey(code: string | null): ParseKeys | null {
  return code !== null && Object.hasOwn(ACCOUNT_REFUSAL_KEYS, code)
    ? ACCOUNT_REFUSAL_KEYS[code as AccountRefusal]
    : null;
}

/** A refused follow by address (a result's Follow, a pasted address). */
export function followByUrlErrorKey(e: unknown): ParseKeys {
  switch (apiErrorKind(e)) {
    case 'invalid_feed_url':
      return 'podcasts.find.followError.invalidFeedUrl';
    case 'privacy_conflict':
      return 'podcasts.find.followError.privacyConflict';
    case 'bridge_unavailable':
      return 'podcasts.find.followError.cantAddNow';
    case 'library_not_writable':
      return 'podcasts.find.followError.notWritable';
    case 'too_many_requests':
      return 'podcasts.find.followError.tooMany';
    default:
      return accountRefusalKey(apiErrorKind(e)) ?? 'podcasts.find.followError.other';
  }
}

/** Why an import stopped with `failed` (`code` the refusal's, or this app's `no_answer` /
 * `server_timeout`; null when it said none). */
export function importFailureKey(code: string | null): ParseKeys {
  switch (code) {
    case 'invalid_opml':
    case 'unsupported_opml_type':
      return 'podcasts.import.fail.notOpml';
    case 'opml_limit':
      return 'podcasts.import.fail.tooLarge';
    case NO_ANSWER:
      return 'podcasts.import.fail.noAnswer';
    case SERVER_TIMEOUT:
      return 'podcasts.import.fail.serverTimeout';
    default:
      return accountRefusalKey(code) ?? 'podcasts.import.fail.other';
  }
}

/** A refused export. */
export function exportErrorKey(e: unknown): ParseKeys {
  switch (apiErrorKind(e)) {
    case 'opml_export_limit':
      return 'podcasts.export.error.tooMany';
    case 'opml_rate_limited':
    case 'opml_busy':
    case 'too_many':
      return 'podcasts.export.error.busy';
    case 'demo_account':
      return 'podcasts.find.refusal.demo';
    default:
      return 'podcasts.export.error.other';
  }
}

/** A refused Check for new episodes. */
export function checkErrorKey(e: unknown): ParseKeys {
  switch (apiErrorKind(e)) {
    case 'checked_recently':
    case 'too_many':
      return 'podcasts.check.recently';
    case 'bridge_unavailable':
      return 'podcasts.check.cantNow';
    case 'show_not_found':
      return 'podcasts.follow.errorGone';
    default:
      return accountRefusalKey(apiErrorKind(e)) ?? 'podcasts.check.failed';
  }
}

/** What an import row says. */
export function importRowKey(row: Pick<OpmlImportRow, 'status'>): ParseKeys {
  switch (row.status) {
    case 'followed':
      return 'podcasts.import.row.followed';
    case 'already_following':
      return 'podcasts.import.row.alreadyFollowing';
    case 'queued':
    case 'already_queued':
      return 'podcasts.import.row.queued';
    case 'duplicate':
      return 'podcasts.import.row.duplicate';
    case 'invalid':
      return 'podcasts.import.row.invalid';
    case 'limited':
      return 'podcasts.import.row.limited';
    case 'unavailable':
      return 'podcasts.import.row.unavailable';
    case 'cancelled':
      return 'podcasts.import.row.cancelled';
    default:
      return 'podcasts.import.row.error';
  }
}

/** Why an import row could not be added, or null when it says nothing more: an `error`
 * row in the words of its follow request's failure when the requests list it (a queued
 * row that ended, or a `recently_failed` one naming the failed request), else by the row's
 * own code. */
export function importRowReasonKey(
  row: Pick<OpmlImportRow, 'status' | 'error' | 'request_id'>,
  requests: readonly PodcastRequest[] | undefined,
): ParseKeys | null {
  if (row.status !== 'error') return null;
  const request =
    row.request_id === null ? undefined : requests?.find((r) => r.id === row.request_id);
  if (request?.error) return requestReasonKey(request.error.code);
  if (!row.error) return null;
  switch (row.error.code) {
    case 'recently_failed':
      return 'podcasts.import.reason.recentlyFailed';
    case 'privacy_conflict':
      return 'podcasts.find.followError.privacyConflict';
    default:
      return accountRefusalKey(row.error.code) ?? requestReasonKey(row.error.code);
  }
}

/** How far an import is: the rows following now or on their way, of every row that can
 * be (duplicates and invalid ones never can). */
export function importProgress(rows: readonly OpmlImportRow[]): { settled: number; total: number } {
  const counted = rows.filter((r) => r.status !== 'duplicate' && r.status !== 'invalid');
  const settled = counted.filter((r) =>
    ['followed', 'already_following', 'queued', 'already_queued'].includes(r.status),
  ).length;
  return { settled, total: counted.length };
}

/** A follow request's state word. */
export function requestStateKey(r: Pick<PodcastRequest, 'state'>): ParseKeys {
  switch (r.state) {
    case 'queued':
    case 'needs_attention':
      return 'podcasts.requests.state.waiting';
    case 'claimed':
    case 'running':
      return 'podcasts.requests.state.adding';
    case 'done':
      return 'podcasts.requests.state.done';
    case 'cancelled':
      return 'podcasts.requests.state.cancelled';
    default:
      return 'podcasts.requests.state.failed';
  }
}

/** What a follow request's row is called (fe#126): an added show's own title from the
 * library's show list, else the name the directory or the imported list gave it, else its
 * (redacted) feed address. */
export function requestLabel(
  r: Pick<PodcastRequest, 'state' | 'library_id' | 'show_path' | 'title' | 'feed'>,
  shows: readonly Pick<PodcastShow, 'path' | 'title'>[] | undefined,
): string {
  const added = requestShow(r);
  const title = added ? shows?.find((s) => s.path === added.path)?.title : undefined;
  return title || r.title || r.feed;
}

/** A feed's row in Shows being added: its request, and the feed's other ones under it. */
export type FeedRequests = { request: PodcastRequest; others: PodcastRequest[] };

/**
 * A library's follow requests as one row per feed (fe#608): the same feed followed by its
 * address and again from an imported list is two requests on the server. `requests` in
 * `libraryRequests`' order (open first, then newest), so a feed's row is its open request,
 * else its newest. `feeds` is the feed each request was made for, where this app made it
 * (`useRequestFeeds`): a request's own `feed` is redacted to its host, and two shows on one
 * host must stay two rows, so a request whose feed isn't known keeps a row of its own. A
 * row with no name takes one the feed was followed with before.
 */
export function requestsByFeed(
  requests: readonly PodcastRequest[],
  feeds: ReadonlyMap<number, string>,
): FeedRequests[] {
  const rows: FeedRequests[] = [];
  const byFeed = new Map<string, FeedRequests>();
  for (const r of requests) {
    const feed = feeds.get(r.id);
    const row = feed === undefined ? undefined : byFeed.get(feed);
    if (row) {
      row.others.push(r);
      if (!row.request.title && r.title) row.request = { ...row.request, title: r.title };
      continue;
    }
    const added = { request: r, others: [] };
    rows.push(added);
    if (feed !== undefined) byFeed.set(feed, added);
  }
  return rows;
}

/** How a follow request ended, read from the live follow requests: `null` while it is
 * open, or before the requests have been read (what the follow's answer said stands);
 * `unknown` once a read list no longer holds it (the server lists a week's requests, so an
 * old one is gone without saying how it ended). */
type RequestEnd =
  | { kind: 'following'; libraryId: number; path: string }
  | { kind: 'failed'; error: PodcastRequest['error'] }
  | { kind: 'cancelled' }
  | { kind: 'unknown' };

export function requestEnd(
  requests: readonly PodcastRequest[] | undefined,
  id: number | null | undefined,
): RequestEnd | null {
  if (id === null || id === undefined || !requests) return null;
  const r = requests.find((x) => x.id === id);
  if (!r) return { kind: 'unknown' };
  if (isOpenRequest(r)) return null;
  const show = requestShow(r);
  if (show) return { kind: 'following', ...show };
  return r.state === 'cancelled' ? { kind: 'cancelled' } : { kind: 'failed', error: r.error };
}

/**
 * The feed addresses a followed show answers to in directory results: its own, and the
 * same address over the other of http and https. A feed that moved there with a permanent
 * redirect (an http feed now served over https, the common case) is stored at the address
 * it moved to while the directories still list the old one, and a follow by the old one
 * finds the show anyway (the server keeps the hashes it moved from).
 */
export function feedAddressesOf(feedUrl: string): string[] {
  const m = /^(https?):\/\//i.exec(feedUrl);
  if (!m) return [feedUrl];
  const other = m[1].toLowerCase() === 'https' ? 'http' : 'https';
  return [feedUrl, `${other}://${feedUrl.slice(m[0].length)}`];
}

/** `seen` with each request of `requests` that has ended and `seen` does not hold yet
 * (`seen` itself when there is none, so a read that ended nothing new changes nothing). */
export function rememberEnded(
  seen: ReadonlyMap<number, PodcastRequest>,
  requests: readonly PodcastRequest[],
): ReadonlyMap<number, PodcastRequest> {
  let next: Map<number, PodcastRequest> | null = null;
  for (const r of requests) {
    if (isOpenRequest(r) || seen.has(r.id)) continue;
    next ??= new Map(seen);
    next.set(r.id, r);
  }
  return next ?? seen;
}

/** The follow requests read live with each one seen ended (`rememberEnded`) that they no
 * longer hold (fe#126: dismissed since, in another section or on another device), so an
 * import row whose request ended stays as it ended (`liveImportRows`), never queued again.
 * The live list wins for a request it holds; a list not read yet stays unread. */
export function withEndedRequests(
  requests: readonly PodcastRequest[] | undefined,
  ended: ReadonlyMap<number, PodcastRequest>,
): readonly PodcastRequest[] | undefined {
  if (!requests || ended.size === 0) return requests;
  const held = new Set(requests.map((r) => r.id));
  const gone = [...ended.values()].filter((r) => !held.has(r.id));
  return gone.length ? [...requests, ...gone] : requests;
}

/** An import's rows with each queued one's request read live: followed once it ended
 * done, cancelled, or an error (with the request's error) once it ended otherwise. A
 * `recently_failed` row, which only names the request that failed, takes that request's
 * error too, so its reason and its Try again (`canRetryImportRow`) go by what failed. A
 * request the list does not hold stands as the import's answer said: the import's own
 * requests are newer than any list's cut-off, and a list read before a wave's requests
 * landed must not end them (one dismissed since it ended is kept: `withEndedRequests`). */
export function liveImportRows(
  rows: readonly OpmlImportRow[],
  requests: readonly PodcastRequest[] | undefined,
): OpmlImportRow[] {
  return rows.map((r) => {
    const recent = r.status === 'error' && r.error?.code === 'recently_failed';
    if (!recent && !isQueuedRow(r)) return r;
    const end = requestEnd(requests, r.request_id);
    if (recent) return end?.kind === 'failed' && end.error ? { ...r, error: end.error } : r;
    switch (end?.kind) {
      case 'following':
        return { ...r, status: 'followed', path: r.path ?? end.path };
      case 'cancelled':
        return { ...r, status: 'cancelled' };
      case 'failed':
        return { ...r, status: 'error', error: end.error ?? r.error };
      default:
        return r;
    }
  });
}

/** Whether repeating the same feed request can help. Privacy and account refusals, and a
 * feed on a local network, need a change outside this row; cancelled or transient failures
 * can be tried again. */
export function canRetryImportRow(row: Pick<OpmlImportRow, 'status' | 'error'>): boolean {
  if (row.status === 'cancelled') return true;
  if (row.status !== 'error') return false;
  return canRetryImportFailure(row.error?.code ?? null);
}

/** How many rows of an import failed or were cancelled without adding the show. */
export const failedRows = (rows: readonly Pick<OpmlImportRow, 'status'>[]) =>
  rows.filter((r) => r.status === 'error' || r.status === 'cancelled').length;

/** Whether any row of an import is still being added. */
export const stillAdding = (rows: readonly OpmlImportRow[]) => rows.some(isQueuedRow);
