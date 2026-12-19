import type { ApiClient } from '@/api/client';
import { sameConnection } from '@/lib/connection-id';
import { getDeviceName } from '@/lib/device';
import { serverDisplayName } from '@/lib/server-display-name';
import { useSession, type Connection } from '@/stores/session';

import { watchLink } from './link';
import {
  hydrateLedger,
  ledgerRows,
  noteHandedOver,
  noteRemoving,
  noteSending,
  restoreRow,
  useWatchLedger,
} from './watch-ledger';
import {
  bookPairStep,
  buildBookMessage,
  buildPairMessage,
  buildRemoveMessage,
  handedToOlderWatch,
  signedInCurrently,
  takesOriginals,
  watchAccountOf,
  WATCH_PAIR_TTL_SECONDS,
  type WatchableBook,
} from './watch-model';
import { holdExpired, removeAskedAt, sameBook, watchCopyOf } from './watch-rows';
import {
  notePairSent,
  pairEpoch,
  passwordEpochFor,
  refreshWatch,
  useWatchStore,
} from './watch-store';

/** The watch link refused a message (no ApiError: the server was never the problem). */
export class WatchSendError extends Error {}

/** A book refused because the watch is being set up for another account (D5, fe#219): it would
 * sign in to that one first, and this book would only be held for an account it has just left.
 * `account` names that one as the watch card does, null when nothing here can (fe#322). */
export class WatchBusyError extends Error {
  constructor(readonly account: { user: string; server: string } | null) {
    super('The watch is being set up for another account');
  }
}

/** Read the ledger first: a row written before it has loaded would replace what is kept for the
 * whole watch. Best effort: unread, the rows still show for this run. */
const ledgerRead = () => hydrateLedger().catch(() => {});

const refused = (cause: unknown): never => {
  throw new WatchSendError('The watch link refused the message', { cause });
};

type Pairing = { sending: Promise<void>; epoch: number };

/** Removal or a password change invalidates work already queued as well as a mint in flight. */
function checkEpoch(connection: Connection, epoch: number) {
  if (pairEpoch(connection.id) !== epoch)
    throw new WatchSendError('This watch sign-in is no longer current');
}

async function mintAndSendPair(
  api: Pick<ApiClient, 'pair'>,
  connection: Connection,
  pairing: Pairing,
) {
  checkEpoch(connection, pairing.epoch);
  const asked = Date.now();
  const [payload, passwordEpoch] = await Promise.all([
    api.pair({ ttlSeconds: WATCH_PAIR_TTL_SECONDS }),
    passwordEpochFor(watchAccountOf(connection)),
  ]);
  checkEpoch(connection, pairing.epoch);
  const expiresAt = asked + WATCH_PAIR_TTL_SECONDS * 1000;
  const message = buildPairMessage(
    payload,
    connection,
    getDeviceName(),
    expiresAt,
    useSession.getState().connections,
    Date.now(),
    passwordEpoch,
  );
  try {
    await watchLink.sendPair(message).catch(refused);
  } finally {
    if (pairEpoch(connection.id) !== pairing.epoch) {
      // The link took this pair in place of any other account's undelivered one, and cancels this
      // one in turn (a password change or removal, `cancelPair`), also while it still waited for
      // the watch's reply, which rejects the send: none is on its way now.
      useWatchStore.setState({ pairUntil: {}, lastPair: undefined });
    }
  }
  checkEpoch(connection, pairing.epoch);
  notePairSent(connection.id, expiresAt, message.pair_id, passwordEpoch);
}

/** The pair being minted and sent, by connection id (up to 10 s with a watch slow to reply). */
const inFlight = new Map<string, Pairing>();

/**
 * Sign the watch in to `connection`: a new single-use pairing token each time, so a send again
 * never reuses one that may have run out or been used on the way. The expiry the watch gets
 * counts from before the request, but the server truncates its own to whole seconds, so this one
 * can run under a second later: only a hint, since the watch's exchange is what decides. A second
 * call while one is on its way joins it: two tokens would sign the watch in twice, leaving a
 * session behind. Another account's pair still being minted or sent (a book's own) goes first, so
 * the one asked last is the one the watch keeps, whichever is quicker to mint (fe#322). One minted
 * before its pair was forgotten (`forgetPair`: its token was ended) is not joined: a new one goes
 * after it.
 */
export function setUpWatch(api: Pick<ApiClient, 'pair'>, connection: Connection): Promise<void> {
  const running = inFlight.get(connection.id);
  const epoch = pairEpoch(connection.id);
  if (running?.epoch === epoch) {
    return running.sending;
  }
  const ahead = [...inFlight.values()].map((p) => p.sending);
  const pairing: Pairing = { sending: Promise.resolve(), epoch };
  const mint = () => mintAndSendPair(api, connection, pairing);
  pairing.sending = (ahead.length ? Promise.allSettled(ahead).then(mint) : mint()).finally(() => {
    // Only its own entry: a forgotten one may have been followed by the next already.
    if (inFlight.get(connection.id) === pairing) inFlight.delete(connection.id);
  });
  inFlight.set(connection.id, pairing);
  return pairing.sending;
}

/** The refusal naming the connection whose pair is on its way, as the watch card names it. Its id
 * can be one the identity migration has moved since; one gone, or saved with no name to give, is
 * named by nothing rather than by its id or an empty string. */
function busyFor(connectionId: string): WatchBusyError {
  const { connections } = useSession.getState();
  const other = connections.find((c) => sameConnection(c.id, connectionId));
  const user = other?.user.username;
  const server = other && serverDisplayName(other, connections);
  return new WatchBusyError(user && server ? { user, server } : null);
}

/** What is under way per book: its sends and Removes go one at a time, in the order asked. A send
 * can wait 10 s for its pair, and a Remove tapped meanwhile would reach the watch ahead of the `book`
 * it is about: the book would come all the same, under a row saying "removing". */
const underWay = new Map<string, Promise<unknown>>();

function inTurn<T>(
  connection: Connection,
  libraryId: number,
  path: string,
  work: () => Promise<T>,
): Promise<T> {
  const key = `${watchAccountOf(connection)}:${libraryId}:${path}`;
  const ahead = underWay.get(key);
  // Nothing ahead: at once, so a row appears the moment Send is tapped.
  const run = ahead ? ahead.then(work, work) : work();
  underWay.set(key, run);
  const done = () => {
    if (underWay.get(key) === run) underWay.delete(key);
  };
  void run.then(done, done);
  return run;
}

async function sendBook(
  api: Pick<ApiClient, 'pair'>,
  connection: Connection,
  libraryId: number,
  book: WatchableBook,
  epoch: number,
  asked: number,
  originalFiles?: string,
): Promise<{ signInLeft: boolean }> {
  // The row appears now, whatever the sign-in ahead of it takes. Up to 5 s go by when the session
  // has yet to answer, so with no watch named yet the row waits for that.
  await ledgerRead();
  const account = watchAccountOf(connection);
  const row = {
    library_id: libraryId,
    path: book.rel_path,
    title: book.title,
    author: book.author,
  };
  let watchId = useWatchStore.getState().status.watchId;
  let before = watchId ? noteSending(watchId, account, row, asked) : undefined;
  try {
    const [, passwordEpoch] = await Promise.all([refreshWatch(), passwordEpochFor(account)]);
    checkEpoch(connection, epoch);
    const { status, pairUntil, lastPair } = useWatchStore.getState();
    // A signed-in older watch cannot echo a password stamp. Trust the fresh pair handed to
    // this particular watch for this account. A phone restart rechecks it with one fresh pair.
    const legacyHandoff =
      handedToOlderWatch(status, lastPair) &&
      lastPair?.connectionId === connection.id &&
      lastPair.passwordEpoch === passwordEpoch;
    const requiredEpoch = legacyHandoff ? undefined : passwordEpoch;
    // Named for the first time, or another watch now: the row goes where the book goes.
    if (status.watchId !== watchId) {
      if (watchId) restoreRow(watchId, account, row, before);
      watchId = status.watchId;
      before = watchId ? noteSending(watchId, account, row, asked) : undefined;
    }
    // Another account's pair still being minted or sent is on its way too (D5): `pairUntil` has it
    // only once the link has taken it, and this book's own pair would then replace it.
    const minting = [...inFlight.keys()].find((id) => id !== connection.id);
    if (minting !== undefined) throw busyFor(minting);
    const pair = bookPairStep(status.state, connection, pairUntil, Date.now(), requiredEpoch);
    if (pair.step === 'busy') throw busyFor(pair.connectionId);
    if (pair.step === 'pair') await setUpWatch(api, connection);
    checkEpoch(connection, epoch);
    const now = Date.now();
    if (holdExpired(asked, now)) throw new WatchSendError('The book request has expired');
    await watchLink
      .sendBook(
        buildBookMessage(
          connection,
          libraryId,
          book,
          now,
          asked,
          takesOriginals(watchLink.kind, status.state) ? originalFiles : undefined,
        ),
      )
      .catch(refused);
    // Read first: with the transfer in the answer, the row can't read as delivered in between.
    await refreshWatch();
    if (watchId) noteHandedOver(watchId, account, row);
    return { signInLeft: !signedInCurrently(status.state, connection, requiredEpoch) };
  } catch (e) {
    if (watchId) restoreRow(watchId, account, row, before);
    throw e;
  }
}

/**
 * Queue a book on the watch, bringing a `pair` first if it is not signed in to this connection
 * (the watch only holds a book for an account it is not signed in to, until it is). `signInLeft`:
 * the watch has not said it is signed in here, so the listener has a step left on it, whether this
 * book brought the pair or follows one already on its way.
 */
export function sendBookToWatch(
  api: Pick<ApiClient, 'pair'>,
  connection: Connection,
  libraryId: number,
  book: WatchableBook,
  originalFiles?: string,
): Promise<{ signInLeft: boolean }> {
  const epoch = pairEpoch(connection.id);
  const asked = Date.now();
  return inTurn(connection, libraryId, book.rel_path, () =>
    sendBook(api, connection, libraryId, book, epoch, asked, originalFiles),
  );
}

/**
 * Ask the watch to take a book off. It answers only by no longer listing it (or, on another
 * account, by naming that one), so the row says "removing" until then, here and after a restart.
 * A send again after this comes behind it, in order, and stands. Asked again from a delivered row,
 * it sends the same message, with the first one's `asked_at`, and starts the row's hold limit over:
 * the first may not have reached the watch app. If it did, the repeat finds the book gone and does
 * nothing; a copy back on the watch since (its own Download button) was added after that `asked_at`,
 * so it stays (fe#219). Over a copy the watch lists without saying when it was added (a Wear OS
 * watch before 2.7.0), it is a new Remove, asked now, and over one stamped ahead of this phone's
 * clock it is asked just after that stamp (`removeAskedAt`).
 */
export function removeFromWatch(
  connection: Connection,
  book: { library_id: number; path: string; title: string },
): Promise<void> {
  return inTurn(connection, book.library_id, book.path, async () => {
    await ledgerRead();
    const account = watchAccountOf(connection);
    const now = Date.now();
    const { ledger } = useWatchLedger.getState();
    const { status } = useWatchStore.getState();
    const row = ledgerRows(ledger, status.watchId, account).find((r) => sameBook(r, book));
    const askedAt = removeAskedAt(row, watchCopyOf(status.state, account, book), now);
    const message = buildRemoveMessage(connection, book.library_id, book.path, now, askedAt);
    await watchLink.sendRemove(message).catch(refused);
    const { watchId } = useWatchStore.getState().status;
    if (watchId) noteRemoving(watchId, account, book, now, askedAt);
    await refreshWatch();
  });
}
