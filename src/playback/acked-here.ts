import { sameConnection } from '@/lib/connection-id';
import { contentKey } from '@/lib/content-key';

/** The highest version of each book's server row this tab (the app: this launch)
 * acknowledged, by `contentKey`, as `ackVersion` and `answerOffer` (`progress-sync.ts`) wrote
 * it to the mirror. A span of this tab goes on its base raised by it (`seenBase` in
 * `listening-outbox.ts`: its keeps, its close, the span it goes on into), not by the
 * mirror's: that is one document holding every book's record, too big to read every 5 s, and
 * another tab's acknowledgements in it are versions this tab's span never saw (fe#689). */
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

/** Forget a removed sign-in's acknowledgements: a connection with no user id keeps its id for
 * whoever signs in next, whose rows these versions are not. Called by the mirror's purge
 * under the mirror's lock (`progress-sync.ts`), so an acknowledgement already waiting on
 * that lock (noted by its mirror change) is forgotten with the record it wrote. */
export function forgetAcks(connectionId: string): void {
  for (const [key, ack] of acked) {
    if (sameConnection(ack.connectionId, connectionId)) acked.delete(key);
  }
}

/** Test-only: forget every acknowledgement (a relaunch). */
export function resetAckedForTests(): void {
  acked.clear();
}
