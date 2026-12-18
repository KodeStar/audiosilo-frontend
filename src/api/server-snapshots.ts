import { foreignServerAnswer, isServerInfoKey, reportedServerId } from '@/lib/auth-failure';
import { getItem, setItem } from '@/lib/storage';
import { isRecord, OFFLINE_SERVERS_KEY } from '@/lib/storage-keys';
import { tabLock } from '@/lib/tab-lock';
import { onConnectionRemoved, useSession } from '@/stores/session';

import { acceptsServerAnswer } from './connection-clients';
import { qk } from './hooks';
import { queryClient } from './provider';
import type { Capabilities, ServerInfo } from './types';

/**
 * Each connection's last `/server` answer, kept on the device (`OFFLINE_SERVERS_KEY`, one
 * small document by connection id) and put back in the query cache at launch: the ONE copy
 * of a server's facts for a launch that can't reach it (fe#211).
 *
 * Every capability gate reads `qk.server(cid)` (`useCapability`, `cachedCapability`,
 * `fetchCapabilities`). On a cold start with no network that query is never answered, so
 * without a kept copy every gate waits on a flag that never comes: community metadata, the
 * reader, read-along, the queue, and which path listening is recorded on
 * (`usesListeningSync`). There used to be two partial copies: one saved only for a
 * connection with a download that kept its metadata, and the listening outbox's own kept
 * `listening_sync` flag. Now:
 * - **kept** on every answer a request to `/server` gets (`watchServerAnswers`; a copy
 *   seeded into the cache is not an answer and is never written back), and on an answer
 *   read outside the cache (`keepServerAnswer`: the outbox's rollback check);
 * - **seeded** per connection at launch (`restoreServerSnapshots`, awaited by
 *   `bootstrapPlayback` before any screen): dated when it was read, so it is fresh for
 *   what is left of `serverInfoQuery`'s five minutes, as a fetched answer would be. A launch
 *   within five minutes of the last read (a web reload) holds those flags until then; a
 *   later one is stale at once, its first observer asks the server again, and the first
 *   answer replaces it. The app then holds the flags it held when it was last online,
 *   which is what a session that goes offline holds anyway;
 * - **forgotten** with its connection (`onConnectionRemoved`), and wiped by either storage
 *   reset (`SCOPED_STORAGE_KEYS`); the identity migration re-keys it.
 *
 * A flag nobody has ever read stays unknown, and each reader decides what unknown means
 * (listening sync counts it as on, `usesListeningSync`).
 */

/** A server's `/server` answer and when it was read (epoch ms). */
export type ServerSnapshot = { info: ServerInfo; savedAt: number };

/** A stored `/server` snapshot, or undefined when it is not one. */
export function parseServerSnapshot(raw: unknown): ServerSnapshot | undefined {
  return isRecord(raw) &&
    isRecord(raw.info) &&
    reportedServerId(raw.info) &&
    isRecord(raw.info.capabilities) &&
    typeof raw.savedAt === 'number'
    ? (raw as ServerSnapshot)
    : undefined;
}

/** The kept `/server` answers, by connection id (none when unreadable). */
export async function readServerSnapshots(): Promise<Record<string, ServerSnapshot>> {
  const raw = await getItem<unknown>(OFFLINE_SERVERS_KEY);
  if (!isRecord(raw)) return {};
  const out: Record<string, ServerSnapshot> = {};
  for (const [cid, v] of Object.entries(raw)) {
    const snapshot = parseServerSnapshot(v);
    if (snapshot) out[cid] = snapshot;
  }
  return out;
}

/** Writes of the kept answers, one after another (each reads what the last wrote), in
 * this tab and across the web player's tabs (they share the document). */
const withSnapshotLock = tabLock(OFFLINE_SERVERS_KEY);

/** Change the kept document (`change` says whether it did). A failed write is dropped:
 * it must not reject into a `void` caller, and the next answer writes again. */
function updateSnapshots(change: (all: Record<string, ServerSnapshot>) => boolean): Promise<void> {
  return withSnapshotLock(async () => {
    const all = await readServerSnapshots();
    if (change(all)) await setItem(OFFLINE_SERVERS_KEY, all);
  }).catch(() => undefined);
}

/** Keep `snapshot` as the connection's answer, unless one read later is kept already, or
 * the kept one says the same (a server's facts rarely change, and it is asked every few
 * minutes: nothing is written then). */
export function saveServerSnapshot(connectionId: string, snapshot: ServerSnapshot): Promise<void> {
  const json = JSON.stringify(snapshot.info);
  return updateSnapshots((all) => {
    const kept = all[connectionId];
    if (kept && (kept.savedAt > snapshot.savedAt || JSON.stringify(kept.info) === json)) {
      return false;
    }
    all[connectionId] = snapshot;
    return true;
  });
}

/** Forget a removed connection's kept answer. */
export function forgetServerSnapshot(connectionId: string): Promise<void> {
  return updateSnapshots((all) => {
    if (!(connectionId in all)) return false;
    delete all[connectionId];
    return true;
  });
}

/**
 * Put a kept answer in the cache as the connection's `/server`, unless the cache holds one
 * read no earlier (an answer from the server always wins; on the web the startup cache may
 * have restored an older visit's first). Dated `savedAt`, so it goes stale on the usual
 * schedule (`serverInfoQuery`'s five minutes from when it was read: a reload within them
 * keeps it until then, a later launch's first observer asks the server again); kept for
 * the session (`gcTime: Infinity`, as `serverInfoQuery` keeps a fetched one: unwatched, a
 * seeded entry would otherwise be dropped after five minutes).
 */
export function seedServerSnapshot(connectionId: string, snapshot: ServerSnapshot): void {
  const key = qk.server(connectionId);
  // An older build could have kept the answer from another host at a home address.
  if (foreignServerAnswer(key, snapshot.info, useSession.getState().connections)) return;
  queryClient.setQueryDefaults(key, { gcTime: Infinity });
  const state = queryClient.getQueryState<ServerInfo>(key);
  if (state?.data !== undefined && state.dataUpdatedAt >= snapshot.savedAt) return;
  queryClient.setQueryData(key, snapshot.info, { updatedAt: snapshot.savedAt });
}

/** Whether a query key is a signed-in connection's `/server` (`qk.server(cid)`); its
 * connection id, else null. The key is also built for a connection that is not one yet. */
function connectionOfServerKey(key: readonly unknown[]): string | null {
  const cid = key[1];
  if (!isServerInfoKey(key) || typeof cid !== 'string') return null;
  return useSession.getState().connections.some((c) => c.id === cid) ? cid : null;
}

let watching = false;

/**
 * Keep every `/server` answer the query cache gets from a request (a seeded copy, a
 * `setQueryData`, is `manual` and is no answer). Started at launch
 * (`restoreServerSnapshots`), not at import: the query client may not exist yet then (an
 * import cycle through the provider).
 */
export function watchServerAnswers(): void {
  if (watching) return;
  watching = true;
  queryClient.getQueryCache().subscribe((e) => {
    if (e.type !== 'updated' || e.action.type !== 'success' || e.action.manual) return;
    const cid = connectionOfServerKey(e.query.queryKey);
    if (!cid) return;
    const { data, dataUpdatedAt } = e.query.state;
    const snapshot = parseServerSnapshot({ info: data, savedAt: dataUpdatedAt });
    if (snapshot) void saveServerSnapshot(cid, snapshot);
  });
}

/**
 * Check the address that answered an outbox's /server request before changing routes.
 * A different server at a home address can be another host on the new network. Only
 * the current paired or away address can establish that the server was reset.
 */
export function keepServerAnswer(connectionId: string, info: ServerInfo, address: string): boolean {
  if (!acceptsServerAnswer(connectionId, address, info)) return false;
  cacheServerAnswer(connectionId, info, Date.now());
  return true;
}

function cacheServerAnswer(connectionId: string, info: ServerInfo, savedAt: number): void {
  const key = qk.server(connectionId);
  const snapshot = { info, savedAt };
  queryClient.setQueryData(key, info, { updatedAt: snapshot.savedAt });
  void saveServerSnapshot(connectionId, snapshot);
}

/**
 * A request the server took proves it has the route `flag` names: a held `/server` answer
 * that says otherwise (read before the server was updated) is kept with the flag set, so
 * the next request takes the route without waiting on a `/server` read (a car-only session
 * may never make one), and the cache asks the server again for the rest (fe#270). Dated
 * when the answer it amends was read, as every kept answer is: the rest of it is that old,
 * so a launch that seeds it still asks again.
 */
export function keepServerFlag(connectionId: string, flag: keyof Capabilities): void {
  const key = qk.server(connectionId);
  const state = queryClient.getQueryState<ServerInfo>(key);
  const held = state?.data;
  if (!state || !held?.capabilities || held.capabilities[flag]) return;
  if (foreignServerAnswer(key, held, useSession.getState().connections)) return;
  cacheServerAnswer(
    connectionId,
    { ...held, capabilities: { ...held.capabilities, [flag]: true } },
    state.dataUpdatedAt,
  );
  void queryClient.invalidateQueries({ queryKey: key });
}

let restored: Promise<void> | null = null;

/**
 * The launch step (`bootstrapPlayback`, once the storage migrations have run): seed every
 * kept answer into the cache and start keeping the answers that follow. One run per
 * launch; it never rejects (an unreadable document seeds nothing).
 */
export function restoreServerSnapshots(): Promise<void> {
  restored ??= (async () => {
    watchServerAnswers();
    const all = await readServerSnapshots().catch(() => ({}) as Record<string, ServerSnapshot>);
    for (const [cid, snapshot] of Object.entries(all)) seedServerSnapshot(cid, snapshot);
  })();
  return restored;
}

// A removed connection's answer would only ever seed a cache entry nobody reads.
onConnectionRemoved((id) => void forgetServerSnapshot(id));

/** Test-only: let the launch step run again (not the watcher: a cache is subscribed to
 * once). */
export function resetServerSnapshotsForTests(): void {
  restored = null;
}
