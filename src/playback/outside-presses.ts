/**
 * What the phone's engine says of the presses made on it (the lock screen, a headset, the car),
 * beside the state that comes of them. Straight from the native bridge (`service.native.ts`) to
 * the store: the Cast route switch between the two forwards the engine it plays on, and these are
 * the phone's own, which the store takes only while it plays there. The web says as much through
 * its service (`onRemotePlay`, `onPauseAsked`).
 */
export type OutsidePresses = {
  /** Android: a controller other than the app paused. `onPauseAsked` tells of the app's own
   * pauses too, a moment late. */
  pause: () => void;
};

let heard: OutsidePresses | null = null;

/** The store hears them from here on. */
export function hearOutsidePresses(presses: OutsidePresses): void {
  heard = presses;
}

/** The engine was pressed. */
export function tellOutsidePress(press: keyof OutsidePresses): void {
  heard?.[press]();
}
