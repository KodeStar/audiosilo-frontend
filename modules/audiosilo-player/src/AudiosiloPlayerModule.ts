import { NativeModule, requireNativeModule } from 'expo';

import type {
  AudiosiloPlayerModuleEvents,
  LoadedBook,
  LoadTag,
  NativeChapter,
  NativeTrack,
  PendingBookmark,
  PlayerConfig,
} from './AudiosiloPlayer.types';

declare class AudiosiloPlayerModule extends NativeModule<AudiosiloPlayerModuleEvents> {
  /** Initialise the audio session / media session (idempotent). */
  setup(): Promise<void>;
  /** Update runtime tunables (rewind, lock-screen skip intervals, the audio effects). */
  setConfig(config: PlayerConfig): Promise<void>;
  /** Load a queue and position to `startIndex` at `positionInTrack` seconds (does not
   * auto-play). `chapters` gives the lock screen a chapter scrubber + prev/next chapter
   * (Android makes each a clipped media item; iOS maps the file place onto them); omit/empty
   * for file-per-item. `book` names the book: Android's `getLoadedBook`, and on iOS
   * CarPlay's playing indicator. A binary that predates it throws on a 5th argument, so
   * `service.native.ts` passes it only when `getLoadedBook` exists (the two ship together).
   * Its `load` tags this load: the queue's reports carry it back (`BookReport.load`). */
  load(
    tracks: NativeTrack[],
    startIndex: number,
    positionInTrack: number,
    chapters?: NativeChapter[],
    book?: LoadTag,
  ): Promise<void>;
  play(): Promise<void>;
  pause(): Promise<void>;
  /** Android: one `onTick` in `ms`, also with the screen off, where JS timers stop; it replaces the
   * one asked for before, and 0 asks for none. Absent on iOS (its timers run while the app does) and
   * on older binaries. */
  tickIn?(ms: number): Promise<void>;
  /** JS plays on from the end of the loaded queue itself (a partial download, whose rest its
   * server holds): a play pressed there outside the app is told (`onPlayAtEnd`) and the engine
   * starts nothing. Absent on older binaries. */
  holdPlayAtEnd?(held: boolean): Promise<void>;
  /** Older binaries accept only the position. */
  readonly supportsIndexedSeek?: boolean;
  /** Seek in the specified file, or the last published file for an older caller. */
  seekTo(seconds: number, fileIndex?: number): Promise<void>;
  /** Jump to a queue index, optionally at a position (seconds). */
  skipToTrack(index: number, seconds: number): Promise<void>;
  /** Set playback speed (pitch-corrected). */
  setRate(rate: number): Promise<void>;
  /** Set the engine's own output volume, 0..1 linear gain (NOT the device volume) - the
   * sleep timer's fade-out. The value is sticky: it survives a queue rebuild and is only
   * changed by another call, so whoever faded down owns restoring it.
   * **Added after the first shipped builds**, so an installed older binary won't define it
   * and calling it there throws - `service.native.ts` feature-detects before calling. */
  setVolume(volume: number): Promise<void>;
  /** Stop playback and clear the queue. */
  reset(): Promise<void>;
  /** Present the OS audio-route picker so the user can send playback elsewhere: the
   * AirPlay route sheet on iOS (→ HomePod, AirPlay speakers), the media-output switcher
   * on Android (→ Bluetooth e.g. an Echo, Cast devices). Resolves true if one was shown. */
  showRoutePicker(): Promise<boolean>;
  /** Android: returns true (once, then clears) if the app was swiped away from
   * recents since the last call - the JS layer uses it to reset to Home on the next
   * foreground (Android keeps the dismissed process cached, so the next open is a
   * warm resume on the last route). iOS cold-starts on relaunch, so it's always false. */
  consumeTaskRemoved(): boolean;
  /** Both platforms: hand native the car snapshot (JSON) for CarPlay / Android Auto. Native
   * keeps the last one on disk so the car shows it at once next time. Absent on older binaries. */
  setCarSnapshot?(json: string): Promise<void>;
  /** Android: JS ended the start of the car play `id` (`onCarPlayRequest`) for a later press, so
   * the service stops waiting for its load and the car shows no failure. Absent on iOS and on
   * older binaries. */
  endCarPlay?(id: string): Promise<void>;
  /** Android: the book the service has loaded, else null (iOS: always null). Absent on
   * older binaries. */
  getLoadedBook?(): Promise<LoadedBook | null>;
  /** Android: bookmarks pressed while no JS ran, oldest first, cleared by the read (iOS:
   * []). Absent on older binaries. */
  consumePendingBookmarks?(): Promise<PendingBookmark[]>;
}

export default requireNativeModule<AudiosiloPlayerModule>('AudiosiloPlayer');
