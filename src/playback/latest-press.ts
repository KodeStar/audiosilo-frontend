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
/** Who is told as a later press ends a start (`onOvertaken`), with that start's press. */
const waiting = new Map<() => void, StartPress>();

/** A book was asked to start. Taken at the press, before anything is read, and handed on with
 * the start. */
export function startPressed(): StartPress {
  lastStart = ++presses;
  tellOvertaken();
  return lastStart;
}

/** The place among the presses of a start the listener did not ask for now. */
export const noPress = (): StartPress => presses;

/** The listener played the loaded book, or asked for it while it plays (the car's tap on it, a
 * chapter row's Play). */
export function playPressed(): void {
  lastPlay = ++presses;
  heldByItself = false;
  tellOvertaken();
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
 * ending (a receiver never says; iOS does, `reportedByItself`), so it is no press, nor is a play the player goes on with (`pausedByItself`); any other
 * is the listener's. */
export function playReported(): void {
  const byItself = heldByItself;
  heldByItself = false;
  if (byItself) return;
  if (pauseUnnamed && lastPause > lastStart) playedOnByItself();
  else playPressed();
}

/** The engine says itself that the play it now reports (`report`) is nobody's press: iOS going on
 * after a call or Siri (fe#723). The pause it ends, when the engine reported that one too, holds
 * no start any more; one the listener pressed since stands. */
export function reportedByItself(report: () => void): void {
  if (pauseUnnamed) playedOnByItself();
  heldByItself = true;
  try {
    report();
  } finally {
    heldByItself = false;
  }
}

/** Whether the listener played the loaded book after `press`. */
export const playedAfter = (press: StartPress): boolean => lastPlay > press;

/** Whether the listener asked for another start after `press`. */
export const startedAfter = (press: StartPress): boolean => lastStart > press;

/** Whether a start pressed at `press` is over: the listener played the loaded book, or asked for
 * another start, after it. */
export const overtaken = (press: StartPress): boolean => playedAfter(press) || startedAfter(press);

/** Be told, once, as a later press ends the start pressed at `press` (`overtaken`), while its own
 * reads still go on. Returns the unsubscribe. */
export function onOvertaken(press: StartPress, tell: () => void): () => void {
  waiting.set(tell, press);
  return () => void waiting.delete(tell);
}

function tellOvertaken() {
  for (const [tell, press] of waiting) {
    if (!overtaken(press)) continue;
    waiting.delete(tell);
    tell();
  }
}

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
