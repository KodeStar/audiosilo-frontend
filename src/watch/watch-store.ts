import { create } from 'zustand';

import { isLegacyConnectionId } from '@/lib/connection-id';
import { randomUUID } from '@/lib/random';
import { getItemStrict, removeItem, setItem } from '@/lib/storage';
import { onForeground } from '@/lib/when-active';
import { onConnectionRemoved, useSession } from '@/stores/session';

import { watchLink } from './link';
import { applyWatchStatus, followConnectionRemovals, hydrateLedger } from './watch-ledger';
import {
  accountOnWatch,
  handedToOlderWatch,
  NO_WATCH,
  pairAfterSignIn,
  watchAccountOf,
  type WatchStatus,
} from './watch-model';

type WatchStore = {
  status: WatchStatus;
  /** When the `pair` on its way runs out, epoch ms, by connection id. At most one entry: a new
   * pair takes the place of an undelivered one whichever account it is for, and one the watch
   * says it signed in with is no longer on its way. Kept for this run only: the watch's own
   * `watch-state` is what says it arrived. */
  pairUntil: Record<string, number>;
  /** Latest native handoff. Older watches can confirm only their account, within this phone run. */
  lastPair?: { id: string; connectionId: string; watchId: string | null; passwordEpoch?: string };
  passwordEpochs: Record<string, string>;
};

/** The watch as this phone knows it, one per app (every book row reads it). */
export const useWatchStore = create<WatchStore>(() => ({
  status: NO_WATCH,
  pairUntil: {},
  passwordEpochs: {},
}));

/** Whether the watch's state names pair `id` as refused or received: either settles it. */
function pairSettled(state: WatchStatus['state'], id: string): boolean {
  return state?.rejected_pair_id === id || state?.received_pair_id === id;
}

/** Take what the watch says. A pair for the account it says it is signed in to has landed and its
 * token is used: kept, it would read as still on its way once the watch leaves that account (a
 * book would follow it and only be held), then as having run out when it never did. */
function setStatus(status: WatchStatus): void {
  const here = accountOnWatch(status.state);
  const { connections } = useSession.getState();
  useWatchStore.setState((s) => {
    const last = s.lastPair;
    // A definitive receipt settles that attempt even if the watch has since signed out.
    if (
      (last?.watchId && status.watchId && last.watchId !== status.watchId) ||
      (last && pairSettled(status.state, last.id))
    ) {
      return { status, pairUntil: {}, lastPair: undefined };
    }
    if (last && status.state?.received_pair_id !== undefined) return { status };
    // Older watches confirm the account and, on builds that echo it, its password stamp.
    const current =
      !last?.passwordEpoch ||
      handedToOlderWatch(status, last) ||
      status.state?.password_epoch === last.passwordEpoch;
    return {
      status,
      pairUntil: current ? pairAfterSignIn(s.pairUntil, here, connections) : s.pairUntil,
    };
  });
  applyWatchStatus(status);
}

/** Read the watch's status afresh. It is what the session kept after a cold start, waiting for
 * activation if need be. Best effort: the last answer stands. */
export async function refreshWatch(): Promise<void> {
  try {
    setStatus(await watchLink.read());
  } catch {
    // The session did not answer: no change to what is shown.
  }
}

let started = false;

/** Follow the watch (one call does it, the first screen that asks). */
export function startWatchLink(): void {
  if (started) return;
  started = true;
  followConnectionRemovals();
  watchLink.subscribe(setStatus);
  // Paired or installed can change while the app is away, with no event reaching it.
  onForeground(() => void refreshWatch());
  // The ledger first: nothing can be sent before the first answer, so no row is laid over one not
  // read yet. An event that came meanwhile found no rows to settle.
  void hydrateLedger()
    .catch(() => {})
    .then(refreshWatch);
}

/** How many times each connection's pair was forgotten (`forgetPair`), for this run. */
const forgotten = new Map<string, number>();

/** The connection's pair epoch: a pair minted at one epoch and sent at another was forgotten on
 * its way. */
export function pairEpoch(connectionId: string): number {
  return forgotten.get(connectionId) ?? 0;
}

/** A refusal can arrive over application context before the native send promise settles. */
export function notePairSent(
  connectionId: string,
  until: number,
  id: string,
  passwordEpoch?: string,
): void {
  useWatchStore.setState((s) =>
    pairSettled(s.status.state, id)
      ? { pairUntil: {}, lastPair: undefined }
      : {
          pairUntil: { [connectionId]: until },
          lastPair: { id, connectionId, watchId: s.status.watchId, passwordEpoch },
        },
  );
}

function forgetPending(connectionId: string): void {
  forgotten.set(connectionId, pairEpoch(connectionId) + 1);
  useWatchStore.setState((s) =>
    Object.hasOwn(s.pairUntil, connectionId) || s.lastPair?.connectionId === connectionId
      ? { pairUntil: {}, lastPair: undefined }
      : s,
  );
}

const epochKey = (account: string) => `audiosilo.watchPasswordEpoch.${account}`;

/** A password change ends every watch session. Keep its random stamp across phone restarts and
 * watch switches. Each watch echoes it only after a successful sign-in. */
export async function passwordEpochFor(account: string): Promise<string | undefined> {
  const current = useWatchStore.getState().passwordEpochs[account];
  if (current) return current;
  const saved = await getItemStrict<unknown>(epochKey(account));
  return (
    useWatchStore.getState().passwordEpochs[account] ??
    (typeof saved === 'string' ? saved : undefined)
  );
}

export function forgetPair(connectionId: string): void {
  forgetPending(connectionId);
  if (!watchLink.supported) return;
  const connection = useSession.getState().connections.find((c) => c.id === connectionId);
  const account = connection ? watchAccountOf(connection) : connectionId;
  const epoch = randomUUID();
  useWatchStore.setState((s) => ({ passwordEpochs: { ...s.passwordEpochs, [account]: epoch } }));
  void setItem(epochKey(account), epoch);
  void watchLink.cancelPair?.(account).catch(() => {});
}

// Removal cleanups run after the connection has left the session. Remember a legacy id's
// numeric user so removing it cannot cancel another user's pair on the same server, and so its
// password stamp (kept by account, `forgetPair`) goes with it on every platform.
const legacyAccounts = new Map<string, string>();

if (watchLink.supported) {
  useSession.subscribe((state, before) => {
    if (state.connections === before.connections) return;
    for (const c of before.connections) {
      if (isLegacyConnectionId(c.id)) legacyAccounts.set(c.id, watchAccountOf(c));
    }
  });
  onConnectionRemoved(async (id) => {
    const account = legacyAccounts.get(id) ?? id;
    legacyAccounts.delete(id);
    forgetPending(id);
    useWatchStore.setState((s) => {
      const { [account]: _gone, ...passwordEpochs } = s.passwordEpochs;
      return { passwordEpochs };
    });
    // Not awaited: the link can take 5 s to answer, and it keeps the cancellation itself.
    void watchLink.cancelPair?.(account).catch(() => {});
    await removeItem(epochKey(account));
  });
}
