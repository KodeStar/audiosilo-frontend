/**
 * What the phone's engine says of the presses made on it (the lock screen, a headset, the car),
 * beside the state that comes of them. Straight from the native bridge (`service.native.ts`) to
 * the store: the Cast route switch between the two forwards the engine it plays on, and these are
 * the phone's own, which the store takes only while it plays there. The web says as much through
 * its service (`onRemotePlay`, `onPauseAsked`).
 */
export type OutsidePresses = {
  /** Android: a controller other than the app paused. `onPauseAsked` tells of the app's own
   * pauses too, a moment late. iOS: a call began or the headphones went at the end of a partial
   * download (`holdPlayAtEnd`), where the engine reports no state. */
  pause: () => void;
  /** Play at the end of a partial download (`holdPlayAtEnd`), where the engine starts nothing. */
  playAtEnd: () => void;
  /** Android: a headset's play/pause key there, which also ends a play still asked for. iOS tells of
   * any press as `playAtEnd`. */
  toggleAtEnd: () => void;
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

let hold: ((held: boolean) => void) | null = null;
let held = false;

/** The engine holds back a play pressed outside the app at its queue's end, and tells of it
 * (`playAtEnd`), while the store says so. */
export function answerPlayAtEnd(setHeld: (held: boolean) => void): void {
  hold = setHeld;
}

/** Whether a play pressed at the engine's end is the store's to make (fe#729). */
export function holdPlayAtEnd(now: boolean): void {
  if (now === held) return;
  held = now;
  hold?.(now);
}
