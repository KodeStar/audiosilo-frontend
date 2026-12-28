import { networkChecked } from '@/api/address-route';
import { onSignedInAgain, whenSessionReady } from '@/api/connection-clients';
import { queryClient } from '@/api/provider';
import { onReconnect } from '@/api/reachability';
import type { ServerInfo } from '@/api/types';
import { isServerInfoKey } from '@/lib/auth-failure';
import { sharedStart } from '@/lib/shared-start';
import { onForeground } from '@/lib/when-active';

import { flushAllOutboxes, flushOutbox } from './listening-outbox';
import { cutListeningSpanNow } from './store';

/**
 * Sync v2's sending triggers (`listening-outbox.ts`), for the life of the app: a span a kill
 * left open is closed and every outbox sent once the session is ready (the launch); the
 * playing span is cut and the outbox sent when its server comes back; a connection's outbox
 * is sent when it is signed in again (`onSignedInAgain`: a session that ended during an
 * outage kept its events waiting, fe#602); every outbox is sent when a server answers with
 * another version (`onServerUpdated`) and when the app comes to the front (both once
 * `networkChecked`), and the playing span is cut when it leaves (native backgrounding: the OS
 * may end the app there). The store sends after each cut and close itself, and the web's
 * `pagehide`/`hidden` are the store's (`watchPageHide`).
 *
 * Shared like the place reconcile: the root layout starts it and so does the car's headless
 * task; it runs once until the last holder releases it.
 */
export const startListeningSync = sharedStart(runListeningSync);

/** Calls `cb` when a connection's `/server` in the cache names another version than it held: an
 * updated server may take what it refused before (`resendMismatched`), and a web tab left open
 * through the update may see no launch or foreground for days (fe#737). */
function onServerUpdated(cb: () => void): () => void {
  const versions = new Map(
    queryClient
      .getQueriesData<ServerInfo>({ predicate: (q) => isServerInfoKey(q.queryKey) })
      .map(([key, info]) => [key[1], info?.version]),
  );
  return queryClient.getQueryCache().subscribe((e) => {
    if (e.type !== 'updated' || e.action.type !== 'success') return;
    const { queryKey, state } = e.query;
    if (!isServerInfoKey(queryKey)) return;
    const version = (state.data as ServerInfo | undefined)?.version;
    if (!version || versions.get(queryKey[1]) === version) return;
    versions.set(queryKey[1], version);
    cb();
  });
}

function runListeningSync(): () => void {
  // `flushAllOutboxes` closes a span a kill left open first (`recoverOpenSpan`).
  const stops = [whenSessionReady(() => void flushAllOutboxes())];
  stops.push(
    onReconnect((cid) => {
      cutListeningSpanNow(cid);
      void flushOutbox(cid);
    }),
  );
  stops.push(onSignedInAgain((cid) => void flushOutbox(cid)));
  // Once the address runner has checked the network: a home address checked on the network
  // the device was on before it was suspended goes first (the token must not go to whatever
  // holds that address here).
  const sendAll = () => void networkChecked().then(flushAllOutboxes);
  stops.push(onServerUpdated(sendAll));
  stops.push(onForeground(sendAll, () => cutListeningSpanNow()));
  return () => {
    for (const stop of stops) stop();
  };
}
