/** A place in the playing queue: the file and the seconds in it. */
export type QueuePlace = { trackIndex: number; position: number };

/** What `atShownPlace` reads of the player's state. */
type Shown = {
  nowPlaying: { unreadPlace?: QueuePlace } | null;
  snapshot: QueuePlace;
};

/**
 * The player's state as a screen shows it. A book whose start failed because its place could
 * not be looked up is loaded with nothing in the engine, so the snapshot says 0:00 although the
 * listener is far into it (fe#729): until something moves, the place this device last knew of
 * it (`NowPlaying.unreadPlace`) shows instead. Any other state is itself.
 *
 * For what is shown, where a skip counts from (`landingPlace`) and where a bookmark or a note is
 * made, never for the place saved: it can be older than the server's, and Retry looks it up
 * again.
 */
export function atShownPlace<S extends Shown>(s: S): S {
  const place = s.nowPlaying?.unreadPlace;
  if (!place || s.snapshot.trackIndex > 0 || s.snapshot.position > 0) return s;
  return { ...s, snapshot: { ...s.snapshot, ...place } };
}
