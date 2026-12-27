import { Platform } from 'react-native';

import { contentKeyOf } from '@/lib/content-key';
import { useLayout } from '@/lib/layout';
import { useOpen } from '@/lib/open';
import type { BookPlace } from '@/lib/paths';
import { currentNavState } from '@/lib/root-stack';
import { playPressed } from '@/playback/latest-press';
import { bookPlayPressed, rememberPlayerPress } from '@/playback/playing-claim';
import {
  playOnDue,
  playOnThroughStall,
  selectBookKey,
  selectIsTransportLive,
  usePlayer,
} from '@/playback/store';

import { navFor, type PlayTarget, playRoute } from './play-route';
import { selectIsLoaded } from './playing-target';
import { rememberRouteStart, startBookInPlace } from './start-book';

export type { PlayTarget } from './play-route';

export type PlayOptions = {
  /** The caller's button is a play/pause for the book (Home's Now card, the book page's
   * primary): when the book is already loaded it pauses or plays in place, on every
   * layout. */
  toggle?: boolean;
  /** On a phone, push the book's page under the player, so closing the player lands on
   * the book (a book started from a list or Home), not where the press came from. Not
   * when that page is already the one on screen (its own menu's Play). */
  viaBookPage?: boolean;
  /** Where to play from (a chapter row, a timeline tap, a pin, a bookmark or a history
   * span), else the saved place. The loaded book jumps there (`seekBook`, so the Undo
   * chip offers the way back) and plays on, also when it was paused. */
  at?: BookPlace;
};

/**
 * THE way anything outside the player starts a book or jumps into one (Home, the
 * Library, the series page, Up next, the book page, the bookmark and note rows, the
 * Journal), by `playRoute`:
 * - a phone opens the full player (which resumes from the saved place, or applies `at`
 *   once); the loaded book jumps to `at` and plays on first, also when it was paused
 *   (fe#280: a row's Play on the episode loaded and paused opened the player still paused);
 * - a tablet or desktop plays it in place under the docked player bar
 *   (`startBookInPlace`: once its chapters are in, through the book's own connection);
 *   a book already loaded just plays on (from `at`, or toggles with `toggle`);
 * - with the full player already on top (Up next's sheet over it), every layout starts
 *   in place like a tablet: the open player shows the new book.
 * Resolves once the book is on its way; rejects when it couldn't be fetched, so the
 * caller can say so.
 */
export function usePlayBook() {
  const phone = useLayout() === 'phone';
  const { openBook, openPlayer } = useOpen();
  return async (target: PlayTarget, opts: PlayOptions = {}) => {
    const { connectionId, libraryId, path } = target;
    const { at = {} } = opts;
    const store = usePlayer.getState();
    // As the book page's and Now card's primary read it (`selectIsLoaded`): a book loaded
    // under the id another tab's identity migration renamed is this one, toggled in place.
    const loaded = selectIsLoaded(target)(store);
    // Read at the press, not subscribed: every Library row holds this hook, and a
    // subscription re-rendered them all on every navigation.
    const route = playRoute({
      phone,
      loaded,
      toggle: !!opts.toggle,
      viaBookPage: !!opts.viaBookPage,
      ...navFor(currentNavState(), target),
    });
    switch (route.kind) {
      case 'toggle':
        await store.toggle();
        return;
      case 'player':
        if (!loaded) {
          rememberRouteStart(contentKeyOf(target));
          if (Platform.OS === 'web') rememberPlayerPress(connectionId, contentKeyOf(target));
        }
        if (route.bookPage) openBook(connectionId, libraryId, path);
        // The loaded book jumps and plays on here, so the player opens on it with no jump
        // left to apply: one paused would otherwise play from where it was before the
        // route's jump landed.
        openPlayer(connectionId, libraryId, path, loaded ? undefined : at);
        if (loaded) await playOn(connectionId, at);
        return;
      case 'play-on':
        await playOn(connectionId, at);
        return;
      case 'start':
        await startBookInPlace(target, at);
    }
  };
}

/** The loaded book to `at` (`seekBook`, so the Undo chip offers the way back), then
 * playing on, also when it was paused, or stopped during the seek (a stall's error, its
 * end). Dated at the press: another tab's play since wins (`toggle`), and so does a pause
 * since (`playOnDue`: a Cast receiver answers the seek only once it took the file) or another
 * book loaded since (its press is the later one, this book's a stop). Still live
 * once the seek was asked (the web's resolves at the ask), a stall of it after is held until it
 * lands, and it plays on from there (`playOnThroughStall`). */
async function playOn(connectionId: string, at: BookPlace) {
  const store = usePlayer.getState();
  // Told now, not once the move lands (`toggle` with a date tells of none).
  playPressed();
  const askedAt = bookPlayPressed(connectionId);
  const due = playOnDue();
  const key = selectBookKey(store);
  const move =
    at.file || at.position !== undefined
      ? store.seekBook(at.position ?? 0, at.file)
      : at.track !== undefined
        ? store.goToTrack(at.track)
        : null;
  await move;
  const player = usePlayer.getState();
  if (!due() || selectBookKey(player) !== key) return;
  if (!selectIsTransportLive(player)) await player.toggle(askedAt);
  else if (move) playOnThroughStall();
}
