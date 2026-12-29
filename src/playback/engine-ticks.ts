import { ticker } from '@/lib/ticker';

/**
 * A `ticker` that the playback engine's own events drive too.
 *
 * Android pauses every JS timer while the activity is paused (React Native's
 * `JavaTimerManager.onHostPause`): with the screen off or another app in front, no
 * `setInterval` fires, so anything playback runs on one stops while the book plays on.
 * On a Pixel, two minutes of screen-off listening saved no progress, and a sleep timer
 * would never fade or pause the book. The engine's events still reach JS there (the
 * native module's progress loop is a native handler, about once a second while playing),
 * and the store hands every one of them to `engineTick`.
 *
 * So each of these runs from whichever comes first, its interval or an engine event, at
 * most once per `ms` by the wall clock: both read and move ONE last-run time, so the two
 * never both run inside one interval. The interval stays for the web, iOS and the
 * foreground; the events are the backstop. `start()` is idempotent and does not re-base
 * (the `ticker` contract); `stop()` takes it off both.
 *
 * "Due" allows a little slack (`slackMs`): an interval or an event that lands a few ms
 * short of a full `ms` after the last run (timer jitter, an event cadence of about `ms`)
 * still runs. Without it, every run that came slightly later than the one before it
 * would skip a whole period - a 1 s countdown stepping every 2 s.
 *
 * `period` makes the pace one that changes while it runs (the save loop's `saveIntervalMs`
 * in `store.ts`: 15 s or 60 s): how long after the last run the next is due, read at
 * every check, so a change takes effect from the last run with none dropped and none
 * doubled. `ms` is then the shortest it gives, the interval's own pace; a longer period
 * is met by the first check past it (an engine event, about once a second while playing,
 * else the interval). `check()` is such a check, for the caller that knows the period just
 * got shorter, and answers whether it ran; `running()` is whether it is started.
 */
export function engineTicker(fn: () => void, ms: number, period: () => number = () => ms) {
  let lastRun = 0;
  const runIfDue = (now: number): boolean => {
    const every = period();
    if (now - lastRun < every - slackMs(every)) return false;
    lastRun = now;
    fn();
    return true;
  };
  const interval = ticker(() => runIfDue(Date.now()), ms);
  return {
    start() {
      if (consumers.has(runIfDue)) return;
      lastRun = Date.now();
      consumers.add(runIfDue);
      interval.start();
    },
    stop() {
      consumers.delete(runIfDue);
      interval.stop();
    },
    running: () => consumers.has(runIfDue),
    check(): boolean {
      return consumers.has(runIfDue) && runIfDue(Date.now());
    },
  };
}

/**
 * A one-shot `setTimeout` that the engine's events drive too, for the same reason as
 * `engineTicker`: `fn` runs once, `ms` after the call, from its timer, from the first engine event
 * past that deadline, or on Android from a native tick of its own (`tickNatively`), whichever
 * comes first (the stall watchdog in `store.ts`, fe#158: with the screen off on Android its timer
 * never fired). `cancel()` takes it off all of them, and it is off once it has run.
 */
export function engineTimeout(fn: () => void, ms: number): { cancel(): void } {
  const deadline = Date.now() + ms;
  const cancel = () => {
    clearTimeout(timer);
    timeouts.delete(due);
    armNativeTick();
  };
  const fire = () => {
    cancel();
    fn();
  };
  const due = (now: number) => {
    if (now >= deadline) fire();
  };
  const timer = setTimeout(fire, ms);
  timeouts.set(due, deadline);
  armNativeTick();
  return { cancel };
}

/** Asks the engine for one tick in `ms` (0: none any more), or null where plain timers never
 * stop. */
let askNativeTick: ((ms: number) => void) | null = null;
/** When the tick asked for is due, null with none. */
let nativeTickAt: number | null = null;

/**
 * Android: the engine's events drive an `engineTimeout` only while it has some. Once the loaded
 * book has ended (or stands paused) with the screen off there are none, and a start's limits never
 * came (fe#723: the next book and the credits waited for a start its server never answered). So
 * the native side ticks for the earliest one (`tickIn`), and answers with `nativeTick`.
 */
export function tickNatively(ask: (ms: number) => void): void {
  askNativeTick = ask;
  nativeTickAt = null;
  armNativeTick();
}

/** The tick asked for came. */
export function nativeTick(): void {
  nativeTickAt = null;
  engineTimeoutsTick();
  // One a little early (its clock is another) is asked for again.
  armNativeTick();
}

/** Each ask crosses the bridge and takes the wake lock again, and one start sets and ends many
 * limits: an earlier tick still to come stands, and asks for the next one as it lands. */
function armNativeTick() {
  if (!askNativeTick) return;
  const at = timeouts.size > 0 ? Math.min(...timeouts.values()) : null;
  if (at === nativeTickAt) return;
  if (at !== null && nativeTickAt !== null && Date.now() < nativeTickAt && nativeTickAt < at)
    return;
  nativeTickAt = at;
  askNativeTick(at === null ? 0 : Math.max(1, at - Date.now()));
}

/** How early a run may come and still count as due: a quarter of the period, at most
 * 100 ms. */
function slackMs(ms: number) {
  return Math.min(ms / 4, 100);
}

/** The running `engineTicker`s. */
const consumers = new Set<(now: number) => void>();
/** The pending `engineTimeout`s and their deadlines, checked before the tickers: the stall
 * watchdog's error halts playback, and the save or the sleep timer must not run first on a stalled
 * start. */
const timeouts = new Map<(now: number) => void, number>();

/** An engine event arrived (the store calls this on every snapshot it takes): run every
 * `engineTimeout` past its deadline, then every running `engineTicker` that is due. One
 * stopped by an earlier one in this same pass does not run (the sleep timer's fire stops its
 * fade, which must not restore the volume before the pause lands). */
export function engineTick() {
  const now = Date.now();
  runEach(timeouts, now, 'a timeout');
  runEach(consumers, now, 'a ticker');
}

/** `engineTick`'s timeouts alone, for an engine event whose tickers wait a turn (the store's
 * late landing, `setTimeout(engineTick, 0)`): a timer Android has paused would hold the stall
 * watchdog back with them. */
export function engineTimeoutsTick() {
  runEach(timeouts, Date.now(), 'a timeout');
}

/** Runs each of `set` still in it (one an earlier one cancelled this pass does not run). One
 * throw must not starve the rest this pass, nor escape into the engine's snapshot listener
 * that called `engineTick`. */
function runEach(set: Pick<Set<(now: number) => void>, 'has' | 'keys'>, now: number, what: string) {
  for (const run of [...set.keys()]) {
    if (!set.has(run)) continue;
    try {
      run(now);
    } catch (err) {
      console.error(`[engineTick] ${what} threw`, err);
    }
  }
}
