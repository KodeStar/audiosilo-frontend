import { sameConnection } from '@/lib/connection-id';
import { contentKey } from '@/lib/content-key';
import { onConnectionRemoved } from '@/stores/session';

/** The highest version of each book's server row this tab (the app: this launch)
 * acknowledged, by `contentKey`, as `ackVersion` and `answerOffer` (`progress-sync.ts`) wrote
 * it to the mirror. A keep of the open span raises its base by it (`keptBase` in
 * `listening-outbox.ts`), not by the mirror's: that is one document holding every book's
 * record, too big to read every 5 s, and another tab's acknowledgements in it are versions
 * this tab's span never saw (fe#689). */
const acked = new Map<string, { connectionId: string; version: number }>();

/** Note that this tab acknowledged `version` of a book's row. */
export function noteAck(connectionId: string, libraryId: number, path: string, version: number) {
  const key = contentKey(connectionId, libraryId, path);
  if ((acked.get(key)?.version ?? -1) < version) acked.set(key, { connectionId, version });
}

/** The highest version of a book's row this tab acknowledged, else undefined. */
export function ackedHere(connectionId: string, libraryId: number, path: string) {
  return acked.get(contentKey(connectionId, libraryId, path))?.version;
}

/** Test-only: forget every acknowledgement (a relaunch). */
export function resetAckedForTests(): void {
  acked.clear();
}

// A removed sign-in's acknowledgements go with it: a connection with no user id keeps its id
// for whoever signs in next, whose rows these versions are not.
onConnectionRemoved((id) => {
  for (const [key, ack] of acked) {
    if (sameConnection(ack.connectionId, id)) acked.delete(key);
  }
});
