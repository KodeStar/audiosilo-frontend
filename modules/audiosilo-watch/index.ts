import { type NativeModule, requireOptionalNativeModule } from 'expo';

/** What the native side knows of the watch (`getSnapshot`, the `watchState` event). `state` is
 * absent until the watch has sent one. `watch_id` names this very watch (absent with no app on it);
 * `outstanding` holds the `book`s and `remove`s not delivered yet or (`failed`, iOS only) that
 * could not be. On Android "not delivered" means the phone's Data Layer item is still there: the
 * watch app has not sent its receipt for it. */
export type NativeWatchSnapshot = {
  paired: boolean;
  installed: boolean;
  state?: unknown;
  watch_id?: string;
  outstanding?: unknown;
};

type Events = { watchState: (snapshot: NativeWatchSnapshot) => void };

declare class AudiosiloWatchModule extends NativeModule<Events> {
  isSupported(): boolean;
  /** Waits for the session to activate (5 s at most). On Android it rejects when the Data Layer
   * gave no answer in that time or failed: nothing is known, which is not "no watch". */
  getSnapshot(): Promise<NativeWatchSnapshot>;
  /** Rejects when no watch has the app installed, or its account was cancelled meanwhile
   * (`cancelPair`). When it answers, a `sendBook` is behind it. */
  sendPair(message: Record<string, unknown>): Promise<void>;
  /** Cancel the pairs not taken yet for an account (`<server_id>.<user_id>`) the phone forgot, on
   * any watch. Never rejects, and waits 5 s at most: with no answer by then (the session not
   * activated, the Data Layer silent) the cancellation is kept for a pair's life, 10 minutes, and
   * carried out once there is one. A pair the watch has taken is past recall; its token ends with
   * that life. Absent on a binary from before it (Android before 2.8.0). */
  cancelPair?(account: string): Promise<void>;
  /** iOS only. */
  isAAC?(url: string, headers: Record<string, string>): Promise<boolean>;
  sendBook(message: Record<string, unknown>): Promise<void>;
  sendRemove(message: Record<string, unknown>): Promise<void>;
  /** Android only: open AudioSilo's Play listing on the connected watches. */
  openInstallOnWatch?(): Promise<void>;
}

/** Null on a binary built without the module: the JS bundle can be newer than the app. */
export default requireOptionalNativeModule<AudiosiloWatchModule>('AudiosiloWatch');
