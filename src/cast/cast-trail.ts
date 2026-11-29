/**
 * The cast engine's diagnostic trail: what it heard from the receiver and what it did around a
 * refused cast token (the refusal, the mint, the reload and how it landed), written to the
 * device log as `[cast]` lines (logcat's `ReactNativeJS` tag, the iOS console). A release build
 * keeps `console.warn` (the `[car]` warnings show in its logcat), so the trail is a warning
 * there; a dev build writes it as info, so no LogBox comes up. Never a URL, a token, a path or
 * a title: file indexes, places, states and counters only. Silent under Jest unless a test sets
 * a sink (`setCastTrailSink`).
 */
export type CastTrailSink = (line: string) => void;

function defaultSink(): CastTrailSink | null {
  if (process.env.NODE_ENV === 'test') return null;
  return (line) => (__DEV__ ? console.info(line) : console.warn(line));
}

let sink: CastTrailSink | null = defaultSink();

/** Send the trail somewhere else (a test's array), or nowhere (null). */
export function setCastTrailSink(next: CastTrailSink | null): void {
  sink = next;
}

/** Write one `[cast]` line now. */
export function castTrailLine(line: string): void {
  sink?.(`[cast] ${line}`);
}

/** How many of a session's latest events a written line carries. */
const RING = 30;

/** One noted event, counted while the same thing is noted again in a row (`key`). */
type Noted = { at: number; event: string; key: string; count: number };

/**
 * One cast session's latest events, kept in a short ring (`note`) and written out as one line
 * (`flush`) when something worth explaining happens, so a healthy cast writes nothing and a
 * refusal comes with what led to it. An event noted again in a row under the same `key` (a
 * playing status on every tick, its place moved on) is counted, the latest kept. Times are ms
 * since the session began.
 */
export class CastTrail {
  private ring: Noted[] = [];
  private flushedAt: number | null = null;
  private readonly start: number;

  constructor(private readonly now: () => number) {
    this.start = now();
  }

  note(event: string, key = event): void {
    if (!sink) return;
    const last = this.ring.at(-1);
    if (last?.key === key) {
      last.event = event;
      last.count++;
      return;
    }
    this.ring.push({ at: this.elapsed(), event, key, count: 1 });
    if (this.ring.length > RING) this.ring.shift();
  }

  /** Write `what`, with the events noted since the last line. `renew`: the line opens a new
   * `wroteWithin` window (a follow-up line, as a stop's, does not). */
  flush(what: string, renew = true): void {
    if (!sink) return;
    const before = this.ring
      .map((n) => `+${n.at} ${n.event}${n.count > 1 ? ` x${n.count}` : ''}`)
      .join(' | ');
    castTrailLine(`+${this.elapsed()} ${what}${before ? ` <- ${before}` : ''}`);
    this.ring = [];
    if (renew) this.flushedAt = this.now();
  }

  /** Was a line written in the last `ms`? (What follows a refusal is worth writing too.) */
  wroteWithin(ms: number): boolean {
    return this.flushedAt !== null && this.now() - this.flushedAt < ms;
  }

  private elapsed(): number {
    return Math.round(this.now() - this.start);
  }
}
