import type {
  BookRef,
  LoadedBook,
  PendingBookmark,
} from '../../modules/audiosilo-player/src/AudiosiloPlayer.types';

/**
 * The car functions and events of the native player module (CarPlay, Android Auto), behind
 * ONE seam that feature-detects them: the JS bundle can be newer than the installed binary (a
 * shipped App Store / Play build), and calling a function a native module doesn't define
 * throws. Everything degrades to nothing there: `available` is false, the reads answer null
 * or [], and the listeners never fire.
 *
 * This file is the web (and type-resolution) side: no car, ever. Metro picks
 * `car-native.native.ts` on iOS and Android.
 */
export type CarNative = {
  /** The binary has the car functions (`setCarSnapshot`). */
  available: boolean;
  /** Stop a native book refused by ownership checks, without adopting or saving it. */
  stopPlayback?: () => Promise<void>;
  /** Hand native the car snapshot (JSON). Resolves false when it could not. */
  setSnapshot: (json: string) => Promise<boolean>;
  /** Android: the book the playback service has loaded, else null (iOS: always null). */
  getLoadedBook: () => Promise<LoadedBook | null>;
  /** Android: bookmarks pressed while no JS ran, oldest first, cleared by the read. */
  consumePendingBookmarks: () => Promise<PendingBookmark[]>;
  /** CarPlay or Android Auto connected (true) or left (false). Returns the unsubscribe. */
  onConnection: (handler: (connected: boolean) => void) => () => void;
  /** The car asked to play a book (its car item id) that native can't start alone. */
  onPlayRequest: (handler: (id: string) => void) => () => void;
  /** Android: a play request is over without the book loading (native's wait ran out, or
   * another play took its place: `replaced`, false from a binary that does not say), so a start
   * of it still on its way must not play (fe#252 follow-up), nor load when replaced (fe#350).
   * Never fires on iOS or an older binary. */
  onPlayCancel: (handler: (id: string, replaced: boolean) => void) => () => void;
  /** Android: the car asked for the book the service holds, which plays on (a tap no engine
   * report tells when it played already). Never fires on iOS or an older binary. */
  onLoadedPlayed: (handler: () => void) => () => void;
  /** Android: the start of the play request `id` ended for a later press, so native waits for its
   * load no more and the car shows no failure. Nothing on iOS and an older binary. */
  endPlayRequest: (id: string) => Promise<void>;
  /** A bookmark button outside the app was pressed (CarPlay's Now Playing button, the
   * Android notification / Android Auto) while JS runs: the engine's place at the press
   * (file index + seconds in that file) of the book it has loaded, and that book when the
   * binary names it (`book` is undefined from an older one), and the file's `rel_path` when
   * the binary names it (fe#185; undefined from an older one). */
  onBookmark: (
    handler: (
      trackIndex: number,
      positionInTrack: number,
      book?: BookRef,
      relPath?: string,
    ) => void,
  ) => () => void;
};

const none = () => () => undefined;

export const carNative: CarNative = {
  available: false,
  setSnapshot: async () => false,
  getLoadedBook: async () => null,
  consumePendingBookmarks: async () => [],
  onConnection: none,
  onPlayRequest: none,
  onPlayCancel: none,
  onLoadedPlayed: none,
  endPlayRequest: async () => undefined,
  onBookmark: none,
};
