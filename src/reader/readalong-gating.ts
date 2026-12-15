import type { Book, ServerInfo, User } from '@/api/types';
import { isBridgeAdmin, READALONG_FEATURE, READALONG_NARRATION_FEATURE } from '@/lib/bridge-jobs';

// Who sees read-along, and when (Bridge Phase 3c, decision 29). Pure, so each rule is tested
// on its own; the surfaces (the companion's Text tab, the full-screen reader's Follow
// narration, the admin's Make read-along) read them.

/**
 * Whether a book's read-along can be followed here: its server serves maps (capability
 * `readalong`), the book's map is `ready` (a stale or absent one is invisible to a listener)
 * and the book reads (`readable`: `canRead`, which needs its ebook). The surface still waits
 * for the reader to say the map's spans resolve (`readalong {state: 'ok'}`) before it shows.
 */
export function readalongReady(
  readalong: boolean | undefined,
  book: Pick<Book, 'ebook' | 'readalong'> | undefined,
  readable: boolean,
): boolean {
  return (
    readalong === true &&
    readable &&
    !!book?.ebook &&
    book.readalong?.state === 'ready' &&
    typeof book.readalong.generated_at === 'string'
  );
}

/**
 * Whether this person may make a book's read-along on this server (decision 28): an admin
 * (never a household member, a kid's account or a demo account, whatever their role says)
 * on a server that serves maps, whose Bridge is online and offers `readalong`. An older
 * server has neither flag: never.
 */
export function mayMakeReadalong(
  user: Pick<User, 'role' | 'is_demo' | 'managed_by' | 'member_kind'> | null | undefined,
  server: Pick<ServerInfo, 'capabilities' | 'bridge'> | null | undefined,
): boolean {
  if (!server || !isBridgeAdmin(user)) return false;
  const caps = server.capabilities;
  return (
    caps?.bridge === true &&
    caps.readalong === true &&
    (server.bridge?.features ?? []).includes(READALONG_FEATURE)
  );
}

/**
 * Whether this person may make a read-along from the narration of a book with no ebook
 * (Bridge Phase 3d): `mayMakeReadalong`, and the Bridge offers `readalong_narration`. The
 * library's switch is the server's to read (the player never sees it): the estimate's
 * `from_narration` says whether it applies to the book.
 */
export function mayMakeFromNarration(
  user: Parameters<typeof mayMakeReadalong>[0],
  server: Parameters<typeof mayMakeReadalong>[1],
): boolean {
  return (
    mayMakeReadalong(user, server) &&
    (server?.bridge?.features ?? []).includes(READALONG_NARRATION_FEATURE)
  );
}
