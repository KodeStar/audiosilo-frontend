import { Platform } from 'react-native';

import { bytesToBase64 } from '@/lib/base64';
import { webOrigin } from '@/lib/base-url';
import { createBatchLoader } from '@/lib/batch-loader';
import { READALONG_ALIGN } from '@/lib/bridge-jobs';
import { identityHeaders, shouldIdentify } from '@/lib/client-id';
import { deviceNetworkAnswered, isDeviceOnline } from '@/lib/device-online';
import { cleanAddresses } from '@/lib/pairing';
import { originOf, type ProxyHeaders, proxyHeaderRecord } from '@/lib/proxy-headers';
import { APP_VERSION } from '@/lib/version';
import { type CheckedReadalongMap, parseReadalongMap } from '@/reader/readalong-map';

import type {
  AddMemberBody,
  AddMemberResult,
  AdminModules,
  ApiErrorResponse,
  ApiKeyCreated,
  ApiKeysResponse,
  AuthSession,
  Book,
  BookMeta,
  BookPage,
  BookRef,
  BookSort,
  Bookmark,
  BookmarkLabel,
  BookmarkPatch,
  BookmarksResponse,
  BooksResponse,
  BridgeEstimate,
  BridgeJob,
  BridgeJobList,
  BridgeJobRequest,
  CastToken,
  ChaptersResponse,
  CollectionDetail,
  CollectionInput,
  CollectionPatch,
  CollectionResponse,
  CollectionsResponse,
  CoverSize,
  DemoSession,
  FavouritesResponse,
  HistoryEntry,
  HistoryResponse,
  HouseListening,
  HouseholdMember,
  HouseholdMembers,
  HouseholdSettings,
  LibrariesResponse,
  LibrivoxFetchAnswer,
  LibrivoxSearchResult,
  LibrivoxWork,
  ListeningGoalStatus,
  ListeningSyncRequest,
  ListeningSyncResponse,
  Listing,
  MemberReaderTokensResponse,
  MetaWorkResponse,
  MyBookmark,
  MyDevice,
  MyDeviceRevoked,
  MyDevicesResponse,
  MyListening,
  MyNote,
  MyPodcasts,
  NextBook,
  Note,
  NotePatch,
  NotesResponse,
  OpmlExport,
  OpmlImportResult,
  Page,
  PageQuery,
  PageResponse,
  PairingPayload,
  PasswordChange,
  PeopleList,
  PeopleResponse,
  PersonPortraitsResponse,
  PersonProfile,
  PodcastCheckResult,
  PodcastDiscoveryProvider,
  PodcastDiscoveryProviders,
  PodcastDiscoverySearch,
  PodcastEpisodeOrder,
  PodcastEpisodePage,
  PodcastFetchPendingCode,
  PodcastFetchResponse,
  PodcastFetchStatus,
  PodcastFollowResult,
  PodcastShow,
  PodcastShowsResponse,
  PortraitRole,
  PortraitSize,
  PortraitStyle,
  ProgressEdit,
  ProgressInput,
  ProgressListResponse,
  ProgressResponse,
  ProgressSavedResponse,
  QueueResponse,
  RatingResponse,
  RatingSavedResponse,
  RatingValue,
  RatingsResponse,
  ReadalongEstimate,
  ReaderToken,
  ReaderTokenCreated,
  ReaderTokensResponse,
  ReadingProgressInput,
  ReadingProgressResponse,
  ReadingProgressSaved,
  SeriesBooks,
  SeriesBooksEntry,
  SeriesListResponse,
  ServerAddresses,
  ServerInfo,
  ShareTargetsResponse,
  StatsRange,
  UpcomingCalendarLink,
  UpcomingCalendarStatus,
  UpcomingResponse,
  UpdateMemberBody,
  User,
  UserStatsResponse,
} from './types';
import { SERVER_STARTING } from './types';

/** An answer with its `addresses` checked (`cleanAddresses`: normalised, a malformed
 * one dropped). The client is where addresses arrive from the wire, so this is the one
 * place they are cleaned; everything after it trusts them. */
function withCleanAddresses<T extends { addresses?: ServerAddresses }>(answer: T): T {
  return { ...answer, addresses: cleanAddresses(answer.addresses) };
}

/** The server answered with an error status. `message` is the body's `error` (the
 * server's English, for logs: never shown as it is), `code` the body's machine-readable
 * `code` when the route gives one (`member_limit`, `invalid_name`, ...); branch on the
 * code, with the status as the fallback for an older server or a route without codes. */
export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public code?: string,
    /** The answer's `Retry-After` in seconds, when it reads as a non-negative number (any
     * status; a date or a header the browser can't expose cross-origin reads as absent).
     * Bridge Phase 2d-2: the discovery and OPML limits. */
    public retryAfterSeconds?: number,
    /** A 401 or 403 that is not the AudioSilo server's own: a proxy in front of it turning
     * the request away (fe#295, fe#280; whose a refusal is: `unauthorizedOrigin`). The
     * server never judged the request, so it is no sign the connection is signed out
     * (`isSignedOutError`) nor of a library the listener may not open (`accessRefusal`). */
    public fromProxy = false,
    /** The answer is the AudioSilo server's own: its error envelope, a JSON body with an
     * `error` string (a 401 as `unauthorizedOrigin` reads it: its mark, or while the server
     * is not known to mark its 401s, its exact body or any `error` where the request carried
     * no proxy headers). Whatever stands in front of the server let this request through
     * (`onProxyAnswer`); an error status without it (a gateway's page) says nothing of that. */
    public fromServer = false,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** An older server accepted only an id-less exchange and its session reply was lost.
 * Repeating it could spend another use of a multi-device invite. */
export class LegacyExchangeUnansweredError extends Error {
  constructor() {
    super('An id-less invite exchange got no answer');
    this.name = 'LegacyExchangeUnansweredError';
  }
}

/** Sessions an older server answered to an exchange sent again without `device_id`
 * (`ApiClient.exchange`): no retry can recover one, and repeating its exchange could spend
 * another use of a multi-device invite. */
const idlessExchanges = new WeakSet<object>();

/** Whether `session` came from an older server's exchange without `device_id`, so a device
 * that could not keep it must never send that exchange again. */
export function isIdlessExchange(session: object): boolean {
  return idlessExchanges.has(session);
}

/** A /server response that cannot identify the connection at its current address.
 * It gives reachability no answer about that connection. */
export class UnexpectedServerAnswerError extends Error {
  constructor() {
    super('The server answer does not identify this connection at its current address');
    this.name = 'UnexpectedServerAnswerError';
  }
}

/** Whether `e` is a 4xx the same request can never get past: not a 408 or a 429 (the
 * server's rate limit), which say "not now", nor a proxy's own 401 or 403 (`fromProxy`,
 * fe#295): the server never saw the request, which gets past once the proxy headers are
 * fixed, so a save it turned away is kept for then, never dropped. */
export function isRefusedForGood(e: unknown): e is ApiError {
  return (
    e instanceof ApiError &&
    e.status >= 400 &&
    e.status < 500 &&
    e.status !== 408 &&
    e.status !== 429 &&
    !e.fromProxy
  );
}

/** The server's 401 for a wrong current password (`POST /auth/password`): the session token
 * was taken, only the typed password was wrong. */
const WRONG_CURRENT_PASSWORD = 'current_password_incorrect';

/** Whether `e` is the server's 401 for a wrong current password (`WRONG_CURRENT_PASSWORD`):
 * the form asks for it again, under its field. */
export function isWrongCurrentPassword(e: unknown): boolean {
  return e instanceof ApiError && e.status === 401 && e.code === WRONG_CURRENT_PASSWORD;
}

/** Whether `e` is the server refusing the session token (a 401): the connection needs
 * signing in again, not another try (frontend#124). Never an auth proxy's 401
 * (`ApiError.fromProxy`, fe#295): signing in to the server again can't get past the proxy.
 * Nor the server's 401 for a wrong current password (`WRONG_CURRENT_PASSWORD`, its body's
 * code or its mark's): the server names it so the session is kept and the form asks again
 * (a server before the code sends a plain 401, read as before). */
export function isSignedOutError(e: unknown): boolean {
  return (
    e instanceof ApiError && e.status === 401 && !e.fromProxy && e.code !== WRONG_CURRENT_PASSWORD
  );
}

/** Whether `e` is a proxy in front of the server turning the request away with a 401 or a
 * 403 of its own (`ApiError.fromProxy`): its proxy headers are missing or no longer taken.
 * The server never judged the request and the proxy may let the next one through, so a
 * poll reads it as a read that failed, never as the server's refusal. */
export function isProxyRefusal(e: unknown): boolean {
  return e instanceof ApiError && e.fromProxy;
}

/** The status of a proxy's own refusal (`isProxyRefusal`): a 401 may be the server's refusal
 * of the token with its mark dropped (WS-401-MARK), so signing in again may help; a 403 never
 * is. */
export type ProxyRefusalStatus = 401 | 403;

/** Whether the server's own error `status`, to a request that carried the session token,
 * says it took the token (`ApiClient`'s `onProxyAnswer`): never its 401 (the token refused),
 * nor a 429 or a 503, which it writes before or instead of checking the token (the address's
 * rate limit, a token it could not check). */
const tokenTaken = (status: number) => status !== 401 && status !== 429 && status !== 503;

/** Whether `e` is the server saying the content isn't there for this caller: a 404 (no
 * such book or folder), a 403 (a library not shared with them) or a 400 (a path the
 * server refuses, such as one leaving the library). Asking again can't change it, so it
 * is never retried and a page shows `NotInLibraryState`, never a Retry (CONNECT-13). Never
 * a proxy's own 403 (`isProxyRefusal`, fe#295): the server never saw the request, so it
 * says nothing of the content, and the same read gets past once the proxy headers are
 * fixed (the shell says so, `ProxyRefusedBanner`). */
export function isNotInLibraryError(e: unknown): boolean {
  return (
    e instanceof ApiError &&
    !e.fromProxy &&
    (e.status === 404 || e.status === 403 || e.status === 400)
  );
}

/** The refusal codes (`ApiError.code`) the app tells apart: the household members routes'
 * (Phase 8b-1; `member_disabled` is a 409 for a member the admin disabled, on their
 * session and their pairing), and `kid_account` on pairing too. One list, so the type and
 * the set `apiErrorKind` checks can't drift apart. */
const API_ERROR_CODES = [
  'member_limit',
  'username_taken',
  'invalid_name',
  'invalid_collections',
  'feature_off',
  'not_allowed',
  'member_cannot_manage',
  'member_disabled',
  'kid_account',
  'demo_account',
  // The Bridge's admin routes: queueing for a library the Bridge can't write (409), a kind
  // the paired Bridge doesn't offer (409), and (Bridge Phase 1d) a generate job for a book
  // whose chapters a `chapters.detect` job is still finding (409), and (Phase 2b) one for a
  // book whose characters and recaps a `sidecars.contribute` job is sharing (409).
  'library_not_writable',
  'kind_unavailable',
  'detect_open',
  'contribute_open',
  // Read-along (Bridge Phase 3c): a job refused while another kind is open for the book
  // (409: a generate or a detect job refuses a read-along job and the other way round),
  // a read-along job for a book with no ebook (409), and the map's own route: none to
  // serve (404) or one made for another ebook or other audio (409).
  'generate_open',
  'readalong_open',
  'no_ebook',
  'no_readalong',
  'readalong_stale',
  // Podcasts (Bridge Phase 2d-1): the module is off (404 on its writes), no online Bridge
  // can act (409), a listener already has five episodes on their way (409 on a Retry), the
  // episode's identity moved under a fetch (409), and a show that is gone or hidden (404).
  'module_off',
  'bridge_unavailable',
  'fetch_limit',
  'identity_changed',
  'show_not_found',
  // Cast (server v2.4.0): `POST /cast/token` for a podcast episode or any other item that
  // is not a book (403; older servers send the 403 without it).
  'not_a_book',
  // Podcasts, finding shows (Bridge Phase 2d-2): follow by address (an open request of
  // the other privacy 409, five open requests 429, a bad address 400, no whole-library
  // grant 403, a books library 409), Check for new episodes within a minute (429).
  'privacy_conflict',
  'too_many_requests',
  'checked_recently',
  'invalid_feed_url',
  'no_library_access',
  'not_podcast_library',
  // Directory search (`/podcasts/discovery/*`).
  'discovery_off',
  'provider_unavailable',
  'invalid_query',
  'invalid_country',
  'discovery_rate_limited',
  'provider_rate_limited',
  'discovery_busy',
  'discovery_timeout',
  'provider_rejected',
  'discovery_unavailable',
  // OPML import and export.
  'opml_rate_limited',
  'opml_busy',
  'opml_limit',
  'invalid_opml',
  'unsupported_opml_type',
  'opml_export_limit',
  // An invite code's redeem (server v2.5.0): a real invite used on all the devices it
  // allows, or past its expiry (401; older servers send the 401 without them).
  'invite_used',
  'invite_expired',
  // An invite exchange this device already completed and can no longer replay.
  'invite_used_by_this_device',
  // Add from LibriVox (LibriVox L6, `/admin/librivox/*`): community metadata is off (404),
  // the recording is already on this server (409, with its `library_id` and `path`), and an
  // Add into a podcast library (409).
  'metadata_off',
  'in_library',
  'not_book_library',
  // Single sign-on's finish (server#235, `POST /auth/oidc/finish`, 401): no finished
  // sign-in's cookie in this browser, and one spent or expired.
  'oidc_no_sign_in',
  'oidc_sign_in_expired',
  // The same finish, 403 (audiosilo#202): the sign-in is not the one the request's `intent`
  // names (a kids-mode pass waiting on its own trip). No session was made.
  'oidc_intent_mismatch',
  // A bookmark POST's `client_id` the caller already holds on another book (409, capability
  // `bookmark_client_id`): the bookmark outbox drops that entry.
  'client_id_conflict',
  // An e-reader token past the most one person can have (409, `POST /me/reader-tokens`,
  // v2.8.0 B1): end one first.
  'reader_limit',
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

const KNOWN_CODES: ReadonlySet<string> = new Set<string>(API_ERROR_CODES);

/**
 * What kind of failure `e` is ({@link apiErrorKind}): the server's code when it is one the
 * app knows, else the status's kind (an older server, a route without codes, a code the
 * app doesn't know): `too_many` 429 (the server's limiter), `not_found` 404, `forbidden`
 * 403, `invalid` 400, `conflict` 409, and `failed` for anything else, including no answer
 * at all (not an `ApiError`).
 */
export type ApiErrorKind =
  ApiErrorCode | 'too_many' | 'not_found' | 'forbidden' | 'invalid' | 'conflict' | 'failed';

const BY_STATUS: Readonly<Record<number, ApiErrorKind>> = {
  400: 'invalid',
  403: 'forbidden',
  404: 'not_found',
  409: 'conflict',
  429: 'too_many',
};

/** The kind of failure `e` is (see {@link ApiErrorKind}). Screens branch on it and say it
 * in their own words: never the server's English (`message`). A proxy's own 401 or 403
 * (`isProxyRefusal`, fe#295) is `failed`, never `forbidden`: the server never saw the
 * request, so it says nothing of what the account may do. */
export function apiErrorKind(e: unknown): ApiErrorKind {
  if (!(e instanceof ApiError) || e.fromProxy) return 'failed';
  if (e.code && KNOWN_CODES.has(e.code)) return e.code as ApiErrorCode;
  return BY_STATUS[e.status] ?? 'failed';
}

const FETCH_PENDING_CODES: ReadonlySet<string> = new Set<PodcastFetchPendingCode>([
  'podcast_fetching',
  'podcast_fetch_unavailable',
  'podcast_fetch_failed',
]);

/**
 * A podcast episode that is not on the server yet (Bridge Phase 2c-2b): `/stream` (and any
 * route that would read its file) held the request up to 2 s, then answered `503 {error,
 * code, fetch}`. `code` says which (`podcast_fetching`: on its way; `podcast_fetch_failed`;
 * `podcast_fetch_unavailable`: it can't be fetched now, `fetch.error` says why), `fetch` is
 * the status as the server saw it, and `retryAfterSeconds` how long to wait before asking
 * again (the `Retry-After` header, else the status's own, else 2).
 */
export class PodcastFetchPendingError extends ApiError {
  constructor(
    message: string,
    public code: PodcastFetchPendingCode,
    public fetch: PodcastFetchStatus,
    public retryAfterSeconds: number,
  ) {
    // The server's own answer (`fromServer`): its status of the fetch.
    super(503, message, code, undefined, false, true);
    this.name = 'PodcastFetchPendingError';
  }
}

/** An answer's `Retry-After` in seconds when it reads as a non-negative number, else
 * undefined (absent, a date, or a header the browser can't expose cross-origin). */
function retryAfterHeader(res: Response): number | undefined {
  const header = res.headers?.get?.('Retry-After');
  if (header == null || header.trim() === '') return undefined;
  const n = Number(header);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** The seconds a 503 asks the caller to wait: `Retry-After` (seconds) when it reads as a
 * number, else the status's `retry_after_seconds`, else 2. A header the browser can't
 * expose cross-origin reads as absent. */
function retryAfterOf(res: Response, fetch: PodcastFetchStatus): number {
  const header = retryAfterHeader(res);
  if (header !== undefined) return header;
  const body = fetch.retry_after_seconds;
  return typeof body === 'number' && Number.isFinite(body) && body >= 0 ? body : 2;
}

/** The header the server marks every 401 of its own with (WS-401-MARK): the body's
 * `code` when the 401 has one, else `UNAUTHORIZED_PLAIN`. A proxy's own 401 has none, and
 * a proxy that rewrites the server's error page keeps it while it passes the server's headers
 * on (one that serves an error page of its own in place of the answer, nginx's `error_page`,
 * drops it). Cross-origin the server exposes it; a server before it sends none
 * (`unauthorizedOrigin`). */
export const UNAUTHORIZED_HEADER = 'X-AudioSilo-Unauthorized';
/** `UNAUTHORIZED_HEADER`'s value on a 401 without a code. */
const UNAUTHORIZED_PLAIN = 'unauthorized';

/** The server's mark on a 401 answer (`UNAUTHORIZED_HEADER`), else undefined. */
function unauthorizedMark(res: Response): string | undefined {
  if (res.status !== 401) return undefined;
  return res.headers?.get?.(UNAUTHORIZED_HEADER)?.trim() || undefined;
}

type Server401Code = ApiErrorCode | typeof WRONG_CURRENT_PASSWORD;

/** The codes a server's own 401 has ever carried (`writeErrorCode`): a server before the
 * mark is told by them (`serverUnauthorizedBody`). A later server marks its 401s, so a new
 * code needs no entry here. */
const SERVER_401_CODES: ReadonlySet<string> = new Set<Server401Code>([
  'invite_used',
  'invite_expired',
  WRONG_CURRENT_PASSWORD,
  'oidc_no_sign_in',
  'oidc_sign_in_expired',
]);

/** Whether `data` is exactly the body the server writes on a 401 (`writeError`,
 * `writeErrorCode`): `{error}`, or `{error, code}` with one of its 401 codes, and nothing
 * else. A proxy's own JSON (Authelia's `{status, message}`, anything with other keys) is
 * not. */
function serverUnauthorizedBody(data: unknown): boolean {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return false;
  const { error, code, ...rest } = data as Record<string, unknown>;
  if (typeof error !== 'string' || !error || Object.keys(rest).length > 0) return false;
  return code === undefined || (typeof code === 'string' && SERVER_401_CODES.has(code));
}

/** The answers to requests that carried proxy headers (`send`), for `unauthorizedOrigin`. */
const proxiedAnswers = new WeakSet<Response>();
/** The 401s of a server known to mark its own (`send`: capability `unauthorized_mark` on
 * its last `/server` answer), for `unauthorizedOrigin`. */
const markingServerAnswers = new WeakSet<Response>();

/**
 * Whose a 401 or 403 answer is: `server` (its own refusal: act on it), `proxy` (an auth
 * proxy in front of it turned the request away: never a sign-out) or `unknown` for any
 * other status. A 401 is the server's when it carries the mark, whatever its body (a proxy
 * that rewrote the server's page), or when its body is exactly the server's
 * (`serverUnauthorizedBody`: a server before the mark, CROSS-REPO §15, or a proxy that
 * passed the body on and dropped the header). A server known to mark its 401s
 * (`markingServerAnswers`) never sends one without the mark, so an unmarked one is
 * something in front of it refusing the request, whatever its body and whether or not the
 * request carried proxy headers: no sign-out, the proxy notice instead (a real revoke that a
 * header-dropping proxy hides has the notice's Sign in again). Else a 401 to a request that
 * carried proxy headers is the proxy's, even with a JSON `error`. Otherwise (the mark not
 * known, or an older server), and for every 403, the body says: the server's every refusal
 * is JSON with an `error` string, so one without it is the proxy's (fe#295). `mark` is the
 * answer's `unauthorizedMark`.
 */
function unauthorizedOrigin(
  res: Response,
  mark: string | undefined,
  data: unknown,
  hasServerError: boolean,
): 'server' | 'proxy' | 'unknown' {
  if (res.status !== 401 && res.status !== 403) return 'unknown';
  if (res.status === 401) {
    if (mark !== undefined) return 'server';
    if (markingServerAnswers.has(res)) return 'proxy';
    if (serverUnauthorizedBody(data)) return 'server';
    if (proxiedAnswers.has(res)) return 'proxy';
  }
  return hasServerError ? 'server' : 'proxy';
}

/** The error a non-2xx answer with a JSON (or empty) body `data` is: its `error` and
 * `code` (on a 401, the server's mark names the code when the body lost it), or for a 503
 * about an episode still on its way, a `PodcastFetchPendingError` keeping its `fetch`. */
function apiErrorOf(res: Response, data: unknown, fallbackMsg: string): ApiError {
  const body = data as Partial<Record<keyof ApiErrorResponse, unknown>> | undefined;
  const msg = typeof body?.error === 'string' ? body.error : '';
  const mark = unauthorizedMark(res);
  const code =
    typeof body?.code === 'string' && body.code
      ? body.code
      : mark !== undefined && mark !== UNAUTHORIZED_PLAIN
        ? mark
        : undefined;
  if (
    res.status === 503 &&
    code !== undefined &&
    FETCH_PENDING_CODES.has(code) &&
    typeof body?.fetch === 'object' &&
    body.fetch !== null
  ) {
    const fetch = body.fetch as PodcastFetchStatus;
    return new PodcastFetchPendingError(
      msg || fallbackMsg,
      code as PodcastFetchPendingCode,
      fetch,
      retryAfterOf(res, fetch),
    );
  }
  const origin = unauthorizedOrigin(res, mark, data, !!msg);
  return new ApiError(
    res.status,
    msg || fallbackMsg,
    code,
    retryAfterHeader(res),
    // A proxy's own 401 or 403 (JSON, Authelia's for one, or a page).
    origin === 'proxy',
    origin === 'server' || (origin === 'unknown' && !!msg),
  );
}

/** A JSON answer: its body (undefined for a 204 or an empty one), or the `ApiError` a
 * non-2xx one is. A body that isn't JSON (an HTML 502/503 from a reverse proxy) is a plain
 * `ApiError` with the status, never a SyntaxError: callers branch on ApiError and its
 * status (isUnrecoverable, sign-in, reachability). */
async function readJson<T>(res: Response): Promise<T> {
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  // statusText is '' (not null) under HTTP/2, so use || to reach the fallback.
  const fallbackMsg = res.statusText || 'Request failed';
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    // Not JSON: a reverse proxy's page. A 401 or 403 of that kind is the proxy's (`fromProxy`)
    // unless the server marked it (a proxy that rewrote the server's page).
    throw apiErrorOf(res, undefined, fallbackMsg);
  }
  if (!res.ok) throw apiErrorOf(res, data, fallbackMsg);
  return data as T;
}

/** A long answer's bytes (an ebook), read piece by piece with `touch` called on each, so
 * a download that keeps arriving keeps its timeout. Written into one buffer of the
 * announced size (grown when more arrives), never a second copy of the whole file. With
 * no body stream (React Native's fetch), the whole answer within the timeout. */
async function readArriving(res: Response, touch: () => void): Promise<ArrayBuffer> {
  if (!res.body) return res.arrayBuffer();
  const reader = res.body.getReader();
  const announced = Number(res.headers?.get?.('Content-Length'));
  let bytes = new Uint8Array(
    Number.isSafeInteger(announced) && announced > 0 ? announced : 1 << 20,
  );
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    touch();
    if (size + value.byteLength > bytes.byteLength) {
      const grown = new Uint8Array(Math.max(bytes.byteLength * 2, size + value.byteLength));
      grown.set(bytes.subarray(0, size));
      bytes = grown;
    }
    bytes.set(value, size);
    size += value.byteLength;
  }
  return size === bytes.byteLength ? bytes.buffer : bytes.slice(0, size).buffer;
}

/** A long answer's text (a read-along map): `readArriving`'s bytes, decoded once; with no
 * body stream, the whole answer at once. */
async function readTextArriving(res: Response, touch: () => void): Promise<string> {
  if (!res.body || typeof TextDecoder === 'undefined') return res.text();
  return new TextDecoder().decode(await readArriving(res, touch));
}

/**
 * Thrown when a request exceeds its timeout. Distinct from the `AbortError` a
 * caller-supplied signal raises on cancellation, so the reachability layer can
 * treat a timeout as "server unreachable" while still ignoring deliberate cancels.
 */
export class TimeoutError extends Error {
  constructor(public timeoutMs: number) {
    super(`Request timed out after ${timeoutMs}ms`);
    this.name = 'TimeoutError';
  }
}

/**
 * Thrown when a request got no answer at all: the fetch itself failed (no network, the
 * address refused or unroutable, DNS, TLS), not a caller's cancel and not our timeout.
 * A `TypeError`, like the browser's own "Failed to fetch", whatever the platform's fetch
 * rejected with: the app's global fetch is Expo's (`expo/fetch`), which rejects with a
 * plain `Error` (`FetchError`, "fetch failed: ..."), so without this the reachability
 * layer (`isUnreachableError`) never saw an offline phone as one (W2 F1). The original
 * rejection is its `cause`. In the app a request made while the system reports no network
 * throws one at once, unsent (`send`).
 */
export class NetworkError extends TypeError {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = 'NetworkError';
    (this as { cause?: unknown }).cause = cause;
  }
}

/** What a proxy or Cloudflare answers for a server behind it that is down or did not
 * answer in time (502, 504, Cloudflare's 520 to 524). Not a 503: the server's own answer
 * when it is busy (its request timeout, a restart), and it was reached. Its start gate's
 * 503 is told by its code (`isServerStartingError`). The server writes a 502 or a 504 of its
 * own too (an upstream it asks, the metadata service or a podcast directory, did not
 * answer), in its error envelope (`fromServer`): that one is its answer. public/sw.js keeps
 * the same list for page loads (its start gate's page reloads itself into the build the
 * server serves). */
const SERVER_AWAY = new Set([502, 504, 520, 521, 522, 523, 524]);

/** Whether a failed request got a gateway's answer for a server that is down
 * (`SERVER_AWAY`, not in the server's own envelope): the proxy or Cloudflare answered, the
 * API did not (fe#610). */
function isGatewayAwayError(e: unknown): boolean {
  return e instanceof ApiError && SERVER_AWAY.has(e.status) && !e.fromServer;
}

/** Whether a failed request met the server's start gate (503 `server_starting`): the port
 * is open while the database opens or migrates, and the API answers nothing yet. */
export function isServerStartingError(e: unknown): boolean {
  return e instanceof ApiError && e.status === 503 && e.code === SERVER_STARTING;
}

/** Whether a failed request got no answer from its server: our timeout, or the fetch
 * itself rejecting (a `TypeError`: the client's `NetworkError` on every platform, the
 * browser's "Failed to fetch"). Strict, so a caller that sees every kind of failure (the
 * query cache) never reads a capability gate or a cancelled read as a dead server. */
export function isUnreachableError(e: unknown): boolean {
  return e instanceof TimeoutError || e instanceof TypeError;
}

/** Whether a failed request got no answer from the API: none at all
 * (`isUnreachableError`), the start gate's (`isServerStartingError`), or a gateway's for a
 * server behind it that is down (`isGatewayAwayError`, fe#610). What reachability reads as
 * the server down, so the queued saves wait for it to come back instead of being sent into
 * the gateway's error. */
export function isNoAnswerError(e: unknown): boolean {
  return isUnreachableError(e) || isServerStartingError(e) || isGatewayAwayError(e);
}

/** Whether a failed request is the server's own answer: an HTTP error (`ApiError`) that is
 * not one of no answer from the API (`isNoAnswerError`: its start gate, a gateway's for a
 * server that is down). The server is up, and what it said stands: a reader with a copy on
 * this device never takes the copy over it. */
export function isServerAnswer(e: unknown): e is ApiError {
  return e instanceof ApiError && !isNoAnswerError(e);
}

/**
 * Whether a failed request found its server away rather than refused: no answer from the
 * API (`isNoAnswerError`, a gateway's for a server that is down included), or a 502 or 504
 * in the server's own envelope (an upstream it asks did not answer). For what a failure
 * tells the listener: the first request after a server died fails so before reachability
 * has noticed. A busy server's 503 is never "can't be reached": it says the server is busy
 * (`isServerBusyError`).
 */
export function isServerAwayError(e: unknown): boolean {
  return isNoAnswerError(e) || (e instanceof ApiError && SERVER_AWAY.has(e.status));
}

/** Whether an answer of `status` tells only by its body whether the API answered: a 503
 * (the start gate's code) and a gateway's status (`SERVER_AWAY`, the server's own envelope). */
function toldByBody(status: number): boolean {
  return status === 503 || SERVER_AWAY.has(status);
}

/** Whether a failed request found its server busy: its own 503 (its request timeout, a
 * restart), or a proxy's in front of it, which reads busy too. It was reached, so not
 * `isServerAwayError`; said as busy, to try again in a moment, rather than as the request's
 * own failure (`failureTitle`). Not its start gate (`isServerStartingError`, away) nor an
 * episode still on its way (`PodcastFetchPendingError`, a 503 of its own). */
export function isServerBusyError(e: unknown): boolean {
  return (
    e instanceof ApiError &&
    e.status === 503 &&
    !isServerStartingError(e) &&
    !(e instanceof PodcastFetchPendingError)
  );
}

type QueryValue = string | number | boolean | undefined | null;
/** A list value is sent as the key repeated once per item (`name=A&name=B`). */
type Query = Record<string, QueryValue | readonly QueryValue[]>;

/** When an answer's server said it was (its `Date` header: whole seconds, as ms since the
 * epoch) and when its request went and its answer came by this device's clock (ms): a
 * reading of the server's clock against this one's (`noteAnswerClock`). */
export type AnswerClock = { date: number; sentAt: number; answeredAt: number };
/** Told the server's clock as a successful answer reads it (`AnswerClock`). */
type OnClock = (clock: AnswerClock) => void;

/** Options of `bookMeta` (capability `meta_bundle`; an older server ignores both). */
export type BookMetaOptions = { includePrevious?: boolean; hideSpoilers?: boolean };

/** Filters and sort of GET /libraries/{id}/books (`listBooks`): exact-match names, and
 * a genre or tag matched case-insensitively. An empty value is no filter. */
export type BookListQuery = {
  author?: string;
  series?: string;
  narrator?: string;
  /** The books with this genre (one name, case-insensitive). An older server ignores
   * it and returns the unfiltered list. */
  genre?: string;
  /** The books with this tag, as `genre`. */
  tag?: string;
  sort?: BookSort;
  /** With `series`: every book in it, those in it beyond their main series too
   * (capability `series_memberships`; an older server matches main series only). */
  memberships?: boolean;
};

/** The timeout of a request that waits on the community metadata service (or indexes a
 * book on demand: `item`, `chapters`). The server
 * can spend its whole metadata budget (15 s, meta's composeTimeout) before it answers
 * from local data or does more upstream work, so this is the server's own request
 * budget instead (30 s, api requestTimeout), by which it always answers (a 503 at
 * worst). */
const UPSTREAM_TIMEOUT_MS = 30_000;

/** The timeout of an OPML upload: past the server's own 5 minute import bound, by which it
 * always answers (its rows, or the bound's 503). The import outlives an upload given up on
 * (server#553), so a shorter wait would only say it failed while it carried on. */
export const OPML_IMPORT_TIMEOUT_MS = 330_000;

/** The timeout of an ebook download (`ebook`): for the answer, then restarted by every
 * piece of the file, so a picture-heavy EPUB of tens of megabytes on a slow link arrives
 * however long it takes, and only a stalled download fails. */
const EBOOK_TIMEOUT_MS = 120_000;

/** The timeout of a read-along map (`readalong`): for the answer (the server may hash the
 * book's ebook first, once, when the scan has not yet), then restarted by every piece of
 * the map as it arrives (up to 16 MiB of JSON), so a long book's map on a slow link
 * arrives however long it takes and only a stalled one fails (fe#193). */
const READALONG_TIMEOUT_MS = 60_000;

/** A map's whole answer where it cannot be read as it arrives (React Native's fetch hands
 * over no body stream): 16 MiB at about 90 KB/s. */
const READALONG_WHOLE_TIMEOUT_MS = 180_000;

/** A read-along answer that is no `audiosilo-readalong/v1` map (`client.readalong`). */
export class ReadalongMapError extends Error {
  constructor() {
    super('the read-along map is not an audiosilo-readalong/v1 map');
    this.name = 'ReadalongMapError';
  }
}

/** A directory result's artwork link as the server writes it (relative, one 64-hex id). */
const DISCOVERY_ARTWORK_RE = /^\/api\/v1\/podcasts\/discovery\/artwork\?id=([0-9a-f]{64})$/;

/** A count header (`X-OPML-*`) as a non-negative integer, or null when absent or not a
 * count (`Headers.get` is case-insensitive: Go writes `X-Opml-*`). */
function countHeader(res: Response, name: string): number | null {
  const v = res.headers?.get?.(name);
  return v != null && /^\d+$/.test(v.trim()) ? Number(v.trim()) : null;
}

/** How long `seriesBooksPage` collects series names before it asks: every card
 * rendered in one commit (their queries start in the same task) lands in one request,
 * and a few ms is not felt. */
const SERIES_BATCH_WINDOW_MS = 10;

/** The most distinct names one GET /libraries/{id}/series/books takes (400 beyond). */
export const SERIES_BOOKS_MAX_NAMES = 50;

/** The most bytes of `name=` parameters one batch request carries, well inside the
 * request-line limit of common reverse proxies (nginx: 8 KB with the path and headers
 * around it); a batch with longer names is split into more requests. */
export const SERIES_BATCH_MAX_QUERY_BYTES = 4000;

/** Whether a `listBooks` query is exactly what `seriesBooks` answers: a `series` with
 * `memberships` (which `seriesBooks` always applies) and nothing else, so default sort
 * and no other filter. Checks for keys beyond those two rather than for the ones known
 * today, so a filter added to {@link BookListQuery} later is never answered by the
 * batch by mistake. */
export function isPlainSeriesQuery(q: BookListQuery): boolean {
  return (
    !!q.series &&
    q.memberships === true &&
    Object.entries(q).every(
      ([k, v]) => k === 'series' || k === 'memberships' || v === undefined || v === '',
    )
  );
}

/** Just the `{library_id, path}` of each entry: the server decodes list bodies
 * strictly, so a cached `QueueEntry`/`CollectionItem` (with `added_at`, `book`)
 * passed as a ref would otherwise be a 400. */
function bareRefs(items: readonly BookRef[]): BookRef[] {
  return items.map(({ library_id, path }) => ({ library_id, path }));
}

function toQueryString(query?: Query): string {
  if (!query) return '';
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    for (const v of Array.isArray(value) ? value : [value]) {
      if (v !== undefined && v !== null) params.append(key, String(v));
    }
  }
  const s = params.toString();
  return s ? `?${s}` : '';
}

/**
 * Thin, fully-typed client over the audiosilo-server REST API. Holds the base
 * URL and (optional) session token; every content call is addressed by
 * (library_id, path). Throws `ApiError` on non-2xx with the server's `error`.
 * Every request also sends `X-AudioSilo-Client: AudioSilo/<version> (<platform>)` so
 * the server can tell which app owns a session, and `X-AudioSilo-Accepts`, the gated
 * content this player can show - on web only when same-origin with
 * the page (see `shouldIdentify` in `src/lib/client-id.ts` for the CORS reason).
 * A connection behind an auth proxy also sends its custom headers (`proxy`, fe#167) on
 * every request to the origin they were entered for (`proxyHeaderRecord`), and hands them
 * to the media layers with the token (`authHeaders`, `proxyHeadersFor`).
 */
export class ApiClient {
  readonly baseUrl: string;
  private readonly token: string | null;
  /** Identity headers for `request()`; empty when this client must not send them. */
  private readonly clientHeaders: Record<string, string>;
  /** The connection's proxy headers for this client's address (`proxyHeaderRecord`); empty
   * when it has none, or they belong to another origin, or the page can't send them. */
  private readonly proxyHeaders: Record<string, string>;
  private readonly proxyOrigin: string | null;
  private readonly timeoutMs: number;
  private readonly onAuthError?: () => void;
  private readonly onAnswer?: (at: string) => void;
  private readonly onProxyAnswer?: (refused: ProxyRefusalStatus | false) => void;
  private readonly marksUnauthorized?: () => boolean | undefined;
  /** The batch loader behind `seriesBooksPage`, one per `libraryId:limit` (so bounded
   * by libraries x page sizes), created on first use. */
  private readonly seriesLoaders = new Map<string, (name: string) => Promise<BookPage>>();

  /**
   * `onAuthError` is invoked once whenever a request produces an HTTP **401** - a
   * "dead token" signal: the server *answered* and rejected our credential itself. It
   * is the single choke point for dead-token detection: because EVERY request (queries,
   * mutations, the framework-free progress-sync save loop) funnels through `request`,
   * wiring the callback where a connection's client is built (`provider.tsx`,
   * `connection-clients.resolveClient`) gives every request path detection for free.
   * This class deliberately does NOT import the session store (that would be a cycle,
   * and would couple transport to state); the caller injects a callback that marks its
   * own connection. Onboarding flows build bare clients WITHOUT the callback, so a
   * wrong-password 401 on `/auth/login` never false-flags a reconnect.
   *
   * **Why 401 only.** On audiosilo-server a genuinely dead/invalid/revoked token ALWAYS
   * yields 401 (`middleware.go` "missing bearer token" / "invalid or expired token"),
   * while **403 means "valid token, but forbidden"** - a share/scope denial
   * (`handlers_library.go` "no access to this library"/"no access to this path", a
   * routine event when a scoped user browses outside their share), "admin only", or an
   * api-key/demo restriction. The token is perfectly good in every 403 case; treating
   * one as dead would spuriously tell a correctly-logged-in shared user to reconnect
   * just for hitting a forbidden path - the exact false-positive this feature exists to
   * prevent. And because this class only throws `ApiError` for a real HTTP response (a
   * network/offline failure surfaces as `TimeoutError` or `NetworkError`, with
   * no status), a 401 `ApiError` inherently proves "server responded, token refused" -
   * cleanly distinct from offline (the reachability layer relies on the same invariant).
   *
   * `onAnswer` is invoked when the server answers, except for its startup 503 and a
   * gateway's answer for a server that is down (`isNoAnswerError`). A 503, a 502, a 504 and
   * Cloudflare's 52x wait for their body to be read (the gate's code, the server's own
   * envelope): one whose body never arrived (the read timed out) is no answer either, so a
   * start gate cut off mid-body is never counted. The callback gets the address that answered (this
   * client's `baseUrl`): reachability counts it, so a check of a slow but healthy server
   * that timed out never marks it down while other requests were answered (FU-SLOWOK), and
   * an answer on an address the connection has since left counts for nothing (fe#147).
   *
   * `proxy` is the connection's custom headers for an auth proxy (fe#167), or for a bare
   * client in the connect flow the set entered for that address. They go only when this
   * client's address is their origin (`proxyHeaderRecord`), so a client on the server's home
   * address, an http fallback or any other address sends none.
   *
   * `onProxyAnswer` is told what each answer says of a proxy in front of the server: the
   * refusal's status when the proxy turned the request away (`isProxyRefusal`: its own 401 or
   * 403), `false` when the server itself took the session token, so the proxy let the request
   * through and the token is good: a success, or the server's own error other than a 401
   * (`ApiError.fromServer`: a 403, a 404, a 500 in its envelope), to a request that carried
   * the token to a route that checks it. A public route's answer (`/server`, the sign-in
   * routes: `publicRoute`) says nothing of the token: a revoked one behind a proxy that drops
   * the server's 401 mark reads as a refusal everywhere else, and `/server` answering would
   * end that episode and raise it again at the next request (WS-401-MARK). Any other failure
   * (no answer, a gateway's page) says nothing. A signed-in connection's
   * client passes it on, so the shell can say the proxy headers need updating while the
   * refusals last (`noteProxyAnswer`, `ProxyRefusedBanner`). Never a sign-out: the server
   * never judged the token.
   *
   * `marksUnauthorized` says whether the server is known to mark every 401 of its own
   * (capability `unauthorized_mark` on its last `/server` answer), asked when a 401
   * arrives and never by a request: a signed-in connection's client reads the flag the
   * app already holds. True: a 401 without the mark is not the server's, whatever its body
   * and whether or not the request carried proxy headers (`unauthorizedOrigin`). Anything
   * else (not known yet, an older server, a bare client in the connect flow): the 401's body
   * is read as before.
   *
   * `onApiAway` is told of an answer that says the API is not there: the start gate's 503, or a
   * gateway's for the server down (`isNoAnswerError`, an `ApiError`), with the address that
   * got it. A signed-in connection's client has the server checked then (`noteFailure`), so a
   * write alone (a goal change, a rating) at the gate shows the server offline as a read
   * does (fe#610). Not a request with no answer at all: its caller notes that.
   */
  constructor(
    baseUrl: string,
    token: string | null = null,
    timeoutMs = 15000,
    onAuthError?: () => void,
    onAnswer?: (at: string) => void,
    proxy?: ProxyHeaders | null,
    onProxyAnswer?: (refused: ProxyRefusalStatus | false) => void,
    marksUnauthorized?: () => boolean | undefined,
    private readonly acceptsServerInfo?: (info: ServerInfo) => boolean,
    private readonly onApiAway?: (e: ApiError, at: string) => void,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.token = token;
    this.timeoutMs = timeoutMs;
    this.onAuthError = onAuthError;
    this.onAnswer = onAnswer;
    this.onProxyAnswer = onProxyAnswer;
    this.marksUnauthorized = marksUnauthorized;
    const page = webOrigin();
    this.clientHeaders = shouldIdentify(this.baseUrl, Platform.OS, page)
      ? identityHeaders(APP_VERSION, Platform.OS)
      : {};
    this.proxyHeaders = proxyHeaderRecord(proxy, this.baseUrl, Platform.OS, page);
    this.proxyOrigin = Object.keys(this.proxyHeaders).length ? originOf(this.baseUrl) : null;
  }

  /** Absolute URL for an API path (e.g. `/server`). */
  apiUrl(path: string, query?: Query): string {
    return `${this.baseUrl}/api/v1${path}${toQueryString(query)}`;
  }

  /** The headers a request to this server carries for access: the connection's proxy
   * headers (fe#167, when they go to this address) and the session token's
   * `Authorization`. Every request of this client sends them, and the playback/image
   * layers (expo-image, the native player module, the reader's EPUB download) attach them
   * to their own requests. Never logged or stored. */
  authHeaders(): Record<string, string> {
    return this.token
      ? { ...this.proxyHeaders, Authorization: `Bearer ${this.token}` }
      : { ...this.proxyHeaders };
  }

  /** The proxy headers alone, for a request of `url` that carries its token in the URL
   * (`?token=`: a book's files and cover, the car's and the widget's covers, a community
   * cover, a podcast directory's artwork). Undefined unless this client sends some and `url`
   * is on their origin. */
  proxyHeadersFor(url: string): Record<string, string> | undefined {
    return this.sendsProxyHeadersTo(url) ? { ...this.proxyHeaders } : undefined;
  }

  /** Whether a request of `url` carries this client's proxy headers. */
  private sendsProxyHeadersTo(url: string): boolean {
    return this.proxyOrigin !== null && originOf(url) === this.proxyOrigin;
  }

  private request<T>(
    method: string,
    path: string,
    opts: {
      query?: Query;
      body?: unknown;
      signal?: AbortSignal;
      timeoutMs?: number;
      keepalive?: boolean;
      /** A route the server answers whoever asks (`/server`, the sign-in routes): its
       * answer says nothing of the session token (`onProxyAnswer`). */
      publicRoute?: boolean;
      /** Told the server's clock as a successful answer reads it (`AnswerClock`), when its
       * `Date` header can be read (not on a cross-origin web page: CORS does not expose it). */
      onClock?: OnClock;
    } = {},
  ): Promise<T> {
    const headers: Record<string, string> = { ...this.clientHeaders, ...this.authHeaders() };
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    return this.send(method, this.apiUrl(path, opts.query), headers, opts, readJson<T>);
  }

  /** One request to `url`, its answer read by `read` (inside the timeout, which `read` can
   * restart with `touch` while a long answer keeps arriving). */
  private async send<T>(
    method: string,
    url: string,
    headers: Record<string, string>,
    opts: {
      body?: unknown;
      raw?: BodyInit;
      signal?: AbortSignal;
      timeoutMs?: number;
      /** The request outlives the page (web: a tab closing). */
      keepalive?: boolean;
      /** `request`'s: the route never checks the token. */
      publicRoute?: boolean;
      /** `request`'s. */
      onClock?: OnClock;
    },
    read: (res: Response, touch: () => void) => Promise<T>,
  ): Promise<T> {
    // Whether an answer the server gave says the token was taken (`onProxyAnswer`).
    const tokenChecked = !opts.publicRoute && headers.Authorization !== undefined;
    // Abort after timeoutMs (the client's, unless this request sets its own) so a
    // frozen/unreachable server can't hang the caller (and the periodic save loop)
    // indefinitely; still honour a caller-supplied signal.
    // A timeout surfaces as a TimeoutError rather than the AbortError a caller
    // cancel raises, so reachability counts it as unreachable instead of ignoring
    // it as a cancellation.
    const timeoutMs = opts.timeoutMs ?? this.timeoutMs;
    const controller = new AbortController();
    let timedOut = false;
    let settled = false;
    const expire = () => {
      timedOut = true;
      controller.abort();
    };
    let timer = setTimeout(expire, timeoutMs);
    const touch = () => {
      if (settled || timedOut) return;
      clearTimeout(timer);
      timer = setTimeout(expire, timeoutMs);
    };
    const onCallerAbort = () => controller.abort();
    if (opts.signal) {
      if (opts.signal.aborted) controller.abort();
      else opts.signal.addEventListener('abort', onCallerAbort);
    }

    let res: Response | undefined;
    let sentAt = 0;
    try {
      try {
        // The app with no network (`isDeviceOnline`: only when the system says so, unknown
        // counts as online, so a server on the same Wi-Fi is always asked): nothing can
        // answer, so the request fails at once with the `NetworkError` of no answer. Sent,
        // it can wait out the whole timeout first (iOS in airplane mode): a bookmark's
        // "couldn't add" came 20-30 s after the tap, a downloaded book's resume lookup held
        // its start. The web needs none of this (the browser fails a fetch at once offline).
        if (Platform.OS !== 'web' && isDeviceOnline() === false)
          throw new Error('The device has no network');
        sentAt = Date.now();
        res = await fetch(url, {
          method,
          headers,
          // A raw body (an OPML upload) goes as it is; anything else is JSON.
          body: opts.raw ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
          signal: controller.signal,
          ...(opts.keepalive ? { keepalive: true } : {}),
        });
      } catch (e) {
        // No answer. A caller's cancel stays what the platform threw (an `AbortError`);
        // our timeout is handled below; anything else is a `NetworkError` on every
        // platform (see the class).
        if (timedOut || opts.signal?.aborted) throw e;
        throw new NetworkError(e);
      }
      deviceNetworkAnswered();
      const answeredAt = Date.now();
      if (!toldByBody(res.status)) this.onAnswer?.(this.baseUrl);
      // A 401 to a request that carried proxy headers may be the proxy's (`unauthorizedOrigin`).
      if (!res.ok && this.sendsProxyHeadersTo(url)) proxiedAnswers.add(res);
      // And one from a server known to mark its own is told by the mark alone.
      if (res.status === 401 && this.marksUnauthorized?.() === true) markingServerAnswers.add(res);
      const answer = await read(res, touch);
      // Once the answer reads as the server's: a 200 that is not (a proxy's sign-in page a
      // redirect reached, a captive portal's) carries another host's clock.
      if (opts.onClock && res.ok) {
        const date = Date.parse(res.headers?.get('date') ?? '');
        if (Number.isFinite(date)) opts.onClock({ date, sentAt, answeredAt });
      }
      if (tokenChecked) this.onProxyAnswer?.(false);
      return answer;
    } catch (e) {
      // A 503 needs its body to tell whether the API is ready, and a gateway's status whether
      // the server wrote it (`toldByBody`). Counting the start gate or a gateway's page here
      // would make a reachability check count its own refusal as a live answer; a body that
      // never arrived (the read timed out) told nothing.
      if (res && toldByBody(res.status) && isServerAnswer(e)) this.onAnswer?.(this.baseUrl);
      else if (e instanceof ApiError && isNoAnswerError(e)) this.onApiAway?.(e, this.baseUrl);
      // Our timeout fired (not a caller cancel, and not a real server answer in
      // the same tick): report it as a timeout so it's classified as unreachable.
      if (timedOut && !(e instanceof ApiError)) throw new TimeoutError(timeoutMs);
      // A 401 ApiError means the server answered and rejected our token - fire the
      // dead-token callback (every ApiError the readers throw lands here). A proxy's own
      // 401 is not (`fromProxy`): signing in again can't get past it. Nor is the server's
      // 401 for a wrong current password (`isSignedOutError`). A 403 is a scope
      // denial (valid token, forbidden) or a proxy's, and a network/timeout failure has no
      // status, so none is a dead token - the full rationale is on the constructor doc above.
      if (isSignedOutError(e)) this.onAuthError?.();
      // What the answer says of a proxy in front (`onProxyAnswer`): its own refusal, or the
      // server's own error past the token check, which the proxy let through as it does a
      // success (never its 401: the token refused, or a wrong current password's; nor a 429
      // or a 503, which the server writes before or instead of checking the token: its
      // address's rate limit, which a revoked token's 401s fill, or a token it could not
      // check, so ending the episode there would raise it again at the next 401).
      if (isProxyRefusal(e)) this.onProxyAnswer?.((e as ApiError).status === 403 ? 403 : 401);
      else if (tokenChecked && e instanceof ApiError && e.fromServer && tokenTaken(e.status))
        this.onProxyAnswer?.(false);
      throw e;
    } finally {
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onCallerAbort);
    }
  }

  // --- Discovery & auth (public) -------------------------------------------
  async serverInfo(signal?: AbortSignal) {
    const info = await this.request<ServerInfo>('GET', '/server', { signal, publicRoute: true });
    if (this.acceptsServerInfo && !this.acceptsServerInfo(info)) {
      throw new UnexpectedServerAnswerError();
    }
    return info;
  }
  redeemCode(code: string) {
    return this.request<PairingPayload>('POST', '/auth/redeem', {
      body: { code },
      publicRoute: true,
    }).then(withCleanAddresses);
  }
  /** An invite-linked token and this install's sign-in key can recover a lost answer once. */
  exchange(pairingToken: string, deviceName: string, deviceId?: string) {
    return this.deviceSignIn(
      '/auth/exchange',
      { pairing_token: pairingToken, device_name: deviceName },
      deviceId,
    );
  }
  /** Where the web player sends the browser (a full page load, never a fetch) to sign in
   * with the server's single sign-on (capability `oidc`): the provider, then back to
   * `/web/connect?oidc=1`, where `oidcFinish` trades the sign-in for a session. `intent`:
   * the trip's own random tag (`holdOidcIntent`), echoed by that trip's finish only
   * (`AuthSession.intent`, audiosilo#202); an older server ignores the query param. */
  oidcStartUrl(intent?: string) {
    return this.apiUrl('/auth/oidc/start', { return: 'web', intent });
  }
  /** Finish a single sign-on (capability `oidc`): the server reads the finished sign-in
   * from a cookie it set on its own origin (sent by the browser's default same-origin
   * credentials, so only the player the server serves can), and answers as `exchange`
   * does. 401 `oidc_no_sign_in` (no sign-in to finish in this browser) or
   * `oidc_sign_in_expired` (spent or expired), 429 while the address is locked out.
   * `intent`: the tag the sign-in must have been started with (`oidcStartUrl(intent)`),
   * sent only while a kids-mode pass waits on it (`oidcPassTag`, audiosilo#202): the server
   * answers 403 `oidc_intent_mismatch` for any other sign-in and makes no session. A server
   * with single sign-on from before the tag refuses the field (400, no session); the caller
   * still checks the echo (`AuthSession.intent`). `flow`: the key of the flow whose sign-in
   * this tab finishes (`/connect?oidc=1&flow=<key>`, server#406), sent only when the return
   * named one (a server that names it takes it), so two tabs whose sign-ins came back at
   * once each finish their own. */
  oidcFinish(deviceName: string, intent?: string, flow?: string) {
    return this.request<AuthSession>('POST', '/auth/oidc/finish', {
      body: { device_name: deviceName, ...(intent ? { intent } : {}), ...(flow ? { flow } : {}) },
      publicRoute: true,
    }).then(withCleanAddresses);
  }
  /** Sign in with a password. `deviceId`: this install's own random sign-in key for this
   * server (`getSignInKey`), so a sign-in again from this device is not announced to the
   * admin as a new device (fe#159). A server before 1.17.0 refuses a field it doesn't know
   * (400): the sign-in is sent again without it. */
  login(username: string, password: string, deviceName: string, deviceId?: string) {
    return this.deviceSignIn(
      '/auth/login',
      { username, password, device_name: deviceName },
      deviceId,
    );
  }

  private async deviceSignIn(
    path: '/auth/login' | '/auth/exchange',
    body: Record<string, string>,
    deviceId?: string,
  ) {
    const send = (fields: Record<string, string>) =>
      this.request<AuthSession>('POST', path, { body: fields, publicRoute: true }).then(
        withCleanAddresses,
      );
    if (!deviceId) return send(body);
    try {
      return await send({ ...body, device_id: deviceId });
    } catch (e) {
      // Older servers reject an unknown field before spending the invite or signing in.
      if (!(e instanceof ApiError) || e.status !== 400) throw e;
      if (path === '/auth/login') return send(body);
      // The strict exchange decoder reports this even with a nonempty token when it
      // rejects the device_id field (server v1.0 through v2.6). A 400 that is not the
      // server's own envelope (a proxy's error page in its place) spent nothing either.
      if (!body.pairing_token || (e.fromServer && e.message !== 'pairing_token is required')) {
        throw e;
      }
      try {
        const session = await send(body);
        idlessExchanges.add(session);
        return session;
      } catch (failure) {
        // Anything but the server's own refusal (no answer, a 5xx or 408, an answer that
        // could not be read) may have spent a use.
        if (
          !(failure instanceof ApiError) ||
          failure.status < 400 ||
          failure.status >= 500 ||
          failure.status === 408
        ) {
          throw new LegacyExchangeUnansweredError();
        }
        throw failure;
      }
    }
  }
  /** Mint a throwaway demo account (when the server runs in demo mode). Returns a
   * ready-to-use session plus a pairing payload so the same user can be opened on
   * a phone via the QR. */
  demoSession(deviceName: string) {
    return this.request<DemoSession>('POST', '/demo/session', {
      body: { device_name: deviceName },
      publicRoute: true,
    }).then(withCleanAddresses);
  }

  // --- Session (authed) ----------------------------------------------------
  me() {
    return this.request<User>('GET', '/me');
  }
  logout() {
    return this.request<void>('POST', '/auth/logout');
  }
  /** A pairing token for another device. `ttlSeconds` (30..600) asks for a shorter or an explicit
   * life; left out, no body is sent and the token gets the server's full 10 minutes. */
  pair(options?: { ttlSeconds?: number }) {
    const ttl = options?.ttlSeconds;
    return this.request<PairingPayload>(
      'POST',
      '/auth/pair',
      ttl === undefined ? undefined : { body: { ttl_seconds: ttl } },
    ).then(withCleanAddresses);
  }
  /** The server's home and away addresses (capability `addresses`; `{}` when it has
   * neither), cleaned (`cleanAddresses`). Lets a paired device learn an address
   * configured after it paired. The server derives `home` from the request when none is
   * configured, so an answer read through the away address can lack a home the device
   * already knows (`mergeAddresses` keeps it). */
  async addresses(signal?: AbortSignal): Promise<ServerAddresses> {
    return (
      cleanAddresses(await this.request<ServerAddresses>('GET', '/addresses', { signal })) ?? {}
    );
  }

  // --- Self-service password (authed) --------------------------------------
  // Set/change your own password so a signed-out user can get back in on any
  // device without an admin. Changing an existing password requires the current
  // one (pass currentPassword); setting a first password does not. The password
  // can't be empty (clearing is admin-only). The connect screen's code field still
  // redeems an admin invite code (redeemCode → exchange) as the other way in.
  // Answers how many other devices the change signed out (`PasswordChange`), or undefined
  // from a server before server#285, which answers 204.
  setPassword(password: string, currentPassword?: string) {
    return this.request<PasswordChange | undefined>('POST', '/auth/password', {
      body: currentPassword ? { password, current_password: currentPassword } : { password },
    });
  }

  // --- API keys (authed) ---------------------------------------------------
  // User-minted, named keys for headless integrations (dashboards, cron). Each key
  // acts as its owner; no scopes and no expiry in v1 - revoke is the lifecycle.
  // Gated by the server's `api_keys` capability (hide the UI when absent) and
  // refused for demo accounts.
  /** Mint a named API key. The plaintext `token` is returned exactly once - the
   * server never reveals it again. */
  createApiKey(label: string) {
    return this.request<ApiKeyCreated>('POST', '/auth/tokens', { body: { label } });
  }
  /** The caller's non-revoked API keys (metadata only), newest first. */
  async listApiKeys(signal?: AbortSignal) {
    const r = await this.request<ApiKeysResponse>('GET', '/auth/tokens', { signal });
    return r.api_keys ?? [];
  }
  /** Revoke a key by id. Success is any 2xx and may carry an empty body (204);
   * `request` returns undefined for both a 204 and an empty 200 without parsing. */
  revokeApiKey(id: number) {
    return this.request<void>('DELETE', `/auth/tokens/${id}`);
  }

  // --- E-reader tokens (capability `kosync`, v2.8.0 B1) -----------------------
  // A person's own credentials for KOReader sync and the OPDS catalog: made, listed and
  // ended from a session (a kid's too), refused for an API key and a demo account. The
  // paths are server-relative: the player puts them on the server's address
  // (`serverLinkUrl`).
  /** The caller's live e-reader tokens (never a secret), newest first, with the username
   * and the paths KOReader is set up with. */
  async readerTokens(signal?: AbortSignal): Promise<ReaderTokensResponse> {
    const r = await this.request<ReaderTokensResponse>('GET', '/me/reader-tokens', { signal });
    return { ...r, readers: r.readers ?? [] };
  }
  /** Make an e-reader token named `name` (1 to 100 characters). The plaintext `secret` is
   * returned exactly once; 409 `reader_limit` at the most one person can have. */
  createReaderToken(name: string) {
    return this.request<ReaderTokenCreated>('POST', '/me/reader-tokens', { body: { name } });
  }
  /** End one of the caller's e-reader tokens (204); its sync places go with it. Anything but
   * the caller's live token is a 404. */
  revokeReaderToken(id: number) {
    return this.request<void>('DELETE', `/me/reader-tokens/${id}`);
  }

  // --- Libraries & browsing ------------------------------------------------
  async libraries() {
    const r = await this.request<LibrariesResponse>('GET', '/libraries');
    return r.libraries ?? [];
  }
  browse(libraryId: number, path = '', offset?: number, limit?: number, signal?: AbortSignal) {
    return this.request<Listing>('GET', `/libraries/${libraryId}/fs`, {
      query: { path, offset, limit },
      signal,
    });
  }
  async search(q: string, limit?: number, signal?: AbortSignal) {
    const r = await this.request<BooksResponse>('GET', '/search', {
      query: { q, limit },
      signal,
    });
    return r.books ?? [];
  }
  /** Most recently added books across every accessible library (server merges and
   * sorts by added date), so the client needn't fan out per library. */
  async recentBooks(limit?: number, signal?: AbortSignal) {
    const r = await this.request<BooksResponse>('GET', '/books/recent', {
      query: { limit },
      signal,
    });
    return r.books ?? [];
  }
  /** One page of a library's indexed books (the computed view), optionally filtered
   * by an exact `author`, `series` or `narrator` value, or a `genre` or `tag` (see
   * {@link BookListQuery}).
   * Pass the previous page's `next_cursor` as `cursor`, with the same filters and
   * sort, to continue. `limit` is 1-200: the server sends 50 for anything else
   * (including more than 200). `narrator` needs the `browse_people` capability: an
   * older server ignores it and returns the unfiltered list, so prefer
   * `useLibraryBooks`, which waits for the flag. */
  async listBooks(
    libraryId: number,
    opts: BookListQuery & { limit?: number; cursor?: string } = {},
    signal?: AbortSignal,
  ): Promise<BookPage> {
    const { memberships, ...rest } = opts;
    const r = await this.request<BookPage>('GET', `/libraries/${libraryId}/books`, {
      query: { ...rest, memberships: memberships ? 1 : undefined },
      signal,
    });
    return { ...r, books: r.books ?? [] };
  }
  /** The first page of several series' books in one request (capability
   * `series_books`; at most {@link SERIES_BOOKS_MAX_NAMES} distinct names, and at least
   * one): per name, exactly what `listBooks(libraryId, {series: name, memberships: true,
   * limit})` would answer, so its `next_cursor` continues there. Entries come in request
   * order, a repeated name answered once. `seriesBooksPage` batches the callers of one
   * moment into these requests. */
  async seriesBooks(
    libraryId: number,
    names: readonly string[],
    { limit }: { limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<SeriesBooksEntry[]> {
    const r = await this.request<SeriesBooks>('GET', `/libraries/${libraryId}/series/books`, {
      query: { name: names, limit },
      signal,
    });
    return (r.series ?? []).map((e) => ({ ...e, books: e.books ?? [] }));
  }
  /**
   * The first page of one series' books (as `listBooks` with `series`, `memberships`
   * and `limit`), fetched TOGETHER with every other series asked for in the same few
   * milliseconds (`SERIES_BATCH_WINDOW_MS`) on the same library and `limit`: one
   * `seriesBooks` request per {@link SERIES_BOOKS_MAX_NAMES} distinct names
   * (`createBatchLoader`), so a screen of series cards is one request, not one per card.
   * Needs `series_books`. There is no signal: the request is shared, so no one caller
   * cancels it (it has the client's normal timeout). A failed request rejects every
   * caller in it, and a name its answer leaves out (which the server never does)
   * rejects that caller.
   */
  seriesBooksPage(
    libraryId: number,
    name: string,
    { limit }: { limit?: number } = {},
  ): Promise<BookPage> {
    const key = `${libraryId}:${limit ?? ''}`;
    let load = this.seriesLoaders.get(key);
    if (!load) {
      load = createBatchLoader({
        windowMs: SERIES_BATCH_WINDOW_MS,
        maxKeys: SERIES_BOOKS_MAX_NAMES,
        // Long names (a CJK name is about 9 bytes a character encoded) could otherwise
        // make one request line longer than a reverse proxy takes (nginx: 8 KB).
        size: (name) => encodeURIComponent(name).length + '&name='.length,
        maxSize: SERIES_BATCH_MAX_QUERY_BYTES,
        load: async (names: string[]) =>
          new Map(
            (await this.seriesBooks(libraryId, names, { limit })).map(({ name, ...page }) => [
              name,
              page,
            ]),
          ),
      });
      this.seriesLoaders.set(key, load);
    }
    return load(name);
  }
  // The browse lists (capability `browse_people`): every distinct author, narrator
  // or series in a library with counts, limited to the caller's share scope.
  /** Authors of a library, sorted case-insensitively, plus the count of books with
   * no author. */
  authors(libraryId: number, signal?: AbortSignal): Promise<PeopleList> {
    return this.people(libraryId, 'authors', signal);
  }
  /** Narrators of a library, sorted case-insensitively, plus the count of books
   * with no narrator. */
  narrators(libraryId: number, signal?: AbortSignal): Promise<PeopleList> {
    return this.people(libraryId, 'narrators', signal);
  }
  private async people(
    libraryId: number,
    kind: 'authors' | 'narrators',
    signal?: AbortSignal,
  ): Promise<PeopleList> {
    // The wire envelopes: `{ authors, unknown, total_books }` and `{ narrators, unknown,
    // total_books }` (`total_books` absent from older servers).
    const r = await this.request<PeopleResponse>('GET', `/libraries/${libraryId}/${kind}`, {
      signal,
    });
    const list: PeopleList = { people: r[kind] ?? [], unknown: r.unknown ?? 0 };
    if (typeof r.total_books === 'number') list.total_books = r.total_books;
    return list;
  }
  /** Series of a library, sorted case-insensitively. With `memberships` (capability
   * `series_memberships`) a book counts in every series it is in, at its position there. */
  async seriesList(
    libraryId: number,
    { memberships = false }: { memberships?: boolean } = {},
    signal?: AbortSignal,
  ) {
    const r = await this.request<SeriesListResponse>('GET', `/libraries/${libraryId}/series`, {
      query: { memberships: memberships ? 1 : undefined },
      signal,
    });
    return r.series ?? [];
  }
  /** What to play after a book, resolved server-side: the community series rail when it
   * places its next work on one of the caller's books, else the local series, else the
   * parent folder, else none (see {@link NextBook}: `source` names the step that
   * answered, a `work` without `local` is the rail's next work this server couldn't
   * place, and a community `next` can be in another of the caller's libraries).
   * Only call this when the server advertises `next_book`. It gets more time than other
   * requests: the server can spend its whole community-metadata budget first. */
  nextBook(libraryId: number, path: string, signal?: AbortSignal) {
    return this.request<NextBook>('GET', `/libraries/${libraryId}/next`, {
      query: { path },
      signal,
      timeoutMs: Math.max(this.timeoutMs, UPSTREAM_TIMEOUT_MS),
    });
  }
  /** A book's item. It gets the server's own request budget (30 s): an unscanned book
   * folder (`pending_book`) is indexed on demand by this read, which for a large book
   * takes longer than the default timeout (fe#154); an indexed book answers at once. */
  item(libraryId: number, path: string, signal?: AbortSignal) {
    return this.request<Book>('GET', `/libraries/${libraryId}/item`, {
      query: { path },
      signal,
      timeoutMs: Math.max(this.timeoutMs, UPSTREAM_TIMEOUT_MS),
    });
  }
  /** A book's chapters, with the same budget as `item`: the server indexes an unscanned
   * book folder for this read too, and the player reads the two together (fe#154). */
  chapters(libraryId: number, path: string, signal?: AbortSignal) {
    return this.request<ChaptersResponse>('GET', `/libraries/${libraryId}/chapters`, {
      query: { path },
      signal,
      timeoutMs: Math.max(this.timeoutMs, UPSTREAM_TIMEOUT_MS),
    });
  }
  /** Enriched metadata for a book (description, series rail, meta links) resolved
   * server-side from its asin/isbn against the community metadata service. Only call
   * this when the server advertises the `metadata` capability. Returns
   * `{ matched: false }` when nothing matches (by id, or, on a newer server, by the
   * match saved in its console), with a `work` when the book has characters, recaps or
   * a description generated on this server. Which books are asked is the callers'
   * rule (`meta-gating.ts`). Throws an `ApiError` (502) when the meta service is
   * unreachable and nothing was generated, so the caller can render nothing rather
   * than block the page.
   *
   * `opts` needs the `meta_bundle` capability (an older server ignores both and
   * sends the full envelope, without saying so): `includePrevious` adds `previous`
   * (the works before this one, see {@link BookMeta}), `hideSpoilers` has the server
   * drop what the caller's SAVED progress had not reached when it answered (by the
   * stored chapter offsets). That is for thin clients: the player keeps gating on the
   * device (meta-gating.ts, by its live position and corrected offsets) either way.
   * Without them the request is exactly `?path=`. With `includePrevious` it gets more
   * time: the server fetches the previous works upstream after the envelope itself. */
  bookMeta(libraryId: number, path: string, signal?: AbortSignal, opts?: BookMetaOptions) {
    return this.request<BookMeta>('GET', `/libraries/${libraryId}/meta`, {
      query: {
        path,
        include: opts?.includePrevious ? 'previous' : undefined,
        spoilers: opts?.hideSpoilers ? 'hide' : undefined,
      },
      signal,
      timeoutMs: opts?.includePrevious ? Math.max(this.timeoutMs, UPSTREAM_TIMEOUT_MS) : undefined,
    });
  }
  /** One work from the community metadata service, by its meta-site work id (the
   * `id` a series rail entry carries). Used to catch up on the earlier books of a
   * series without leaving the book screen, so it is fetched lazily, per opened
   * row. Unwraps the `{ work }` envelope.
   *
   * Every failure means "not available": a server predating this route 404s
   * exactly like an unknown id, and a down meta service 502s. Callers must render
   * a quiet fallback, never an error. */
  async metaWork(workId: string, signal?: AbortSignal) {
    const res = await this.request<MetaWorkResponse>('GET', '/meta/work', {
      query: { id: workId },
      signal,
    });
    return res.work;
  }

  // --- Podcasts (Bridge Phase 2d-1) ------------------------------------------
  // Reading shows and episodes is core (not gated on the `podcasts` flag): a podcast library
  // (`Library.kind`) is listed only to a client the server knows can show it. Follow and
  // Unfollow are the Podcasts module's (`podcasts`); the fetch routes `podcast_fetch`'s.

  /** A podcast library's shows (title order; the caller's scope applies, and a private
   * show only reaches the people who follow it). */
  async podcastShows(libraryId: number, signal?: AbortSignal): Promise<PodcastShow[]> {
    const r = await this.request<PodcastShowsResponse>('GET', `/libraries/${libraryId}/podcasts`, {
      signal,
    });
    return r.shows ?? [];
  }
  /** One page of a show's episodes in `order` (the server orders: by published, then
   * path). `limit` is 1-200 (the server's default 50); pass the last page's `next_cursor`
   * as `cursor`, with the same show and order, to continue. Each row has its `fetch`
   * status while it is not on the server. A show that is gone or hidden is a 404
   * `show_not_found`. */
  async podcastEpisodes(
    libraryId: number,
    q: { show: string; order: PodcastEpisodeOrder; limit?: number; cursor?: string },
    signal?: AbortSignal,
  ): Promise<PodcastEpisodePage> {
    const r = await this.request<PodcastEpisodePage>(
      'GET',
      `/libraries/${libraryId}/podcasts/episodes`,
      { query: { show: q.show, order: q.order, limit: q.limit, cursor: q.cursor }, signal },
    );
    return { episodes: r.episodes ?? [], next_cursor: r.next_cursor ?? null };
  }
  /** The shows the caller follows across their podcast libraries, and (Bridge Phase 2d-2)
   * their follow requests still in flight. */
  async myPodcasts(signal?: AbortSignal): Promise<MyPodcasts> {
    const r = await this.request<Partial<MyPodcasts>>('GET', '/me/podcasts', { signal });
    return { shows: r.shows ?? [], requests: r.requests ?? [] };
  }
  /** Follow a show by its path (`200 {state: 'following', show}`). The body is exactly
   * `{library_id, path}`: the server refuses `private` beside a path (400), and a kid's or
   * demo account is refused (403 `kid_account` / `demo_account`), so is a module that is off
   * (404 `module_off`) and a show the caller can't see (404 `show_not_found`). */
  followPodcast(libraryId: number, path: string) {
    return this.request<PodcastFollowResult>('POST', '/podcasts/follow', {
      body: { library_id: libraryId, path },
    });
  }
  /** Stop following a show (204). A private show then leaves the caller's lists: only its
   * feed's address can follow it again. */
  unfollowPodcast(libraryId: number, path: string) {
    return this.request<void>('DELETE', '/podcasts/follow', {
      query: { library_id: libraryId, path },
    });
  }
  /** An episode's fetch status (observation only: it starts nothing). */
  podcastFetchStatus(libraryId: number, path: string, signal?: AbortSignal) {
    return this.request<PodcastFetchResponse>('GET', `/libraries/${libraryId}/podcasts/fetch`, {
      query: { path },
      signal,
    });
  }
  /** Ask for an episode again after it failed: 202 with the new status (a 200 when it is
   * on the server already). This POST skips the failure cooldown a play respects, so it
   * is only ever the listener's own Try again. The body is exactly `{path}`. A listener
   * with five episodes on their way is refused (409 `fetch_limit`), so is a server with
   * no Bridge to fetch it (409 `bridge_unavailable`). */
  retryPodcastFetch(libraryId: number, path: string, signal?: AbortSignal) {
    return this.request<PodcastFetchResponse>('POST', `/libraries/${libraryId}/podcasts/fetch`, {
      body: { path },
      signal,
    });
  }
  /**
   * The play trigger for an episode that is not on the server: one byte of its stream
   * (`Range: bytes=0-0`, the session token in the header, never `?token=`). The server
   * starts fetching an absent episode (respecting a failed one's cooldown), holds the
   * request up to 2 s, then answers. Resolves once the file streams (a 2xx: the episode is
   * ready); rejects with a `PodcastFetchPendingError` while it is on its way, failed or
   * can't be fetched, and an `ApiError` otherwise (a proxy's HTML 503 too).
   */
  prepareEpisodeStream(libraryId: number, path: string, signal?: AbortSignal): Promise<void> {
    const headers: Record<string, string> = {
      ...this.clientHeaders,
      ...this.authHeaders(),
      Range: 'bytes=0-0',
    };
    return this.send(
      'GET',
      this.apiUrl(`/libraries/${libraryId}/stream`, { path }),
      headers,
      { signal },
      async (res) => {
        if (!res.ok) await readJson<void>(res);
      },
    );
  }

  // --- Podcasts: finding shows (Bridge Phase 2d-2) ---------------------------------
  // Directory search is capability `podcast_discovery`, the OPML routes `podcast_opml`
  // (the import is also the module's), follow by address and Check `podcasts`. Every
  // refusal is an `ApiError` with its `code` and, where the route sends one, its
  // `retryAfterSeconds`.

  /** The directories the server can search (`itunes` always; `podcast_index` only with
   * its key pair). */
  podcastDiscoveryProviders(signal?: AbortSignal) {
    return this.request<PodcastDiscoveryProviders>('GET', '/podcasts/discovery/providers', {
      signal,
    });
  }
  /** Search one directory for shows by name. `country` (ISO 3166-1 alpha-2) goes to
   * iTunes only: Podcast Index refuses it (400 `invalid_country`). There is no fallback to
   * the other directory: a refusal is the caller's to say. */
  searchPodcastDirectory(
    q: {
      q: string;
      provider: PodcastDiscoveryProvider;
      country?: string | null;
      limit?: number;
    },
    signal?: AbortSignal,
  ) {
    return this.request<PodcastDiscoverySearch>('GET', '/podcasts/discovery/search', {
      query: {
        q: q.q,
        provider: q.provider,
        limit: q.limit,
        country: q.provider === 'itunes' ? (q.country ?? undefined) : undefined,
      },
      signal,
    });
  }
  /** Follow a feed by its address: `200 {state: 'following', show}` when the library has
   * the show, `202 {state: 'subscribing', request}` otherwise (`GET /me/podcasts` follows
   * it). The body is exactly `{library_id, feed_url}`, plus `private: true` only when the
   * listener says so (`false` can't override the server's own detection), and `title` when
   * the caller knows the show's name (a directory result): the request row's label until
   * the show is added (v2.7.0; a private feed's is never kept). An older server refuses the
   * unknown field (400, nothing followed), so prefer `useFollowPodcastByUrl`, which sends it
   * only to a server with `podcast_request_dismiss`. */
  followPodcastByUrl(
    libraryId: number,
    feedUrl: string,
    opts: { private?: boolean; title?: string } = {},
  ) {
    const title = opts.title?.trim();
    return this.request<PodcastFollowResult>('POST', '/podcasts/follow', {
      body: {
        library_id: libraryId,
        feed_url: feedUrl,
        ...(opts.private ? { private: true } : {}),
        ...(title ? { title } : {}),
      },
    });
  }
  /** Dismiss the caller's own follow request once it failed or was cancelled (204;
   * capability `podcast_request_dismiss`). One still open (or added) is 409 `request_open`;
   * one the server no longer has (its own 404 `request_not_found`, not a proxy's) counts as
   * dismissed. */
  async dismissPodcastRequest(id: number): Promise<void> {
    try {
      await this.request<void>('DELETE', `/podcasts/requests/${id}`);
    } catch (e) {
      const gone =
        e instanceof ApiError && e.status === 404 && e.fromServer && e.code === 'request_not_found';
      if (!gone) throw e;
    }
  }
  /** Ask a followed show to check its feed now (202, the poll; an open poll is returned
   * as it is). Within a minute of the last check is 429 `checked_recently`; a show the
   * caller does not follow is 404 `show_not_found`. The body is exactly `{library_id,
   * path}`. */
  checkPodcast(libraryId: number, path: string) {
    return this.request<PodcastCheckResult>('POST', '/podcasts/check', {
      body: { library_id: libraryId, path },
    });
  }
  /** Upload an OPML list to follow its feeds in `libraryId`: the file's bytes as the raw
   * body, always `Content-Type: text/x-opml`, no compression. The answer is one row per
   * subscription (the decisions, not completion). Uploading the same bytes again is the
   * retry (`src/components/podcasts/opml-waves.ts`). The server bounds an import at 5
   * minutes and carries it on if the upload is given up, so this waits past that bound
   * (`OPML_IMPORT_TIMEOUT_MS`). */
  importOpml(libraryId: number, body: Blob | Uint8Array, signal?: AbortSignal) {
    const headers: Record<string, string> = {
      ...this.clientHeaders,
      ...this.authHeaders(),
      'Content-Type': 'text/x-opml',
    };
    return this.send(
      'POST',
      this.apiUrl('/podcasts/opml/import', { library_id: libraryId }),
      headers,
      {
        raw: body as BodyInit,
        signal,
        timeoutMs: Math.max(this.timeoutMs, OPML_IMPORT_TIMEOUT_MS),
      },
      readJson<OpmlImportResult>,
    );
  }
  /** The caller's followed public shows as an OPML document, with the `X-OPML-*` counts
   * (null when unreadable). Fetched with the `Authorization` header: there is no
   * `?token=` link. Private feeds are never in it. Too many is 413 `opml_export_limit`. */
  exportOpml(signal?: AbortSignal): Promise<OpmlExport> {
    const headers: Record<string, string> = { ...this.clientHeaders, ...this.authHeaders() };
    return this.send(
      'GET',
      this.apiUrl('/podcasts/opml/export'),
      headers,
      { signal },
      async (res) => {
        if (!res.ok) await readJson<void>(res);
        const count = (name: string) => countHeader(res, name);
        return {
          text: await res.text(),
          exported: count('X-OPML-Exported'),
          omittedPrivate: count('X-OPML-Omitted-Private'),
          omittedUnavailable: count('X-OPML-Omitted-Unavailable'),
        };
      },
    );
  }

  // --- Media URLs ----------------------------------------------------------
  // The token rides in the media URL on every platform (the server accepts
  // `?token=` for media GETs). Web requires this - browsers can't set an
  // Authorization header on <img>/<audio>. Native uses the same mechanism for a
  // single uniform path, so cover/stream auth never depends on whether a given
  // library (expo-image, the native player module) forwards custom request
  // headers. Native still also passes headers via the track/source, so this is
  // belt-and-braces (and lets lock-screen artwork load without extra wiring).
  private mediaTokenQuery(): Query {
    return this.token ? { token: this.token } : {};
  }
  /** Build a cover URL. `size` asks for a JPEG thumbnail ({@link CoverSize}; only
   * when the server advertises `cover_sizes`, an older one ignores it and sends the
   * full art). A thumbnail is a 404 when none can be made, which includes art the
   * server can't decode or that is too large while the full-art URL still serves it,
   * so fall back to the URL without `size`. `version` is the book's `cover_version`,
   * appended as `v` purely as a cache buster (the server ignores it); see
   * `Book.cover_version` for when it moves. */
  coverUrl(libraryId: number, path: string, opts?: { size?: CoverSize; version?: string }) {
    return this.apiUrl(`/libraries/${libraryId}/cover`, {
      path,
      size: opts?.size,
      v: opts?.version || undefined,
      ...this.mediaTokenQuery(),
    });
  }
  /** Build the URL of a community cover served by this server (`meta_covers`): a
   * JPEG thumbnail of `coverUrl`, a `cover_url` from the `/meta` envelope of the
   * book at `path` (a series rail entry's or the recording's). The server serves
   * only covers that book's envelope hands out (anything else is a 404), so pass
   * the same `libraryId`/`path` the envelope was asked for. `size` defaults to the
   * server's 320. */
  communityCoverUrl(
    libraryId: number,
    path: string,
    coverUrl: string,
    opts?: { size?: CoverSize },
  ) {
    return this.apiUrl(`/libraries/${libraryId}/meta/cover`, {
      path,
      url: coverUrl,
      size: opts?.size,
      ...this.mediaTokenQuery(),
    });
  }
  /** The URL of a directory result's artwork (`PodcastDiscoveryResult.artwork_url`,
   * relative to this server), with the media token: rebuilt from its 64-hex `id` alone,
   * since the route refuses any other parameter. Anything else (null, an absolute URL,
   * another route, a bad id) is null: draw the placeholder. */
  discoveryArtworkUrl(rel: string | null | undefined): string | null {
    const id = rel ? DISCOVERY_ARTWORK_RE.exec(rel)?.[1] : undefined;
    return id
      ? this.apiUrl('/podcasts/discovery/artwork', { id, ...this.mediaTokenQuery() })
      : null;
  }
  /** Ask for a directory result's artwork once more, to hear why its image failed to load
   * (fe#126): an image element never sees the status, so a failed load asks the same URL
   * here (`discoveryArtworkUrl`'s, the media token in it; the route answers HEAD 405).
   * Resolves on a 2xx with the image as a `data:` URI, for the image to show without asking
   * again (fe#466: each ask spends one of the caller's artwork tokens, a cached image's
   * too); rejects with the `ApiError` of a refusal, whose `retryAfterSeconds` is the
   * server's `Retry-After` on a 429 or 503. */
  probeDiscoveryArtwork(url: string, signal?: AbortSignal): Promise<string> {
    const headers: Record<string, string> = {
      ...this.clientHeaders,
      ...this.proxyHeadersFor(url),
    };
    return this.send('GET', url, headers, { signal }, async (res) => {
      if (!res.ok) await readJson<void>(res);
      // Always a JPEG: the server re-encodes every result's artwork.
      return `data:image/jpeg;base64,${bytesToBase64(new Uint8Array(await res.arrayBuffer()))}`;
    });
  }
  /** Build a stream URL. `transcode` requests an on-the-fly MP3 re-encode for
   * codecs the client can't decode natively (only useful when the server's
   * `transcode` capability is on and the book's `direct_playable` is false);
   * `t` starts that transcode mid-file (transcoded output isn't byte-seekable, so
   * a seek re-requests with a new `t`). */
  streamUrl(
    libraryId: number,
    path: string,
    download = false,
    opts?: { transcode?: boolean; t?: number },
  ) {
    return this.apiUrl(`/libraries/${libraryId}/stream`, {
      path,
      download: download ? 1 : undefined,
      transcode: opts?.transcode ? 1 : undefined,
      t: opts?.t && opts.t > 0 ? opts.t : undefined,
      ...this.mediaTokenQuery(),
    });
  }

  // --- Listening state -----------------------------------------------------
  async allProgress() {
    const r = await this.request<ProgressListResponse>('GET', '/me/progress');
    return r.progress ?? [];
  }
  /** A book's place on the server (null: none). `onClock`: told the server's clock as its
   * answer reads it (`AnswerClock`), for the place's time before any sync answer measured
   * the server's clock (`noteAnswerClock`). */
  async getProgress(libraryId: number, path: string, signal?: AbortSignal, onClock?: OnClock) {
    const r = await this.request<ProgressResponse>('GET', `/libraries/${libraryId}/progress`, {
      query: { path },
      signal,
      onClock,
    });
    return r.progress;
  }
  async saveProgress(libraryId: number, path: string, input: ProgressInput) {
    const r = await this.request<ProgressSavedResponse>('PUT', `/libraries/${libraryId}/progress`, {
      query: { path },
      body: input,
    });
    return r.progress;
  }
  /** Send listening events (capability `listening_sync`, Sync v2): `POST
   * /me/listening/sync`. A bad event never fails the batch (it comes back `rejected`); the
   * batch itself is a 400 (envelope, `too_many_events`), a 413 (over 1 MiB), or a 404/405
   * on a server without the route (rolled back). `keepalive`: sent as the page goes (web). */
  syncListening(body: ListeningSyncRequest, { keepalive = false }: { keepalive?: boolean } = {}) {
    return this.request<ListeningSyncResponse>('POST', '/me/listening/sync', {
      body,
      keepalive,
    });
  }
  // --- Reading (capability `ebooks`, Bridge Phase 3b) ------------------------
  /** A book's ebook bytes (`Book.ebook`), asked for by the BOOK's path. Fetched with the
   * `Authorization` header: the route takes no `?token=` (nothing ever holds a URL that
   * carries a credential), and the reader gets the bytes, never a token or an API URL.
   * 404: not a book, no ebook, or the file is gone; 403: outside the caller's access. */
  ebook(libraryId: number, path: string, signal?: AbortSignal): Promise<ArrayBuffer> {
    const { url, headers } = this.ebookRequest(libraryId, path);
    return this.send(
      'GET',
      url,
      headers,
      { signal, timeoutMs: Math.max(this.timeoutMs, EBOOK_TIMEOUT_MS) },
      async (res, touch) => {
        if (!res.ok) await readJson<void>(res);
        return readArriving(res, touch);
      },
    );
  }
  /** The request `ebook` makes, for a download that is not this client's fetch (the app's
   * reader cache file, a downloaded book's copy): the url, and the headers it must carry.
   * The url holds no credential; the headers do, so they are never stored. */
  ebookRequest(libraryId: number, path: string): { url: string; headers: Record<string, string> } {
    return {
      url: this.apiUrl(`/libraries/${libraryId}/ebook`, { path }),
      headers: { ...this.clientHeaders, ...this.authHeaders() },
    };
  }
  /** A book's read-along map (capability `readalong`, Bridge Phase 3c), asked for by the
   * BOOK's path, checked span by span (`parseReadalongMap`). Fetched with the
   * `Authorization` header only: the route takes no `?token=`. Refused 404 `no_readalong`
   * (none, an invalid one, no ebook, a part's path), 409 `readalong_stale` (made for another
   * ebook or other audio), 403 outside the caller's access. An answer that is no
   * `audiosilo-readalong/v1` map at all rejects with a `ReadalongMapError`. */
  async readalong(
    libraryId: number,
    path: string,
    signal?: AbortSignal,
  ): Promise<CheckedReadalongMap> {
    const headers = { ...this.clientHeaders, ...this.authHeaders() };
    const streams = Platform.OS === 'web';
    const data = await this.send(
      'GET',
      this.apiUrl(`/libraries/${libraryId}/readalong`, { path }),
      headers,
      {
        signal,
        timeoutMs: Math.max(
          this.timeoutMs,
          streams ? READALONG_TIMEOUT_MS : READALONG_WHOLE_TIMEOUT_MS,
        ),
      },
      async (res, touch) => {
        if (!res.ok) await readJson<void>(res);
        const text = await readTextArriving(res, touch);
        try {
          return JSON.parse(text) as unknown;
        } catch {
          throw new ReadalongMapError();
        }
      },
    );
    const map = parseReadalongMap(data);
    if (!map) throw new ReadalongMapError();
    return map;
  }
  /** The caller's place in a book's ebook; null when they have none there yet. `onClock` as
   * for `getProgress`. */
  async readingProgress(libraryId: number, path: string, signal?: AbortSignal, onClock?: OnClock) {
    const r = await this.request<ReadingProgressResponse>(
      'GET',
      `/libraries/${libraryId}/reading-progress`,
      { query: { path }, signal, onClock },
    );
    return r.reading_progress;
  }
  /** Save the caller's place in a book's ebook. The answer is the stored row (another
   * device's further place when this save diverged, see {@link ReadingProgressInput}),
   * with the place not kept as `other_place` on a diverged save. */
  saveReadingProgress(libraryId: number, path: string, input: ReadingProgressInput) {
    return this.request<ReadingProgressSaved>('PUT', `/libraries/${libraryId}/reading-progress`, {
      query: { path },
      body: input,
    });
  }

  /** The caller's own edit of a book's progress (capability `progress_edit`; see
   * {@link ProgressEdit}): mark it finished or unfinished, move the position, set or
   * clear the dates. Returns the stored progress, dates included. A 404 means no
   * progress and no book at the path; a 403 that it is outside the caller's access.
   * Only the edit's own fields are sent (the server decodes the body strictly, so a
   * spread `Progress` row would otherwise be a 400); `null` still clears a date. */
  async editProgress(
    libraryId: number,
    path: string,
    { finished, position, started_at, finished_at }: ProgressEdit,
  ) {
    const r = await this.request<ProgressSavedResponse>(
      'PATCH',
      `/libraries/${libraryId}/progress`,
      { query: { path }, body: { finished, position, started_at, finished_at } },
    );
    return r.progress;
  }

  async bookmarks(libraryId: number, path: string) {
    const r = await this.request<BookmarksResponse>('GET', `/libraries/${libraryId}/bookmarks`, {
      query: { path },
    });
    return r.bookmarks ?? [];
  }
  /** Bookmark a book at `position`. `label` and `clientId` are sent only when given, and
   * only a server with `annotations` takes a label, only one with `bookmark_client_id` a
   * `client_id` (the same one again answers 200 with the bookmark already made): an older
   * one rejects an unknown field with a 400, so prefer the `addBookmark` helper or
   * `useAddBookmark` (src/api/hooks.ts), which drop them there. */
  addBookmark(
    libraryId: number,
    path: string,
    position: number,
    note = '',
    label?: BookmarkLabel,
    clientId?: string,
  ) {
    return this.request<Bookmark>('POST', `/libraries/${libraryId}/bookmarks`, {
      query: { path },
      body: {
        position,
        note,
        ...(label === undefined ? {} : { label }),
        ...(clientId === undefined ? {} : { client_id: clientId }),
      },
    });
  }
  /** Edit one of the caller's bookmarks (capability `annotations`; see
   * {@link BookmarkPatch}) and return it whole. Someone else's, an unknown id, or one
   * on a book outside the caller's current access is a 404. Only the patch's own fields
   * are sent (the server decodes strictly, so a spread `Bookmark` would be a 400). */
  updateBookmark(id: number, { note, label }: BookmarkPatch) {
    return this.request<Bookmark>('PATCH', `/bookmarks/${id}`, { body: { note, label } });
  }
  deleteBookmark(id: number) {
    return this.request<void>('DELETE', `/bookmarks/${id}`);
  }
  /** One page of the caller's bookmarks across books, newest made first (capability
   * `annotations`; see {@link Page}). */
  myBookmarks(page: PageQuery = {}, signal?: AbortSignal) {
    return this.page<MyBookmark, 'bookmarks'>('/me/bookmarks', 'bookmarks', page, signal);
  }

  async notes(libraryId: number, path: string) {
    const r = await this.request<NotesResponse>('GET', `/libraries/${libraryId}/notes`, {
      query: { path },
    });
    return r.notes ?? [];
  }
  addNote(libraryId: number, path: string, body: string, position = 0) {
    return this.request<Note>('POST', `/libraries/${libraryId}/notes`, {
      query: { path },
      body: { body, position },
    });
  }
  /** Edit one of the caller's notes (capability `annotations`; see {@link NotePatch})
   * and return it whole, with its new `updated_at`. Someone else's, an unknown id, or one
   * on a book outside the caller's current access is a 404. Only the patch's own fields
   * are sent. */
  updateNote(id: number, { body, position }: NotePatch) {
    return this.request<Note>('PATCH', `/notes/${id}`, { body: { body, position } });
  }
  deleteNote(id: number) {
    return this.request<void>('DELETE', `/notes/${id}`);
  }
  /** One page of the caller's notes across books, newest made first (capability
   * `annotations`; see {@link Page}). */
  myNotes(page: PageQuery = {}, signal?: AbortSignal) {
    return this.page<MyNote, 'notes'>('/me/notes', 'notes', page, signal);
  }

  /** GET one page of an across-books list and normalize its `{ <key>: rows,
   * next_cursor? }` envelope to a {@link Page} (a null array reads as none). */
  private async page<T, K extends string>(
    path: string,
    key: K,
    { limit, cursor }: PageQuery,
    signal?: AbortSignal,
  ): Promise<Page<T>> {
    const r = await this.request<PageResponse<K, T>>('GET', path, {
      query: { limit, cursor },
      signal,
    });
    return r.next_cursor
      ? { items: r[key] ?? [], next_cursor: r.next_cursor }
      : { items: r[key] ?? [] };
  }

  // --- Favourites ----------------------------------------------------------
  // A single cross-library list feeds the per-row hearts, the Favourites shelf,
  // and the home section. A server without the endpoint (older build) yields []
  // so the UI degrades gracefully rather than erroring.
  async favourites(signal?: AbortSignal) {
    try {
      const r = await this.request<FavouritesResponse>('GET', '/me/favourites', {
        signal,
      });
      return r.favourites ?? [];
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return [];
      throw e;
    }
  }
  addFavourite(libraryId: number, path: string) {
    return this.request<void>('POST', `/libraries/${libraryId}/favourites`, { query: { path } });
  }
  removeFavourite(libraryId: number, path: string) {
    return this.request<void>('DELETE', `/libraries/${libraryId}/favourites`, { query: { path } });
  }

  // --- Up next (capability `queue`) ----------------------------------------
  // The caller's queue, in order, at most 500 books. Every write answers with the
  // whole stored queue, so the caller reconciles with what the server kept.
  async queue(signal?: AbortSignal) {
    const r = await this.request<QueueResponse>('GET', '/me/queue', { signal });
    return r.queue;
  }
  /** Replace the whole queue with `items`, in this order. Duplicates collapse (the
   * first wins) and an entry that is not an indexed book inside the caller's access
   * is skipped, not an error. More than 500 items is a 400. Every stored entry not
   * listed is deleted, including the caller's hidden ones (outside their current
   * access, which a read leaves out but keeps): to move one book, use
   * {@link addToQueue} with a `position`, which leaves hidden entries alone. */
  async setQueue(items: BookRef[]) {
    const r = await this.request<QueueResponse>('PUT', '/me/queue', {
      body: { items: bareRefs(items) },
    });
    return r.queue;
  }
  /** Queue one book (a part/disc path queues its book). `position` is a 0-based index
   * in the queue as this caller sees it (absent or past the end: the end). A book already queued moves
   * to `position` when one is given, else stays. A full queue is a 409 (`queue_full`). */
  async addToQueue(libraryId: number, path: string, position?: number) {
    const r = await this.request<QueueResponse>('POST', '/me/queue', {
      body: { library_id: libraryId, path, position },
    });
    return r.queue;
  }
  /** Remove one book from the queue (idempotent, 204). Exact path, unlike an add: pass
   * the entry's own `path` (a part/disc path the add resolved removes nothing). */
  removeFromQueue(libraryId: number, path: string) {
    return this.request<void>('DELETE', '/me/queue', { query: { library_id: libraryId, path } });
  }

  // --- Collections (capability `collections`) -------------------------------
  // Owned by the caller or shared with them read-only. A collection that is neither
  // is a 404; a viewer's write is a 403 (`not_owner`).
  /** Owned collections first, then those shared with the caller, each newest first. */
  async collections(signal?: AbortSignal) {
    const r = await this.request<CollectionsResponse>('GET', '/me/collections', {
      signal,
    });
    return r.collections;
  }
  /** Create a collection. Over 100 owned is a 409 (`collections_full`); a bad name a
   * 400. Only `name` and `description` are sent (the server decodes strictly). */
  async createCollection({ name, description }: CollectionInput) {
    const r = await this.request<CollectionResponse>('POST', '/me/collections', {
      body: { name, description },
    });
    return r.collection;
  }
  /** A collection and its items in order, limited to the caller's own access. */
  collection(id: number, signal?: AbortSignal) {
    return this.request<CollectionDetail>('GET', `/me/collections/${id}`, { signal });
  }
  /** Rename it or change its description (owner only). Only `name` and `description`
   * are sent (the server decodes strictly, so a spread `Collection` would otherwise be a
   * 400); an absent one is left as it is. */
  async updateCollection(id: number, { name, description }: CollectionPatch) {
    const r = await this.request<CollectionResponse>('PATCH', `/me/collections/${id}`, {
      body: { name, description },
    });
    return r.collection;
  }
  /** The owner deletes the collection; a viewer leaves it (only their share goes). */
  deleteCollection(id: number) {
    return this.request<void>('DELETE', `/me/collections/${id}`);
  }
  /** Replace the items (owner only), with the queue's rules: duplicates collapse, an
   * entry that is not an indexed book in the caller's access is skipped, and every
   * stored item not listed is deleted, the caller's hidden ones included (to move one
   * book, use {@link addCollectionItem} with a `position`). More than 1000 is a 400.
   * Returns the stored detail. */
  setCollectionItems(id: number, items: BookRef[]) {
    return this.request<CollectionDetail>('PUT', `/me/collections/${id}/items`, {
      body: { items: bareRefs(items) },
    });
  }
  /** Add one book (owner only), placed like {@link addToQueue}. A full collection is
   * a 409 (`collection_full`). Returns the stored detail. */
  addCollectionItem(id: number, libraryId: number, path: string, position?: number) {
    return this.request<CollectionDetail>('POST', `/me/collections/${id}/items`, {
      body: { library_id: libraryId, path, position },
    });
  }
  /** Remove one book (owner only; idempotent, 204). Exact path, unlike an add: pass the
   * item's own `path`. */
  removeCollectionItem(id: number, libraryId: number, path: string) {
    return this.request<void>('DELETE', `/me/collections/${id}/items`, {
      query: { library_id: libraryId, path },
    });
  }
  /** Replace who the collection is shared with (owner only, at most 50). An id that is
   * not a share target rejects the whole request (400 `unknown user`); a demo owner
   * gets a 403. */
  async setCollectionShares(id: number, userIds: number[]) {
    const r = await this.request<CollectionResponse>('PUT', `/me/collections/${id}/shares`, {
      body: { user_ids: userIds },
    });
    return r.collection;
  }
  /** The users the caller can share with, by username. A demo account gets a 403. */
  async shareTargets(signal?: AbortSignal) {
    const r = await this.request<ShareTargetsResponse>('GET', '/me/share-targets', {
      signal,
    });
    return r.users;
  }

  // --- Ratings (capability `ratings`) --------------------------------------
  /** The caller's rating of exactly this path, or null when there is none. */
  async rating(libraryId: number, path: string, signal?: AbortSignal) {
    const r = await this.request<RatingResponse>('GET', `/libraries/${libraryId}/rating`, {
      query: { path },
      signal,
    });
    return r.rating ?? null;
  }
  /** Rate a book 1-5 with an optional note (at most 500 characters, trimmed). The
   * PUT replaces the whole rating, so leaving `note` out clears a saved note. A
   * part/disc path rates its book: the returned rating carries the book's own path. */
  async setRating(libraryId: number, path: string, rating: RatingValue, note?: string) {
    const r = await this.request<RatingSavedResponse>('PUT', `/libraries/${libraryId}/rating`, {
      query: { path },
      body: { rating, note },
    });
    return r.rating;
  }
  /** Remove the caller's rating of exactly this path (idempotent, 204): unlike a rate,
   * a part/disc path is not resolved, so pass the path the rating came back with. */
  deleteRating(libraryId: number, path: string) {
    return this.request<void>('DELETE', `/libraries/${libraryId}/rating`, { query: { path } });
  }
  /** Every rating the caller can still see, newest change first. */
  async myRatings(signal?: AbortSignal) {
    const r = await this.request<RatingsResponse>('GET', '/me/ratings', {
      signal,
    });
    return r.ratings;
  }

  // --- Your listening (capability `user_stats`) -----------------------------
  // `range` defaults to `30d` on the server when omitted (see StatsRange).
  /** The caller's own listening stats for a period. */
  async myStats(range?: StatsRange, signal?: AbortSignal) {
    const r = await this.request<UserStatsResponse>('GET', '/me/stats', {
      query: { range },
      signal,
    });
    return r.stats;
  }
  /** The caller's listening day by day for a period. */
  myListening(range?: StatsRange, signal?: AbortSignal) {
    return this.request<MyListening>('GET', '/me/listening', { query: { range }, signal });
  }
  /** The caller's yearly goal (null when unset) and this year's finished books. */
  listeningGoal(signal?: AbortSignal) {
    return this.request<ListeningGoalStatus>('GET', '/me/goal', { signal });
  }
  /** Set the goal: books finished per year, 1-1000 (else a 400). */
  setListeningGoal(booksPerYear: number) {
    return this.request<ListeningGoalStatus>('PUT', '/me/goal', {
      body: { books_per_year: booksPerYear },
    });
  }
  /** Clear the goal (idempotent, 204). */
  clearListeningGoal() {
    return this.request<void>('DELETE', '/me/goal');
  }

  // --- My devices (capability `my_devices`) --------------------------------
  /** The caller's own live sessions and API keys, most recently seen first. */
  async myDevices(signal?: AbortSignal) {
    const r = await this.request<MyDevicesResponse>('GET', '/me/devices', {
      signal,
    });
    return r.devices;
  }
  /** Sign out one of the caller's own devices. `current: true` means it was this very
   * token, which every later request is refused with (the caller signs out locally).
   * Someone else's, unknown or already revoked is a 404. Don't use it for the device
   * the caller is on (its row has `current: true`): the token would be dead before the
   * app's own sign-out could save the final position and the queued progress; sign out
   * of the connection the usual way instead.
   *
   * `alsoMembers` (capability `household_members` only: an older server ignores it) also
   * signs out the caller's household members signed in on that device (its
   * `member_sign_ins`), counted in the answer's `members_signed_out`. */
  revokeMyDevice(id: number, opts: { alsoMembers?: boolean } = {}) {
    return this.request<MyDeviceRevoked>('DELETE', `/me/devices/${id}`, {
      query: opts.alsoMembers ? { also_members: 1 } : undefined,
    });
  }

  // --- Household members (capability `household_members`) --------------------
  /** Whether the caller may add members, the most they may have, and the members they
   * manage (oldest first). Never refused for a signed-in session: a member or demo caller
   * reads `allowed: false` with a `reason` and no members. */
  async members(signal?: AbortSignal): Promise<HouseholdMembers> {
    const r = await this.request<HouseholdMembers>('GET', '/me/household/members', {
      signal,
    });
    return { ...r, members: r.members ?? [] };
  }
  /** Add a member (201). With `sign_in_here` the answer carries their session on this
   * device (addresses cleaned, as a sign-in's are). Refused with a coded 403 when adding
   * is not allowed (`feature_off`, `not_allowed`, a member or demo caller) and a 409 at
   * the cap (`member_limit`); a 400 for a bad name or a collection that isn't the
   * caller's. */
  async addMember(body: AddMemberBody): Promise<AddMemberResult> {
    const r = await this.request<AddMemberResult>('POST', '/me/household/members', { body });
    return r.session ? { ...r, session: withCleanAddresses(r.session) } : r;
  }
  /** Sign one of the caller's members in on this device (201): their session, named
   * after this device. */
  memberSession(id: number) {
    return this.request<AuthSession>('POST', `/me/household/members/${id}/session`).then(
      withCleanAddresses,
    );
  }
  /** A single-use pairing (QR, 10 minutes) for one of the caller's members to sign in on
   * their own device. */
  memberPairing(id: number) {
    return this.request<PairingPayload>('POST', `/me/household/members/${id}/pair`).then(
      withCleanAddresses,
    );
  }
  /** One member's signed-in devices (sessions and API keys); `current` is always false. */
  async memberDevices(id: number, signal?: AbortSignal): Promise<MyDevice[]> {
    const r = await this.request<MyDevice[] | null>('GET', `/me/household/members/${id}/devices`, {
      signal,
    });
    return r ?? [];
  }
  /** Sign a member out of one device (204). A device that isn't theirs is a 404. */
  revokeMemberDevice(id: number, deviceId: number) {
    return this.request<void>('DELETE', `/me/household/members/${id}/devices/${deviceId}`);
  }
  /** Change a member's name, kind, access or shared collections; answers the member. */
  updateMember(id: number, body: UpdateMemberBody) {
    return this.request<HouseholdMember>('PATCH', `/me/household/members/${id}`, { body });
  }
  /** Delete a member's account and everything it keeps (204). */
  deleteMember(id: number) {
    return this.request<void>('DELETE', `/me/household/members/${id}`);
  }
  /** One member's live e-reader tokens, newest first (capability `kosync`, v2.8.0 B3). */
  async memberReaderTokens(id: number, signal?: AbortSignal): Promise<ReaderToken[]> {
    const r = await this.request<MemberReaderTokensResponse>(
      'GET',
      `/me/household/members/${id}/reader-tokens`,
      { signal },
    );
    return r.readers ?? [];
  }
  /** End one of a member's e-reader tokens (204). A token that isn't that member's live
   * e-reader token is a 404. */
  revokeMemberReaderToken(id: number, tokenId: number) {
    return this.request<void>('DELETE', `/me/household/members/${id}/reader-tokens/${tokenId}`);
  }

  // --- Listening in the house (capability `household`) ---------------------
  /** Whether the caller shares what they are listening to with the house. */
  household(signal?: AbortSignal) {
    return this.request<HouseholdSettings>('GET', '/me/household', { signal });
  }
  /** Share (or stop sharing) what the caller is listening to; answers as GET. A demo
   * account is refused with a 403. */
  setHousehold(share: boolean) {
    return this.request<HouseholdSettings>('PUT', '/me/household', {
      body: { share_listening: share },
    });
  }
  /** What the other people who share are listening to (`[]` unless the caller shares). */
  async houseListening(signal?: AbortSignal): Promise<HouseListening> {
    const r = await this.request<HouseListening>('GET', '/household/listening', { signal });
    return { ...r, listening: r.listening ?? [] };
  }

  // --- Upcoming releases (capability `upcoming`, Track U1) -------------------
  /** The caller's preorders, recent releases and missing volumes in the series they hold
   * (`items` never null). 404 `metadata_off` / `upcoming_off` while off, 403 `kid_account`
   * for a kid: the flag is false in each case, so a client that honours it never asks. */
  async upcoming(signal?: AbortSignal): Promise<UpcomingResponse> {
    const r = await this.request<UpcomingResponse>('GET', '/me/upcoming', { signal });
    return { ...r, items: r.items ?? [] };
  }
  /** Whether the caller has a calendar link (capability `upcoming_calendar`, Track U3).
   * Session or API key; 403 `kid_account` for a kid, 404 `metadata_off` / `upcoming_off`
   * while off. */
  upcomingCalendar(signal?: AbortSignal) {
    return this.request<UpcomingCalendarStatus>('GET', '/me/upcoming/calendar', { signal });
  }
  /** Make the caller's calendar link (201), revoking their previous one. The session only:
   * an API key is refused (403), a kid (403 `kid_account`) and a demo account (403
   * `demo_account`) too. The answer's `path` holds the secret: see
   * {@link UpcomingCalendarLink}. */
  mintUpcomingCalendar() {
    return this.request<UpcomingCalendarLink>('POST', '/me/upcoming/calendar');
  }
  /** Turn the caller's calendar link off (204; idempotent). The session only. */
  deleteUpcomingCalendar() {
    return this.request<void>('DELETE', '/me/upcoming/calendar');
  }
  /** The URL of an upcoming item's community cover served by this server (capability
   * `upcoming_covers`): a JPEG of the `cover_url` the caller's own `/me/upcoming` list hands
   * out for `workId` (any other work is a 404), with the media token. `size` defaults to the
   * server's 320. `version` is appended as `v` purely as a cache buster (the server ignores
   * it), like {@link coverUrl}'s; `UpcomingCover` passes a hash of the item's `cover_url`. */
  upcomingCoverUrl(workId: string, opts?: { size?: CoverSize; version?: string }) {
    return this.apiUrl('/me/upcoming/cover', {
      work: workId,
      size: opts?.size,
      v: opts?.version || undefined,
      ...this.mediaTokenQuery(),
    });
  }

  // --- Person portraits (capability `person_portraits`) ---------------------
  /** The people in the caller's books that have a portrait (`people` never null). The
   * server scopes it to the books the caller can see. */
  async personPortraits(signal?: AbortSignal): Promise<PersonPortraitsResponse> {
    const r = await this.request<PersonPortraitsResponse>('GET', '/people/portraits', { signal });
    return { ...r, people: r.people ?? [] };
  }
  /** What the community catalogue says of the person credited as `name` in `role`
   * (capability `person_descriptions`). Null when the server has nothing for that name in
   * the caller's books (its own 404, not a proxy's). */
  async personProfile(
    role: PortraitRole,
    name: string,
    signal?: AbortSignal,
  ): Promise<PersonProfile | null> {
    try {
      return await this.request<PersonProfile>('GET', '/people/profile', {
        query: { name, role },
        signal,
      });
    } catch (e) {
      if (e instanceof ApiError && e.status === 404 && e.fromServer) return null;
      throw e;
    }
  }
  /** The URL of a person's portrait in `style`, served by this server (`GET /meta/portrait`):
   * a square JPEG of a portrait `/people/portraits` lists (anything else is a 404), with the
   * media token. The device never contacts the image's own host. `version` is the style's
   * version from that list, appended as `v` purely as a cache buster, like
   * {@link coverUrl}'s. */
  portraitUrl(
    personId: string,
    style: PortraitStyle,
    opts?: { size?: PortraitSize; version?: string },
  ) {
    return this.apiUrl('/meta/portrait', {
      person: personId,
      style,
      size: opts?.size,
      v: opts?.version || undefined,
      ...this.mediaTokenQuery(),
    });
  }

  // --- Casting (capability `cast`) -------------------------------------------
  /** Mint a cast token for the book at `path` (a part path covers its whole book): the
   * `?token=` for the cover and stream URLs a Cast receiver loads, in place of the
   * session token. 403 outside the caller's access, 404 for no such book; an API-key
   * client is refused (403). */
  castToken(libraryId: number, path: string) {
    return this.request<CastToken>('POST', '/cast/token', {
      body: { library_id: libraryId, path },
    });
  }

  // --- The Bridge (capability `bridge`; admin only: a non-admin gets a 403) -------------
  /** A book's Bridge jobs, every kind, newest first (the first page: up to 50). `path` is
   * matched exactly against the job's, which is the book's own path (`rel_path`). */
  async bridgeJobs(libraryId: number, path: string, signal?: AbortSignal): Promise<BridgeJob[]> {
    const r = await this.request<BridgeJobList>('GET', '/admin/bridge/jobs', {
      query: { library_id: libraryId, path },
      signal,
    });
    return r.jobs ?? [];
  }
  /** Queue a job (201), or get the open one already queued for that kind and book (200):
   * the answer is the job either way. Refused with a 409 `library_not_writable` when the
   * Bridge can't write the library, a 409 `kind_unavailable` when it doesn't offer the
   * kind, a 409 `detect_open` for a generate job while a `chapters.detect` job is queued or
   * working for the book (Bridge Phase 1d), a 409 `contribute_open` for one while a
   * `sidecars.contribute` job is queued or working for it (Phase 2b; a queued one held while
   * the Contributions module is off gives way and is cancelled), a 404 for no such book
   * and a 400 for params the kind refuses. A `readalong.align` job (Bridge Phase 3c, params
   * `{}`) is refused 409 `no_ebook` for a book without an ebook, and 409 `generate_open` /
   * `detect_open` while one of those is open for the book; a generate or detect job, 409
   * `readalong_open` while a read-along job is. */
  queueBridgeJob(job: BridgeJobRequest) {
    return this.request<BridgeJob>('POST', '/admin/bridge/jobs', { body: job });
  }
  /** Cancel a job: at once while it is queued or parked, else the Bridge is asked to stop
   * (`cancel_requested`). Answers the job; a 409 when it already ended. */
  cancelBridgeJob(id: number) {
    return this.request<BridgeJob>('POST', `/admin/bridge/jobs/${id}/cancel`);
  }
  /** One Bridge job by its id (any kind): how a job with no book (a `librivox.fetch`) is
   * followed. A 404 once it is gone (deleted with its library). */
  bridgeJob(id: number, signal?: AbortSignal) {
    return this.request<BridgeJob>('GET', `/admin/bridge/jobs/${id}`, { signal });
  }
  /** What generating `kind` for a book would take (the confirmation): its source, the
   * transcription hours, the expected agent cost, what the book already has, the earlier
   * books of its series without recaps and any open job. A 404 for no such book, a 409
   * `kind_unavailable` when the Bridge doesn't offer the kind. What the book and the
   * earlier ones have is asked of the community metadata service, so it gets the
   * server's budget (`UPSTREAM_TIMEOUT_MS`). */
  bridgeEstimate(libraryId: number, path: string, kind: string, signal?: AbortSignal) {
    return this.request<BridgeEstimate>('GET', '/admin/bridge/estimate', {
      query: { library_id: libraryId, path, kind },
      signal,
      timeoutMs: Math.max(this.timeoutMs, UPSTREAM_TIMEOUT_MS),
    });
  }
  /** What making a book's read-along would take (Bridge Phase 3c, `kind=readalong.align`):
   * the most transcription, whether the Bridge can write the library, the book's ebook, its
   * read-along now and the open job a new one would be or wait for. A 404 for no such book,
   * a 409 `kind_unavailable` when the Bridge doesn't offer the kind. Its read-along now may
   * need the ebook hashed first (once, when the scan has not yet), so it gets
   * `bridgeEstimate`'s budget. */
  readalongEstimate(libraryId: number, path: string, signal?: AbortSignal) {
    return this.request<ReadalongEstimate>('GET', '/admin/bridge/estimate', {
      query: { library_id: libraryId, path, kind: READALONG_ALIGN },
      signal,
      timeoutMs: Math.max(this.timeoutMs, UPSTREAM_TIMEOUT_MS),
    });
  }

  // --- Managed modules (admin only: a non-admin gets a 403) ------------------------------
  /** Each managed module's toggle and where it stands with the Bridge: why a module flag
   * on `/server` is off. A 404 from a server older than the modules. */
  async adminModules(signal?: AbortSignal): Promise<AdminModules> {
    const r = await this.request<AdminModules>('GET', '/admin/modules', { signal });
    return { modules: r.modules ?? [] };
  }

  // --- Add from LibriVox (LibriVox L6; admin only: a non-admin gets a 403) ---------------
  // The community metadata database's LibriVox works (never librivox.org): 404
  // `metadata_off` while the lookup is off, 502 when the metadata service can't answer. The
  // reads ask the metadata service, so they get the server's budget (`UPSTREAM_TIMEOUT_MS`).

  /** The works with a LibriVox recording matching `q`, best first (the server's default
   * 20; it also takes `lang` and `limit`, which the player never sends). A 400 for a blank
   * or long `q`. */
  async librivoxSearch(q: string, signal?: AbortSignal): Promise<LibrivoxSearchResult> {
    const r = await this.request<LibrivoxSearchResult>('GET', '/admin/librivox/search', {
      query: { q },
      signal,
      timeoutMs: Math.max(this.timeoutMs, UPSTREAM_TIMEOUT_MS),
    });
    return { results: r.results ?? [] };
  }
  /** A work and its LibriVox recordings: where each is on this server already
   * (`in_library`) and its open `librivox.fetch` (`job`, null for none). A 404 `not_found`
   * for an unknown work, a 400 for a malformed id. */
  librivoxWork(id: string, signal?: AbortSignal) {
    return this.request<LibrivoxWork>('GET', '/admin/librivox/work', {
      query: { id },
      signal,
      timeoutMs: Math.max(this.timeoutMs, UPSTREAM_TIMEOUT_MS),
    });
  }
  /** Add a LibriVox project to a books library: the Bridge's `librivox.fetch` (202 with
   * the queued job, or the open one for the same library and project). Refused 409
   * `in_library` (the recording is on this server already, in any library), 409
   * `not_book_library` (a podcast library), 409 `kind_unavailable` (no Bridge paired, or
   * one that doesn't run it), 409 `library_not_writable`, 404 `not_found` (no such
   * project), a bare 404 for no such library. */
  librivoxFetch(libraryId: number, librivoxId: number) {
    return this.request<LibrivoxFetchAnswer>('POST', '/admin/librivox/fetch', {
      body: { library_id: libraryId, librivox_id: librivoxId },
      timeoutMs: Math.max(this.timeoutMs, UPSTREAM_TIMEOUT_MS),
    });
  }

  /** A book's listening spans, newest first: the server's default 100, or up to `limit`
   * (it caps at 500). */
  async history(libraryId: number, path: string, limit?: number) {
    const r = await this.request<HistoryResponse>('GET', `/libraries/${libraryId}/history`, {
      query: { path, limit },
    });
    return r.history ?? [];
  }
  /** One page of the caller's listening spans across books, newest ended first (see
   * {@link Page}). Every server has this route: one without `annotations` ignores
   * `cursor`, never sends `next_cursor` (so its answer is one page, the newest `limit`)
   * and leaves out each row's `book`. */
  allHistory(page: PageQuery = {}, signal?: AbortSignal) {
    return this.page<HistoryEntry, 'history'>('/me/history', 'history', page, signal);
  }
  /** Record a listening span. `keepalive`: sent as the page goes (web, a tab closing),
   * the request outliving it. */
  addHistory(
    libraryId: number,
    path: string,
    span: { from_pos: number; to_pos: number; started_at: string; ended_at: string },
    { keepalive = false }: { keepalive?: boolean } = {},
  ) {
    return this.request<void>('POST', `/libraries/${libraryId}/history`, {
      query: { path },
      body: span,
      keepalive,
    });
  }
}
