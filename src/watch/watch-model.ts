import type { Book, PairingPayload, ServerAddresses, User } from '@/api/types';
import { isKidAccount } from '@/lib/account';
import { connectionIdOf, serverIdOf, usableUserId } from '@/lib/connection-id';
import { mergeAddresses } from '@/lib/server-address';
import { randomUUID } from '@/lib/random';
import { serverDisplayName } from '@/lib/server-display-name';
import { isRecord } from '@/lib/storage-keys';

/**
 * The phone's side of the phone-watch message contract and the rules around it, pure. The
 * watch's side is targets/watch/Core/PhoneMessages.swift (Apple Watch) and
 * wear-core's PhoneMessages.kt (Wear OS): a field changed here changes there, with tests on both.
 * Every message carries `v: 1`; a newer one is ignored, and so is a field a watch does not know.
 * Every message also carries `sent_at` (RFC 3339): on Wear OS it makes each send a new Data Layer
 * item (an identical one sends nothing) and is echoed in the watch's receipt. A `book` and a
 * `remove` also carry `asked_at` (RFC 3339, fe#219): when the listener asked for it, which a
 * `remove` sent again keeps from the first. A watch keeps a book's as when its copy was added
 * (`added_at` in `watch-state`), and a `remove` takes only a copy added no later than it was asked,
 * so a copy that came back since stays. An older watch reads neither.
 */
const WATCH_MESSAGE_VERSION = 1;

/** The pairing token's life when it is minted for a watch: the most the server gives, since a
 * `transferUserInfo` waits until the watch is in reach. */
export const WATCH_PAIR_TTL_SECONDS = 600;

/** A book sent while a pair is on its way needs no second one, unless that one has less than
 * this left (it would run out before the watch has signed in). */
const PAIR_REUSE_MARGIN_MS = 60_000;

/** The server's rendition kind for a watch (`ServerInfo.renditions`). */
const WATCH_RENDITION = 'watch';

/** About 22 MB per audio hour: the watch's estimate for a rendition of unknown size
 * (`RenditionPlan.BYTES_PER_SECOND` in both watch cores). */
export const WATCH_RENDITION_BYTES_PER_SECOND = 22_000_000 / 3600;

type PairMessage = {
  v: typeof WATCH_MESSAGE_VERSION;
  type: 'pair';
  server_id: string;
  server_name: string;
  user_id: number;
  user_name: string;
  base_url: string;
  server_url: string;
  addresses: ServerAddresses;
  pairing_token: string;
  /** Safe to echo in a refusal. The pairing token never comes back in watch-state. */
  pair_id: string;
  password_epoch?: string;
  /** RFC 3339. Past it the watch tries nothing and asks to send again. */
  expires_at: string;
  phone_name: string;
  /** RFC 3339, when this phone sent it. */
  sent_at: string;
};

type BookMessage = {
  v: typeof WATCH_MESSAGE_VERSION;
  type: 'book';
  server_id: string;
  user_id: number;
  library_id: number;
  path: string;
  title: string;
  author?: string;
  /** Apple Watch only. Digest of the verified stored files in play order. */
  original_files_sha256?: string;
  /** RFC 3339, when Send was tapped (the ledger row's `sent_at`). */
  asked_at: string;
  sent_at: string;
};

type RemoveMessage = {
  v: typeof WATCH_MESSAGE_VERSION;
  type: 'remove';
  server_id: string;
  user_id: number;
  library_id: number;
  path: string;
  /** RFC 3339, when Remove was first tapped for the copy it is about, never before that copy's own
   * stamp (`removeAskedAt`). */
  asked_at: string;
  sent_at: string;
};

const WATCH_BOOK_STATES = ['queued', 'preparing', 'downloading', 'ready', 'failed'] as const;
type WatchBookState = (typeof WATCH_BOOK_STATES)[number];

/** What a download on its way waits for (`DownloadWait` on the watch). */
const WATCH_WAITS = ['connection', 'server', 'wifi'] as const;
export type WatchWait = (typeof WATCH_WAITS)[number];

export type WatchBook = {
  library_id: number;
  path: string;
  title: string;
  state: WatchBookState;
  bytes?: number;
  /** How far a download on its way has come (fe#241), all optional: older watches can omit them. While downloading, the share of its audio on the watch (0-99, in steps
   * of 5). */
  progress?: number;
  /** While preparing or downloading: how many of its files the server has ready, of how many. */
  files_ready?: number;
  files_total?: number;
  /** While preparing or downloading: what it waits for. */
  waiting?: WatchWait;
  /** Epoch ms of when this copy was added: the phone's `asked_at` for a book it sent, the watch's
   * clock for its own Download button (fe#219). Older watches can omit it. */
  added_at?: number;
};

/** `watch-state`: what the watch last said about itself. An Apple Watch also sends `launch_id`, new
 * at each launch so WatchConnectivity never drops its first state as unchanged; it is not read. */
export type WatchState = {
  signed_in: boolean;
  original_downloads?: true;
  received_pair_id?: string;
  rejected_pair_id?: string;
  password_epoch?: string;
  server_id?: string;
  user_id?: number;
  books: WatchBook[];
  unsent_events: number;
  couldnt_sync: number;
  last_sync_at?: string;
};

/** A `book` or `remove` the link still holds, or (`failed`, Apple Watch only) could not deliver.
 * On Wear OS it is the phone's own Data Layer item, there until the watch app has taken it. */
export type WatchTransfer = {
  type: 'book' | 'remove';
  /** `<server_id>.<user_id>`, the account it names. */
  account: string;
  library_id: number;
  path: string;
  failed: boolean;
};

/** What the phone knows of its watch. With no watch link (web, a phone without Play services)
 * never `paired`.
 * `watchId` names this very watch, null where there is no app on it to name. */
export type WatchStatus = {
  paired: boolean;
  installed: boolean;
  state: WatchState | null;
  watchId: string | null;
  transfers: WatchTransfer[];
};

export const NO_WATCH: WatchStatus = {
  paired: false,
  installed: false,
  state: null,
  watchId: null,
  transfers: [],
};

/** Which watch a phone pairs with: an iPhone an Apple Watch, an Android phone a Wear OS watch.
 * Only the wording differs (`watchWording`). */
export type WatchKind = 'apple' | 'wear';

/** The watch a phone of this platform pairs with. */
export function watchKindOf(os: string): WatchKind {
  return os === 'android' ? 'wear' : 'apple';
}

/** The platform's way to the watch (`link.ts` for web, `link.native.ts` for iOS and Android). */
export type WatchLink = {
  supported: boolean;
  kind: WatchKind;
  read: () => Promise<WatchStatus>;
  /** Told of every change, for as long as the app runs. */
  subscribe: (listener: (status: WatchStatus) => void) => void;
  /** Answers once the pair is ahead of anything sent after it. */
  sendPair: (message: PairMessage) => Promise<void>;
  /** Cancel the undelivered pair for the canonical watch account. */
  cancelPair?: (account: string) => Promise<void>;
  isAAC?: (url: string, headers: Record<string, string>) => Promise<boolean>;
  sendBook: (message: BookMessage) => Promise<void>;
  sendRemove: (message: RemoveMessage) => Promise<void>;
  /** Wear OS only: open AudioSilo's Play listing on the watch. */
  openInstallOnWatch?: () => Promise<void>;
};

/** Where there is no way to a watch. */
export const NO_WATCH_LINK: WatchLink = {
  supported: false,
  kind: 'apple',
  read: async () => NO_WATCH,
  subscribe: () => {},
  sendPair: async () => {},
  sendBook: async () => {},
  sendRemove: async () => {},
};

type WatchConnection = {
  id: string;
  serverId?: string;
  serverUrl: string;
  name: string;
  user: Pick<User, 'id' | 'username'>;
  addresses?: ServerAddresses;
};
type WatchAccount = Pick<WatchConnection, 'id' | 'serverId' | 'user'>;
type WatchUser = Pick<User, 'id' | 'is_demo' | 'member_kind'>;
export type WatchableBook = Pick<Book, 'rel_path' | 'title' | 'author'> &
  Partial<Pick<Book, 'codec'>>;

/** RFC 3339 for a message's times (epoch ms in). */
const rfc3339 = (ms: number) => new Date(ms).toISOString();

/** The `pair` message for `connection`, from a token just minted (`POST /auth/pair`).
 * `expiresAt` and `now` are epoch ms. `server_name` is the label the phone shows for this
 * connection (`serverDisplayName` over the saved names, as the watch card), never the payload's
 * fresh name: after a rename on the server the two would disagree (fe#233). */
export function buildPairMessage(
  payload: Pick<PairingPayload, 'base_url' | 'pairing_token' | 'addresses'>,
  connection: WatchConnection,
  phoneName: string,
  expiresAt: number,
  connections: readonly WatchConnection[] = [connection],
  now: number = Date.now(),
  passwordEpoch?: string,
): PairMessage {
  return {
    v: WATCH_MESSAGE_VERSION,
    type: 'pair',
    server_id: serverIdOf(connection),
    server_name: serverDisplayName(connection, connections),
    user_id: connection.user.id,
    user_name: connection.user.username,
    base_url: payload.base_url,
    server_url: connection.serverUrl,
    addresses: mergeAddresses(connection.addresses, payload.addresses) ?? {},
    pairing_token: payload.pairing_token,
    pair_id: randomUUID(),
    ...(passwordEpoch ? { password_epoch: passwordEpoch } : {}),
    expires_at: rfc3339(expiresAt),
    phone_name: phoneName,
    sent_at: rfc3339(now),
  };
}

/** The `book` message for one of `connection`'s books, asked for at `askedAt` (epoch ms, the
 * ledger row's `sent_at`). No nulls or undefined values: WatchConnectivity takes property lists
 * only. */
export function buildBookMessage(
  connection: WatchAccount,
  libraryId: number,
  book: WatchableBook,
  now: number = Date.now(),
  askedAt: number = now,
  originalFiles?: string,
): BookMessage {
  return {
    v: WATCH_MESSAGE_VERSION,
    type: 'book',
    server_id: serverIdOf(connection),
    user_id: connection.user.id,
    library_id: libraryId,
    path: book.rel_path,
    title: book.title,
    ...(originalFiles ? { original_files_sha256: originalFiles } : {}),
    ...(book.author ? { author: book.author } : {}),
    asked_at: rfc3339(askedAt),
    sent_at: rfc3339(now),
  };
}

/** The `remove` message for one of `connection`'s books (phone to watch only), asked for at
 * `askedAt` (epoch ms; a Remove asked again keeps the first one's, `removeAskedAt`). */
export function buildRemoveMessage(
  connection: WatchAccount,
  libraryId: number,
  path: string,
  now: number = Date.now(),
  askedAt: number = now,
): RemoveMessage {
  return {
    v: WATCH_MESSAGE_VERSION,
    type: 'remove',
    server_id: serverIdOf(connection),
    user_id: connection.user.id,
    library_id: libraryId,
    path,
    asked_at: rfc3339(askedAt),
    sent_at: rfc3339(now),
  };
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);
const count = (v: unknown): number => (typeof v === 'number' && v > 0 ? v : 0);
/** An RFC 3339 time as epoch ms, else nothing. */
const time = (v: unknown): number | undefined => {
  const ms = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(ms) ? ms : undefined;
};
/** A whole number from 0 to `max`, else nothing. */
const wholeUpTo = (v: unknown, max: number): number | undefined =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max ? v : undefined;

/** A book's optional "how far" fields, each only when it makes sense: a count of files ready
 * needs the total and is no more than it. */
function parseHowFar(b: Record<string, unknown>): Partial<WatchBook> {
  const total = wholeUpTo(b.files_total, Number.MAX_SAFE_INTEGER);
  const ready = total !== undefined && total > 0 ? wholeUpTo(b.files_ready, total) : undefined;
  const progress = wholeUpTo(b.progress, 99);
  const waiting = (WATCH_WAITS as readonly unknown[]).includes(b.waiting)
    ? (b.waiting as WatchWait)
    : undefined;
  return {
    ...(progress !== undefined ? { progress } : {}),
    ...(ready !== undefined ? { files_ready: ready, files_total: total } : {}),
    ...(waiting ? { waiting } : {}),
  };
}

/** A received `watch-state`; null for anything else or a newer version. A state a newer watch
 * app names reads as `queued`, a book without its ids is left out, and an optional field that
 * can't be read is left out alone. */
export function parseWatchState(raw: unknown): WatchState | null {
  if (!isRecord(raw) || raw.v !== WATCH_MESSAGE_VERSION || raw.type !== 'watch-state') return null;
  const books: WatchBook[] = [];
  for (const b of Array.isArray(raw.books) ? raw.books : []) {
    if (!isRecord(b) || typeof b.library_id !== 'number' || typeof b.path !== 'string') continue;
    const added = time(b.added_at);
    books.push({
      library_id: b.library_id,
      path: b.path,
      title: str(b.title) ?? b.path,
      state: (WATCH_BOOK_STATES as readonly unknown[]).includes(b.state)
        ? (b.state as WatchBookState)
        : 'queued',
      bytes: num(b.bytes),
      ...parseHowFar(b),
      ...(added !== undefined ? { added_at: added } : {}),
    });
  }
  return {
    signed_in: raw.signed_in === true,
    ...(raw.original_downloads === true ? { original_downloads: true } : {}),
    received_pair_id: str(raw.received_pair_id),
    rejected_pair_id: str(raw.rejected_pair_id),
    password_epoch: str(raw.password_epoch),
    server_id: str(raw.server_id),
    user_id: num(raw.user_id),
    books,
    unsent_events: count(raw.unsent_events),
    couldnt_sync: count(raw.couldnt_sync),
    last_sync_at: str(raw.last_sync_at),
  };
}

/** The snapshot's `outstanding`; an entry that doesn't name a book of an account is left out. */
export function parseTransfers(raw: unknown): WatchTransfer[] {
  const out: WatchTransfer[] = [];
  for (const t of Array.isArray(raw) ? raw : []) {
    if (
      !isRecord(t) ||
      (t.type !== 'book' && t.type !== 'remove') ||
      typeof t.server_id !== 'string' ||
      typeof t.user_id !== 'number' ||
      typeof t.library_id !== 'number' ||
      typeof t.path !== 'string'
    ) {
      continue;
    }
    out.push({
      type: t.type,
      account: connectionIdOf(t.server_id, t.user_id),
      library_id: t.library_id,
      path: t.path,
      failed: t.failed === true,
    });
  }
  return out;
}

/** The account a connection is on the watch (`<server_id>.<user_id>`), the id a ledger row and a
 * transfer go by whichever form the connection's own id is in. */
export function watchAccountOf(connection: WatchAccount): string {
  return connectionIdOf(serverIdOf(connection), connection.user.id);
}

/** The account the watch says it is signed in to (`<server_id>.<user_id>`), null when none. */
export function accountOnWatch(state: WatchState | null): string | null {
  return state?.signed_in && state.server_id
    ? connectionIdOf(state.server_id, state.user_id)
    : null;
}

/** Whether the watch says it is signed in to this very connection (`<server_id>.<user_id>`). */
export function signedInHere(state: WatchState | null, connection: WatchAccount): boolean {
  return (
    !!state?.signed_in &&
    state.server_id === serverIdOf(connection) &&
    state.user_id === connection.user.id
  );
}

/** Signed in here, and with the password stamp the phone holds for the account when there is one
 * (a password change ended every earlier watch session). */
export function signedInCurrently(
  state: WatchState | null,
  connection: WatchAccount,
  passwordEpoch?: string,
): boolean {
  return (
    signedInHere(state, connection) && (!passwordEpoch || state?.password_epoch === passwordEpoch)
  );
}

/** An older watch echoes no password stamp. It is trusted only as the same watch the phone's last
 * pair went to (`lastPair.watchId`), within this phone run. */
export function handedToOlderWatch(
  status: Pick<WatchStatus, 'state' | 'watchId'>,
  lastPair: { watchId: string | null } | undefined,
): boolean {
  return (
    status.state?.password_epoch === undefined &&
    !!status.watchId &&
    lastPair?.watchId === status.watchId
  );
}

/** The pair on its way once the watch says it is signed in to `here` (`accountOnWatch`): none when
 * it was for that account, which has landed and used its token. Matched by account, not by key: a
 * connection still under its legacy id (the bare `server_id`) keys its pair by that id, never
 * `here` (fe#322). A key no connection has is taken as the account it names. */
export function pairAfterSignIn(
  pairUntil: Readonly<Record<string, number>>,
  here: string | null,
  connections: readonly WatchAccount[],
): Readonly<Record<string, number>> {
  if (here === null) return pairUntil;
  const landed = Object.keys(pairUntil).some((id) => {
    const c = connections.find((x) => x.id === id);
    return (c ? watchAccountOf(c) : id) === here;
  });
  return landed ? {} : pairUntil;
}

/** What a book for this connection needs ahead of it. `pairUntil`: when the pair on its way runs
 * out, epoch ms, by connection id (at most one, `useWatchStore`).
 * - `busy`: another account's pair is on its way with time left (D5, fe#219). The watch takes
 *   that one first and signs in to it, so this book would only be held there for an account the
 *   watch has just left; it is refused instead, naming that connection.
 * - `pair`: the watch is not signed in here (as far as it last said) and no pair of this
 *   connection's on its way has over a minute left.
 * - `none`: it is signed in here, or this connection's pair is on its way. */
export function bookPairStep(
  state: WatchState | null,
  connection: WatchAccount & Pick<WatchConnection, 'id'>,
  pairUntil: Readonly<Record<string, number>>,
  now: number,
  passwordEpoch?: string,
): { step: 'none' | 'pair' } | { step: 'busy'; connectionId: string } {
  const other = Object.entries(pairUntil).find(
    ([id, until]) => id !== connection.id && now < until,
  );
  if (other) return { step: 'busy', connectionId: other[0] };
  if (signedInCurrently(state, connection, passwordEpoch)) return { step: 'none' };
  const until = pairUntil[connection.id];
  return { step: until === undefined || until - now <= PAIR_REUSE_MARGIN_MS ? 'pair' : 'none' };
}

/** Whether this account can sign a watch in: a kid's can't pair (403 `kid_account`), nor can a
 * demo's. A connection saved without a numeric user id can't be named to the watch until the
 * account page has read `/me`. */
function accountCanUseWatch(user: WatchUser) {
  return usableUserId(user) !== null && !user.is_demo && !isKidAccount(user);
}

/** The account page's watch card: a paired watch and an account that can use one. */
export function watchCardVisible(status: Pick<WatchStatus, 'paired'>, user: WatchUser): boolean {
  return status.paired && accountCanUseWatch(user);
}

/** The Downloads page's section: a paired watch with the app on it and an account that can use
 * one. */
export function watchSectionVisible(
  status: Pick<WatchStatus, 'paired' | 'installed'>,
  user: WatchUser,
): boolean {
  return status.paired && status.installed && accountCanUseWatch(user);
}

/** Whether the server can make what a watch plays (`renditions` holds `watch`). */
export function serverServesWatch(renditions: readonly string[] | undefined): boolean {
  return !!renditions?.includes(WATCH_RENDITION);
}

/** An Apple Watch that takes the original files of a book (`original_downloads`). */
export function takesOriginals(kind: WatchKind, state: WatchState | null): boolean {
  return kind === 'apple' && state?.original_downloads === true;
}

/** The book action Send to watch: a paired watch with the app installed, a server that serves
 * it (`renditions`, unknown while `/server` is) and an account that can use one. */
export function sendToWatchVisible(
  status: Pick<WatchStatus, 'paired' | 'installed'>,
  user: WatchUser,
  renditions: readonly string[] | undefined,
): boolean {
  return watchSectionVisible(status, user) && serverServesWatch(renditions);
}

export type WatchCardStatus =
  /** The watch has no AudioSilo yet. */
  | 'install'
  /** Nothing sent, and the watch is signed in to nothing. */
  | 'setup'
  /** A pair is on its way. */
  | 'sent'
  /** The pair sent ran out with the watch still not signed in here. */
  | 'expired'
  | 'signed-in'
  /** The watch is signed in to another account (a pair would replace it). */
  | 'other-account';

/** What the card says. `pairUntil`: when the pair last sent for this connection runs out. */
export function watchCardStatus(
  status: Pick<WatchStatus, 'installed' | 'state'>,
  connection: WatchAccount,
  pairUntil: number | undefined,
  now: number,
): WatchCardStatus {
  if (!status.installed) return 'install';
  if (signedInHere(status.state, connection)) return 'signed-in';
  if (pairUntil !== undefined) return now < pairUntil ? 'sent' : 'expired';
  return status.state?.signed_in ? 'other-account' : 'setup';
}

/** The texts that name the watch or say what it does by itself, by their Apple Watch key. A Wear
 * OS watch is "your watch" ("Wear OS watch" where a name is needed), never "Apple Watch", and it
 * takes what the phone sends with the app closed (its listener service wakes it), so it is never
 * asked to be opened. */
const WEAR_WORDING = {
  'account.watch.title': 'account.watch.titleWear',
  'account.watch.install': 'account.watch.installWear',
  'account.watch.setUp': 'account.watch.setUpWear',
  'account.watch.sent': 'account.watch.sentWear',
  'library.bookActions.sentToWatchPair': 'library.bookActions.sentToWatchPairWear',
  'downloads.watch.title': 'downloads.watch.titleWear',
  'downloads.watch.phase.delivered': 'downloads.watch.phase.deliveredWear',
  'downloads.watch.phase.remove-unconfirmed': 'downloads.watch.phase.removingWear',
  'downloads.watch.phase.removing': 'downloads.watch.phase.removingWear',
} as const;

export type WatchWordedKey = keyof typeof WEAR_WORDING;

/** The text key for this watch: `key` (worded for the Apple Watch) or its Wear OS twin. */
export function watchWording<K extends string>(
  kind: WatchKind,
  key: K,
): K | (typeof WEAR_WORDING)[WatchWordedKey] {
  return kind === 'wear' && Object.hasOwn(WEAR_WORDING, key)
    ? WEAR_WORDING[key as unknown as WatchWordedKey]
    : key;
}
