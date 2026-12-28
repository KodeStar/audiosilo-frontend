import * as Network from 'expo-network';
import { Platform } from 'react-native';
import { create } from 'zustand';

import { networkKey } from '@/lib/network';
import { type Connection, onConnectionRemoved, useSession } from '@/stores/session';

import { type ApiClient, isNoAnswerError, UnexpectedServerAnswerError } from './client';
import { resolveClient } from './connection-clients';

/**
 * Per-connection reachability: tracks whether EACH signed-in server is currently
 * reachable, so the sync layer can stop hammering a dead endpoint (offline, or a
 * LAN-only server you've left) without penalising the others. The app is multi-server,
 * so "reachable" is a property of a connection, not a global. A connection with no
 * recorded state is assumed reachable (optimistic). A connection flips to `false` only
 * when a request (a query, a read, a save) got no answer and a check of its server
 * (`checkReachability`) got none either, and back to `true` when a lightweight probe of
 * that server succeeds, a save gets through, or the browser reports it's back online.
 * While a connection is offline its progress/history saves queue locally; registered
 * reconnect handlers run (per connection) on recovery.
 */
type ReachabilityState = { online: Record<string, boolean> };

export const useReachability = create<ReachabilityState>(() => ({ online: {} }));

// The live client map (set by ApiProvider), so the probe can reach any offline
// connection's server directly. With no provider mounted (the car's start without the
// React tree: Android's headless task, a CarPlay-first launch) it stays empty, and the probe
// builds the client from the session (`resolveClient`, on the address in use now) instead.
let clients: Map<string, ApiClient> = new Map();
let probe: ReturnType<typeof setInterval> | null = null;
let probing = false;
const PROBE_MS = 20_000;
type ReconnectHandler = (connectionId: string, answeredQuery?: readonly unknown[]) => void;
const reconnectHandlers = new Set<ReconnectHandler>();
/** Each connection's check in flight (`checkReachability`, one at a time) and the client
 * it asks through. Removal drops the entry, so a check that outlives its connection
 * records nothing. */
const checking = new Map<string, { client: ApiClient; answered: boolean }>();
/** Connections whose check in flight must run again once it ends without an answer: a
 * query succeeded meanwhile (`recheckReachability`), so the check may be a stale one. */
const recheck = new Set<string>();

/** Point the reachability probe at the current set of clients (set by ApiProvider). */
export function setReachabilityClients(map: Map<string, ApiClient>) {
  clients = map;
}

/** Whether a connection is currently reachable (unknown → optimistic true). */
export function isReachable(connectionId: string): boolean {
  return useReachability.getState().online[connectionId] ?? true;
}

/** Whether ANY known connection is currently marked offline (for the aggregated banner). */
export function anyOffline(online: Record<string, boolean>): boolean {
  return Object.values(online).some((v) => !v);
}

/** Whether a connection's server can't be reached now: this device has no network, or the
 * server is marked down (`online`; one not known yet counts as up). */
export function outOfReach(
  cid: string,
  online: Readonly<Record<string, boolean>>,
  deviceOnline: boolean,
): boolean {
  return !deviceOnline || online[cid] === false;
}

export type ServerStatus = 'online' | 'offline' | 'reconnect';

/** One connection's state as the chrome shows it: it needs signing in again (the
 * reconnect flag wins - nothing syncs until then), it is unreachable, or it is fine.
 * `deviceOnline` is the device's network signal (`useDeviceOnline`), asked of every caller
 * (fe#461): `true` only where the server alone is meant, the device's own state being said
 * elsewhere or reaching reachability anyway. */
export function serverStatus(
  connection: Pick<Connection, 'id' | 'needsReconnect'>,
  online: Record<string, boolean>,
  deviceOnline: boolean,
): ServerStatus {
  if (connection.needsReconnect) return 'reconnect';
  return outOfReach(connection.id, online, deviceOnline) ? 'offline' : 'online';
}

/** The first of `connections` whose server is not answering (for the chrome that names it):
 * the server's own state, whatever the device's network (the chrome says that apart). */
export function firstOffline<C extends Pick<Connection, 'id' | 'needsReconnect'>>(
  connections: readonly C[],
  online: Record<string, boolean>,
): C | undefined {
  return connections.find((c) => serverStatus(c, online, true) === 'offline');
}

/** Run `cb(connectionId)` whenever a connection's connectivity is restored. Returns an
 * unsubscribe fn. */
export function onReconnect(cb: ReconnectHandler): () => void {
  reconnectHandlers.add(cb);
  return () => reconnectHandlers.delete(cb);
}

/**
 * The server of `connectionId` answered a request past its start gate (the ApiClient's
 * `onAnswer`). A check already waiting on this address then
 * leaves this server up (it is slow, not gone; FU-SLOWOK), while marking a down server up
 * stays the probe's job. `at`: the address that answered. An answer on an address the
 * connection no longer uses (a request sent before a home / away switch) says nothing of the
 * one it uses now. The check verifies its address again before marking the server down (fe#147).
 */
export function noteAnswer(connectionId: string, at?: string): void {
  const check = checking.get(connectionId);
  if (check && (at === undefined || at === check.client.baseUrl)) check.answered = true;
}

function setOnline(connectionId: string, online: boolean, answeredQuery?: readonly unknown[]) {
  if (online) noteAnswer(connectionId);
  const current = useReachability.getState().online;
  const prev = current[connectionId] ?? true;
  if (prev === online) {
    if (!online) startProbe(); // already offline but make sure we're still probing
    return;
  }
  const next = { ...current, [connectionId]: online };
  useReachability.setState({ online: next });
  if (online) {
    if (!anyOffline(next)) stopProbe();
    for (const cb of reconnectHandlers) cb(connectionId, answeredQuery);
  } else {
    startProbe();
  }
}

/**
 * A request of `connectionId` failed with `e` (a query, a read with a local fallback, a
 * progress save, a listening span). No answer from the API (`isNoAnswerError`) has the server
 * checked (`checkReachability`) unless it is already marked down (the probe watches it
 * then): only the check marks it down, so one slow or broken request alone never does
 * (frontend#131). Anything else says nothing.
 */
export function noteFailure(connectionId: string, e: unknown): void {
  if (isNoAnswerError(e) && isReachable(connectionId)) void checkReachability(connectionId);
}

/** A completed request proves that connection's server is reachable. */
export function noteSuccess(connectionId: string, answeredQuery?: readonly unknown[]) {
  setOnline(connectionId, true, answeredQuery);
}

function startProbe() {
  if (!probe) probe = setInterval(() => void runProbe(), PROBE_MS);
}
function stopProbe() {
  if (probe) {
    clearInterval(probe);
    probe = null;
  }
}

/** The client a connection's requests go through now: the provider's, else one built from
 * the session (on the address in use now). Null once the connection is gone. */
function clientFor(connectionId: string): ApiClient | null {
  return clients.get(connectionId) ?? resolveClient(connectionId);
}

/**
 * Ask one connection's server whether it answers (`GET /server`: public and cheap) and
 * record what that says: the start gate counts as no answer until the API is ready, and so
 * does a gateway's answer for the server behind it down (`isNoAnswerError`, fe#610). One check
 * per connection at a time.
 *
 * It is also how a query's outcome reaches this state (frontend#131): a query that got no
 * answer, or one that succeeded while its server is marked down, only asks for a check,
 * never sets the state itself. So one slow or broken query (a long read past its timeout,
 * a code bug's `TypeError`) cannot mark a healthy server down, and a query answered from
 * a local copy cannot mark a dead one up, either of which would flap the offline banner,
 * the reconnect refetch and (native) the address re-pick. For the same reason a check
 * records nothing once it is stale: its connection was removed, or moved to another
 * address (home / away), while it waited, and a check that got no answer leaves alone a
 * server another request was answered by meanwhile (the check can wait out its whole
 * timeout on a request sent before the network came back).
 */
export async function checkReachability(connectionId: string): Promise<void> {
  if (checking.has(connectionId)) return;
  const client = clientFor(connectionId);
  if (!client) return; // connection gone; removal purges its state
  const check = { client, answered: false };
  checking.set(connectionId, check);
  let answered: boolean | null = true;
  try {
    await client.serverInfo();
  } catch (e) {
    // A different host at home, or an answer to an earlier address, says nothing
    // about this connection even if the provider still holds the previous client.
    answered = e instanceof UnexpectedServerAnswerError ? null : !isNoAnswerError(e);
  }
  // Removed while it ran (removal drops its entry): nothing to record.
  if (checking.get(connectionId) !== check) return;
  checking.delete(connectionId);
  const again = recheck.delete(connectionId);
  const now = clientFor(connectionId);
  if (now && now.baseUrl === client.baseUrl) {
    if (answered) setOnline(connectionId, true);
    else if (answered === false && !check.answered) {
      setOnline(connectionId, false);
    }
  } else if (now && !answered && isReachable(connectionId)) {
    // Moved to another address while it waited (the address runner left home as the
    // network went): what it found says nothing of the new address, so ask that one.
    void checkReachability(connectionId);
    return;
  }
  // A query succeeded while this one waited (a Retry that got through, a check sent before
  // the network came back): ask again now, not at the next probe.
  if (again && !isReachable(connectionId)) void checkReachability(connectionId);
}

/** `checkReachability` for a query that succeeded while its server is marked down: when
 * a check is already on its way (it may have been sent before the network came back),
 * it runs once more after that one, so the success is never lost to a stale check. */
export function recheckReachability(connectionId: string): void {
  if (checking.has(connectionId)) recheck.add(connectionId);
  else void checkReachability(connectionId);
}

/** Probe every currently-offline connection's server; mark those that answer online.
 * The probes run concurrently (disjoint servers), so one slow/dead server can't delay
 * another's recovery. Not a connection flagged `server-reset`: another server answers at its
 * address, whose answer says nothing of it (`UnexpectedServerAnswerError`) and no public
 * answer clears that flag, so asking every 20 s could change nothing (fe#461); signing in
 * again replaces the connection. */
async function runProbe() {
  if (probing) return;
  const offline = Object.entries(useReachability.getState().online)
    .filter(([, v]) => !v)
    .map(([cid]) => cid);
  if (offline.length === 0) {
    stopProbe();
    return;
  }
  const { connections } = useSession.getState();
  const reset = new Set(
    connections.filter((c) => c.needsReconnect === 'server-reset').map((c) => c.id),
  );
  const asked = offline.filter((cid) => !reset.has(cid));
  if (asked.length === 0) return;
  probing = true;
  try {
    await Promise.all(asked.map(checkReachability));
  } finally {
    probing = false;
  }
}

// A removed connection's reachability entry must be dropped, or a stale `false` would
// keep `anyOffline` true (banner stuck) and the probe loop spinning on a client that no
// longer exists.
onConnectionRemoved((id) => {
  checking.delete(id);
  recheck.delete(id);
  const current = useReachability.getState().online;
  if (!(id in current)) return;
  const { [id]: _drop, ...rest } = current;
  useReachability.setState({ online: rest });
  if (!anyOffline(rest)) stopProbe();
});

/** After the device's network comes back, the connections still down are probed once
 * more this long after the first probe: a network that has only just joined may not
 * route yet, and the next regular probe is up to 20 s away. */
export const REJOIN_RETRY_MS = 4_000;
let rejoinRetry: ReturnType<typeof setTimeout> | null = null;
/** The last network state acted on (`deviceNetworkChanged`), as a key. */
let lastNetwork: string | null = null;

/** Ask every connection marked down again now. One whose check is still out (sent before
 * the network came back, it can wait out its whole timeout) is asked once more as soon as
 * that check ends (`recheckReachability`), not at the next regular probe. */
function recheckDown(): void {
  for (const [cid, up] of Object.entries(useReachability.getState().online)) {
    if (!up) recheckReachability(cid);
  }
}

/**
 * The app's network state changed (native; the web has `online`/`offline` below): its
 * connected, type or internet-reachable state (a repeat of the last one is nothing). Losing
 * the network has every connection still marked up checked at once: with no network the
 * check fails at once, so the server is marked down now, not at the next request that
 * fails (the playing span is then kept on the device, not cut into sends that cannot
 * leave it). The network coming back asks every connection marked down at once and again
 * shortly after (`recheckDown`, `REJOIN_RETRY_MS`), so what waits to sync (the listening
 * outbox, the progress queue: `onReconnect`) goes as soon as the server answers, with the
 * app idle in the foreground too (W2 F2), not at the next 20 s probe.
 */
export function deviceNetworkChanged(
  state: Pick<Network.NetworkState, 'isConnected' | 'type' | 'isInternetReachable'>,
): void {
  // Only a change: Android also reports each change of a network's capabilities (signal,
  // bandwidth), often in bursts, and those must not probe a server that is down each time.
  const key = networkKey(state);
  if (key === lastNetwork) return;
  lastNetwork = key;
  if (state.isConnected === false) {
    for (const c of useSession.getState().connections) {
      if (isReachable(c.id)) void checkReachability(c.id);
    }
    return;
  }
  if (state.isConnected !== true) return;
  if (!anyOffline(useReachability.getState().online)) return;
  // Once every listener has heard this state: this one is registered first (at import), and
  // the client refuses a request unsent while `isDeviceOnline` still reads the old "no
  // network" (`ApiClient.send`), so a check sent from here would fail at once.
  void Promise.resolve().then(recheckDown);
  if (rejoinRetry) clearTimeout(rejoinRetry);
  rejoinRetry = setTimeout(() => {
    rejoinRetry = null;
    recheckDown();
  }, REJOIN_RETRY_MS);
}

// Native: follow the app's network state (`deviceNetworkChanged`) for the life of the app.
// A platform without network events follows nothing (the probe loop still runs).
if (Platform.OS !== 'web') {
  try {
    Network.addNetworkStateListener(deviceNetworkChanged);
  } catch {
    // no network events
  }
}

// Web only: the browser's own connectivity signal flips state instantly (a probe
// confirms each server itself, not just the NIC). `offline` marks every known
// connection down; `online` re-probes them. Native follows the system's network state
// (`deviceNetworkChanged`) and the probe loop.
if (
  Platform.OS === 'web' &&
  typeof window !== 'undefined' &&
  typeof window.addEventListener === 'function'
) {
  window.addEventListener('online', () => void runProbe());
  window.addEventListener('offline', () => {
    for (const cid of clients.keys()) setOnline(cid, false);
  });
}
