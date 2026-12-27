/**
 * The listener's last press wins (fe#716). A start of a book takes a while before it loads: its
 * item, chapters and place are read from its server. Meanwhile the book already loaded can be
 * played or paused, from the app, the car, a headset or the lock screen. This module is the one
 * order of those presses, asked by every start before it goes on (`startBookInPlace`, the player
 * route, the store's `playBook`):
 *
 * - a play of the loaded book after the start (`playedAfter`): the start does nothing more. It
 *   loads nothing, moves no place and shows no error.
 * - a pause after the start (`pausedAfter`): silence wins. The start's book loads, paused.
 * - a start of any book after the start (`overtaken`, both): the later one has the player, however
 *   slow the first one's reads were.
 *
 * Only what the listener asked for counts. A play the player makes by itself (the audio focus
 * back after a call, the sleep timer's shake) is no press: it ends a pause of the same kind
 * (`playedOnByItself`) and calls no start off. Another app taking Android's audio for good can't
 * be told from a headset's pause, and holds the start paused as one. Nor is a start the player
 * makes by itself a press (`noPress`: the next book after an end, an address change, a retry): a
 * press after it wins over it, and it ends no other. A start that reached its load is past this:
 * a press then is that start's own (the store's `pressDuringStart`). A counter, not a clock: two
 * presses in the same millisecond, or a clock set back, keep their order.
 */
export type StartPress = number;

let presses = 0;
let lastStart: StartPress = 0;
/** The latest start pressed when one last reached the store (`startReached`). */
let reachedStart: StartPress = 0;
let lastPlay = 0;
let lastPause = 0;
/** The last pause was read off an engine that can't say who paused it (`pauseReported`). */
let pauseUnnamed = false;
/** The player paused the loaded book itself, to play it on (`pausedByItself`). */
let heldByItself = false;
let onPlay: (() => void) | null = null;

/** A book was asked to start. Taken at the press, before anything is read, and handed on with
 * the start. */
export function startPressed(): StartPress {
  lastStart = ++presses;
  return lastStart;
}

/** The place among the presses of a start the listener did not ask for now. */
export const noPress = (): StartPress => presses;

// A phone's press opens the player route, which starts the book once it is on screen: another
// press can come in between.
let opening: { key: string; press: StartPress } | null = null;

/** The book `key` (its content key) was asked to start by opening the player route. */
export function rememberStart(key: string): void {
  opening = { key, press: startPressed() };
}

/** The press that opened the player route for `key`, taken once. Undefined for a route no press
 * opened (a link), and one of another book is dropped. */
export function takeStart(key: string): StartPress | undefined {
  const asked = opening;
  opening = null;
  return asked?.key === key ? asked.press : undefined;
}

/** The listener played the loaded book, or asked for it while it plays (the car's tap on it, a
 * chapter row's Play). */
export function playPressed(): void {
  lastPlay = ++presses;
  heldByItself = false;
  onPlay?.();
}

/** The listener paused, or the sleep timer they set did. */
export function pausePressed(): void {
  lastPause = ++presses;
  pauseUnnamed = false;
  heldByItself = false;
}

/** The player paused the loaded book without a press and plays it on by itself (a Cast session
 * that begins hands it to the receiver): the pause holds no start paused, and the play that
 * follows ends none, also one asked for in between. */
export function pausedByItself(): void {
  heldByItself = true;
}

/** The loaded book plays on without a press (the sleep timer's shake): the pause it ends holds
 * no start any more, and no start is called off. */
export function playedOnByItself(): void {
  lastPause = 0;
}

/** An engine that can't say who asked (iOS, a Cast receiver) stopped playing: the lock screen, a
 * headset, a TV remote, or a call taking the audio. */
export function pauseReported(): void {
  pausePressed();
  pauseUnnamed = true;
}

/** Such an engine plays again. After a pause it reported since the last start it may be a call
 * ending, so it is no press, nor is a play the player goes on with (`pausedByItself`); any other
 * is the listener's. */
export function playReported(): void {
  const byItself = heldByItself;
  heldByItself = false;
  if (byItself) return;
  if (pauseUnnamed && lastPause > lastStart) playedOnByItself();
  else playPressed();
}

/** Whether the listener played the loaded book after `press`. */
export const playedAfter = (press: StartPress): boolean => lastPlay > press;

/** Whether the listener asked for another start after `press`. */
export const startedAfter = (press: StartPress): boolean => lastStart > press;

/** Whether a start pressed at `press` is over: the listener played the loaded book, or asked for
 * another start, after it. */
export const overtaken = (press: StartPress): boolean => playedAfter(press) || startedAfter(press);

/** A start not overtaken reached the store (`playBook`): it takes the player from those pressed
 * before it that are still reading there (`playerTakenAfter`). */
export function startReached(): void {
  reachedStart = lastStart;
}

/** Whether a start pressed after `press` has reached the store. One only asked for ends nothing
 * there: its own reads can still fail. */
export const playerTakenAfter = (press: StartPress): boolean => reachedStart > press;

/** Whether the listener paused after `press`, with nothing played on since. */
export const pausedAfter = (press: StartPress): boolean => lastPause > press;

/** Be told of each play press as it is made (one listener: the store, which gives the loaded
 * book back what a start on its way took from it). */
export function onPlayPressed(listener: () => void): void {
  onPlay = listener;
}
