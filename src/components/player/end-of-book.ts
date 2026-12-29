import { create } from 'zustand';

import { contentKeyOf } from '@/lib/content-key';
import { useEpisodeFetch } from '@/playback/episode-fetch';
import { overtaken, pausedAfter, type StartPress } from '@/playback/latest-press';
import { usePlayer } from '@/playback/store';
import type { UpNextBook } from '@/playback/up-next-resolver';

import type { PlayTarget } from './play-route';
import { selectIsLoaded } from './playing-target';
import { dropFromQueue } from './queue-drop';
import { startBookInPlace, startUnderWay } from './start-book';

/**
 * The book that ended while the listener's sleep timer was running for it, by its
 * `contentKey` (memory only). The listener asked the timer to stop for the night, and the
 * end of the book is where it stopped, so nothing plays on by itself after it: the
 * background start in place is skipped (`startBookEndWatch`) and the credits hold their
 * countdown (`EndCredits`; Play now still plays). Another book started there would play to
 * nobody for hours and move its saved place with it. A book that ended just as the
 * listener paused it is held the same way (`pausedSincePlay`, fe#681). Written at every end of
 * a book (null when neither applies), so a later end is never held by an old one.
 */
export const useAutoPlayHold = create<{ key: string | null }>(() => ({ key: null }));

/**
 * Whether the next book may still start by itself after `finished`, once the credits' countdown or
 * Up next's lookup, which `began` then (`noPress`), is over. That is no press: whatever the
 * listener pressed since stands (a book from the car or a headset, playing or paused again by
 * now), and so does another book the player took over with no press told (one Android's service
 * started by itself).
 */
export function mayPlayOn(finished: PlayTarget, began: StartPress): boolean {
  const player = usePlayer.getState();
  const another = !!player.nowPlaying && !selectIsLoaded(finished)(player);
  return !startUnderWay() && !overtaken(began) && !pausedAfter(began) && !another;
}

/**
 * Play `next` after a book ended, the one way the end of a book moves on (the credits'
 * Play now and countdown, the background auto-play): start it in place
 * (`startBookInPlace`, no screen involved), then take it off Up next. Resolves `true`
 * once it is on its way; `false` when it could not start (its connection gone, or its
 * book could not be fetched or played; `onError` is told why), and then it stays on Up
 * next. The finished book is not this function's business: it leaves Up next where it is
 * finished, whether or not the next one starts (`startBookEndWatch`, the credits). Showing the player is the caller's
 * choice (`navigateWhenActive`).
 *
 * `press`: the listener's press (Play now), or `noPress` for a next book that plays by itself. A
 * caller that tells of a start that failed asks `overtaken` with it first: one the listener
 * pressed over is no failure.
 *
 * An episode its server still has to fetch is handed to the fetch (`startBookInPlace`):
 * it is on its way but not playing yet, so it stays next on Up next. The fetch's own start
 * takes it off once it plays (`dropStartedBook`); a fetch that fails or is cancelled
 * leaves it at the head of Up next.
 */
export async function advanceTo(
  next: UpNextBook,
  press: StartPress,
  onError?: (err: unknown) => void,
): Promise<boolean> {
  try {
    if (!(await startBookInPlace(next, {}, { press }))) return false;
  } catch (err) {
    console.warn('[end-of-book] could not start the next book', err);
    onError?.(err);
    return false;
  }
  if (next.queueEntry && useEpisodeFetch.getState().pending?.key !== contentKeyOf(next))
    void dropFromQueue(next.connectionId, [next.queueEntry]);
  return true;
}
