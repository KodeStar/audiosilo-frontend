import * as Network from 'expo-network';

import { getItem, removeItem, setItem } from '@/lib/storage';
import { CAST_REJOIN_KEY, isRecord } from '@/lib/storage-keys';

import type { CastMediaStatus } from './types';

/**
 * Android's Cast rejoin (fe#593, fe#352 A4): the SDK neither resumes a session after the app's
 * process was ended mid-cast nor keeps one through a Wi-Fi drop (it ends it), while the TV plays
 * on. So the app keeps its own record of the session it casts to (the device, the person, when)
 * and joins that device's running receiver again by itself (`startCastSync`): at a cold start
 * while the record is younger than a cast token's life, and after a Wi-Fi drop once the Wi-Fi is
 * back, within `DROP_REJOIN_MS`. An end the app asked for (Stop casting, the car taking the book,
 * the Cast dialog's or notification's stop, which end with no error) drops the record, as does a
 * play on the phone since: two players of one book are worse than a missed rejoin.
 */

/** A record older than this (ms) is never rejoined: the receiver's cast token (24 h) is over. */
export const REJOIN_MAX_AGE_MS = 24 * 60 * 60_000;
/** A session the network ended is rejoined only this long (ms) after the drop. */
export const DROP_REJOIN_MS = 30 * 60_000;
/** How long (ms) a rejoin looks for the device before it gives up. */
export const REJOIN_WAIT_MS = 15_000;

/** The session to join again. Never a URL, token, path or title. */
export type RejoinRecord = {
  /** The Cast device's id (`Device.deviceId`). */
  deviceId: string;
  deviceName?: string;
  /** The connection of the book the session played when it took the route (whose person it
   * is); none when nothing was loaded then. */
  connectionId?: string;
  /** When the session took the route (ms since the epoch). */
  at: number;
  /** When the network ended it (ms), the phone holding the book since. */
  droppedAt?: number;
};

/** A stored record, or null for anything else. */
export function parseRejoinRecord(v: unknown): RejoinRecord | null {
  if (!isRecord(v) || typeof v.deviceId !== 'string' || !v.deviceId) return null;
  if (typeof v.at !== 'number' || !Number.isFinite(v.at)) return null;
  return {
    deviceId: v.deviceId,
    at: v.at,
    ...(typeof v.deviceName === 'string' ? { deviceName: v.deviceName } : {}),
    ...(typeof v.connectionId === 'string' ? { connectionId: v.connectionId } : {}),
    ...(typeof v.droppedAt === 'number' && Number.isFinite(v.droppedAt)
      ? { droppedAt: v.droppedAt }
      : {}),
  };
}

/** May `record` be rejoined at `now`? Younger than a cast token's life, and a dropped one
 * within `DROP_REJOIN_MS` of its drop. A clock set back counts as no time passed. */
export function rejoinDue(record: RejoinRecord, now: number): boolean {
  if (now - record.at >= REJOIN_MAX_AGE_MS) return false;
  return record.droppedAt === undefined || now - record.droppedAt < DROP_REJOIN_MS;
}

/**
 * Did the network end the session (an `ended` event's error, the Android SDK's status code
 * name: `CastStatusCodes.getStatusCodeString`)? Only then is the record kept for a rejoin. No
 * error is an end the app or the listener asked for (`CASTING_STOPPED`, which the library
 * reports as none); any other error ends the session for good.
 */
export function isNetworkEnd(error: string | undefined): boolean {
  return !!error && /NETWORK_ERROR|TIMEOUT|DISCONNECTED|INTERRUPTED/i.test(error);
}

/**
 * Is what a rejoined receiver plays this record's to take back? Media of ours (an item that
 * names its book, `customData`), not idle, of the record's person when it names one. Anything
 * else (nothing, another sender's media, another person's book) is left as it is.
 */
export function holdsOurCast(
  status: CastMediaStatus | null | undefined,
  record: Pick<RejoinRecord, 'connectionId'>,
): boolean {
  const book = status?.book;
  if (!status || !book || status.playerState === 'idle') return false;
  return !record.connectionId || book.connectionId === record.connectionId;
}

/** The stored record, read once and kept in memory after (every phone play asks whether
 * there is one to drop). */
export type RejoinRecords = {
  read(): Promise<RejoinRecord | null>;
  write(record: RejoinRecord): Promise<void>;
  /** The network ended the session at `at`: kept for a rejoin within `DROP_REJOIN_MS`. */
  dropped(at: number): Promise<void>;
  clear(): Promise<void>;
};

export function createRejoinRecords(
  store: {
    get(): Promise<unknown>;
    set(v: RejoinRecord): Promise<void>;
    remove(): Promise<void>;
  } = {
    get: () => getItem<unknown>(CAST_REJOIN_KEY),
    set: (v) => setItem(CAST_REJOIN_KEY, v),
    remove: () => removeItem(CAST_REJOIN_KEY),
  },
): RejoinRecords {
  // undefined: not read yet.
  let known: RejoinRecord | null | undefined;
  /** Writes in order: a clear after a write never lands before it. */
  let chain: Promise<void> = Promise.resolve();
  const queue = (op: () => Promise<void>) => {
    chain = chain.then(op).catch(() => undefined);
    return chain;
  };
  const read = async () => {
    if (known === undefined) {
      const stored = parseRejoinRecord(await store.get().catch(() => null));
      // A write or clear while it was read stands.
      if (known === undefined) known = stored;
    }
    return known;
  };
  return {
    read,
    write(record) {
      known = record;
      return queue(() => store.set(record));
    },
    async dropped(at) {
      const record = await read();
      if (!record) return;
      const next = { ...record, droppedAt: at };
      known = next;
      return queue(() => store.set(next));
    },
    clear() {
      if (known === null) return chain;
      known = null;
      return queue(() => store.remove());
    },
  };
}

/** Wi-Fi or Ethernet connected (a Cast device is on the local network). */
function onLan(s: Network.NetworkState | undefined): boolean {
  return (
    s?.isConnected === true &&
    (s.type === Network.NetworkStateType.WIFI || s.type === Network.NetworkStateType.ETHERNET)
  );
}

/**
 * Call `fn` each time the device is back on a local network (Wi-Fi or Ethernet connected after
 * it was not). Not `watchDeviceOnline`: a phone with mobile data stays online through a Wi-Fi
 * drop, and only the Wi-Fi's return can reach the TV again. Returns the stop.
 */
export function watchLanBack(fn: () => void): () => void {
  let was: boolean | undefined;
  try {
    const sub = Network.addNetworkStateListener((s) => {
      const now = onLan(s);
      if (was === false && now) fn();
      was = now;
    });
    void Promise.resolve(Network.getNetworkStateAsync()).then(
      (s) => {
        was ??= onLan(s);
      },
      () => undefined,
    );
    return () => sub.remove();
  } catch {
    return () => undefined;
  }
}

/** The app's one record (Android: `startCastSync`, `endCastForCar`, `stopCasting`). */
export const castRejoins = createRejoinRecords();
