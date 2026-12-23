import { sameConnection } from '@/lib/connection-id';
import { randomBytes, toHex } from '@/lib/random';
import { getItem, getItemStrict, removeItem, setItem } from '@/lib/storage';
import { CAST_REJOIN_KEY, CAST_SENDER_KEY, isRecord } from '@/lib/storage-keys';

import type { CastMediaStatus } from './types';

/**
 * Android's Cast rejoin (fe#593, fe#352 A4): the SDK's resume of a session after the app's
 * process was ended mid-cast can stall for good (it says it resumes, and never connects), and it
 * keeps no session through a Wi-Fi drop (it ends it), while the TV plays on. So the app keeps its own record of the session it casts to (the device, the person, when)
 * and joins that device's running receiver again by itself (`startCastSync`): at a cold start
 * while the record is younger than a cast token's life, and after a Wi-Fi drop once the Wi-Fi is
 * back (or at once, when the network ends the session after the Wi-Fi came back), within
 * `DROP_REJOIN_MS`; a look due in the background waits for the foreground, where the media
 * router can find the device. An end the app asked for (Stop casting, the car taking the book,
 * the Cast dialog's or notification's stop, which end with no error) drops the record, as does a
 * play on the phone since: two players of one book are worse than a missed rejoin. Only media this
 * install sent (its `castSender` mark) is taken back: a cast the same person started from another
 * of their devices meanwhile is left to that device. A rejoin that finds no device is tried again
 * only at the next launch or Wi-Fi return, `REJOIN_MAX_SEARCHES` looks per record in all.
 */

/** A record older than this (ms) is never rejoined: the receiver's cast token (24 h) is over. */
export const REJOIN_MAX_AGE_MS = 24 * 60 * 60_000;
/** A session the network ended is rejoined only this long (ms) after the drop. */
export const DROP_REJOIN_MS = 30 * 60_000;
/** How long (ms) a rejoin looks for the device before it gives up. */
export const REJOIN_WAIT_MS = 15_000;
/** How many looks for the device one record gets; after the last that finds none it is dropped. */
export const REJOIN_MAX_SEARCHES = 3;

/** The session to join again. Never a URL, token, path or title. */
export type RejoinRecord = {
  /** The Cast device's id (`Device.deviceId`). */
  deviceId: string;
  /** The connection of the book the session played when it took the route (whose person it
   * is); none when nothing was loaded then. */
  connectionId?: string;
  /** When the session took the route (ms since the epoch). */
  at: number;
  /** When the network ended it (ms), the phone holding the book since. */
  droppedAt?: number;
  /** How many rejoins have looked for the device (`REJOIN_MAX_SEARCHES`). */
  searches?: number;
};

/** A stored record, or null for anything else. */
export function parseRejoinRecord(v: unknown): RejoinRecord | null {
  if (!isRecord(v) || typeof v.deviceId !== 'string' || !v.deviceId) return null;
  if (typeof v.at !== 'number' || !Number.isFinite(v.at)) return null;
  return {
    deviceId: v.deviceId,
    at: v.at,
    ...(typeof v.connectionId === 'string' ? { connectionId: v.connectionId } : {}),
    ...(typeof v.droppedAt === 'number' && Number.isFinite(v.droppedAt)
      ? { droppedAt: v.droppedAt }
      : {}),
    ...(typeof v.searches === 'number' && Number.isInteger(v.searches) && v.searches > 0
      ? { searches: v.searches }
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
 * reports as none); any other error ends the session for good. A Wi-Fi drop on the Pixel came
 * as an unnamed code, "Cast session status code 2155" (TV run 2026-12-23), and Google Home's
 * Stop casting as "Cast controller status code 2055", an end for good.
 */
export function isNetworkEnd(error: string | undefined): boolean {
  return (
    !!error &&
    /NETWORK_ERROR|TIMEOUT|DISCONNECTED|INTERRUPTED|\bsession status code 2155\b/i.test(error)
  );
}

/**
 * Is what a joined receiver plays this device's to take back? Media this install sent (its
 * `sender` mark and a book in the item's `customData`), not idle, of the record's person when it
 * names one. Anything else (nothing, another app's media, the same person's cast from another of
 * their devices, another person's book) is left as it is.
 */
export function holdsOurCast(
  status: CastMediaStatus | null | undefined,
  mine: { sender: string; connectionId?: string },
): boolean {
  const book = status?.book;
  if (!status || !book || status.playerState === 'idle') return false;
  if (!mine.sender || status.sender !== mine.sender) return false;
  return !mine.connectionId || sameConnection(book.connectionId, mine.connectionId);
}

/** This install's mark on what it casts, read (or made and saved) once. */
export type CastSender = {
  /** The mark, once `ready` has settled (none before: nothing is sent with a mark then). */
  id(): string | undefined;
  ready(): Promise<string>;
};

export function createCastSender(
  store: { get(): Promise<unknown>; set(v: string): Promise<void> } = {
    get: () => getItemStrict<unknown>(CAST_SENDER_KEY),
    set: (v) => setItem(CAST_SENDER_KEY, v),
  },
  make: () => string = () => toHex(randomBytes(8)),
): CastSender {
  let id: string | undefined;
  let loading: Promise<string> | undefined;
  return {
    id: () => id,
    ready() {
      loading ??= (async () => {
        let stored: unknown;
        try {
          stored = await store.get();
        } catch {
          // Unreadable: a mark for this launch only, the stored one never overwritten.
          id = make();
          return id;
        }
        if (typeof stored === 'string' && stored) {
          id = stored;
          return id;
        }
        id = make();
        await store.set(id).catch(() => undefined);
        return id;
      })();
      return loading;
    },
  };
}

/** The app's one mark (`startCastSync`). */
export const castSender = createCastSender();

/** The stored record, read once and kept in memory after (every phone play asks whether
 * there is one to drop). */
export type RejoinRecords = {
  read(): Promise<RejoinRecord | null>;
  write(record: RejoinRecord): Promise<void>;
  /** The network ended the session at `at`: kept for a rejoin within `DROP_REJOIN_MS`. */
  dropped(at: number): Promise<void>;
  /** The live session casts a book of `connectionId`'s: the record names that person (a session
   * that took the route with nothing loaded names none). A dropped record is left as it is. */
  named(connectionId: string): Promise<void>;
  /** A rejoin starts looking for `record`'s device: its look is counted. Resolves the count, or
   * null when `record` is no longer the stored one (written or cleared since). */
  searched(record: RejoinRecord): Promise<number | null>;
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
      // A write or clear since it was read stands: a cleared record is never brought back.
      if (!record || known !== record) return;
      const next = { ...record, droppedAt: at };
      known = next;
      return queue(() => store.set(next));
    },
    async named(connectionId) {
      const record = await read();
      if (!record || known !== record || record.droppedAt !== undefined) return;
      if (record.connectionId && sameConnection(record.connectionId, connectionId)) return;
      const next = { ...record, connectionId };
      known = next;
      return queue(() => store.set(next));
    },
    async searched(record) {
      if ((await read()) !== record) return null;
      const searches = (record.searches ?? 0) + 1;
      const next = { ...record, searches };
      known = next;
      await queue(() => store.set(next));
      return searches;
    },
    clear() {
      if (known === null) return chain;
      known = null;
      return queue(() => store.remove());
    },
  };
}

/** The app's one record (Android: `startCastSync`, `endCastForCar`, `stopCasting`). */
export const castRejoins = createRejoinRecords();
