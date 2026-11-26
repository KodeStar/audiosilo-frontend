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

/**
 * One cast session's latest events, kept in a short ring (`note`) and written out as one line
 * (`flush`) when something worth explaining happens, so a healthy cast writes nothing and a
 * refusal comes with what led to it. The same event noted again in a row (a status read on
 * every tick) is counted, not repeated. Times are ms since the session began.
 */
export class CastTrail {
  private ring: string[] = [];
  private last: string | null = null;
  private repeats = 0;
  private readonly start: number;

  constructor(private readonly now: () => number) {
    this.start = now();
  }

  note(event: string): void {
    if (!sink) return;
    if (event === this.last) {
      this.repeats++;
      this.ring[this.ring.length - 1] = `${this.stamp()} ${event} x${this.repeats + 1}`;
      return;
    }
    this.last = event;
    this.repeats = 0;
    this.ring.push(`${this.stamp()} ${event}`);
    if (this.ring.length > RING) this.ring.shift();
  }

  /** Write `what`, with the events noted since the last line. */
  flush(what: string): void {
    if (!sink) return;
    const before = this.ring.length > 0 ? ` <- ${this.ring.join(' | ')}` : '';
    castTrailLine(`${this.stamp()} ${what}${before}`);
    this.ring = [];
    this.last = null;
    this.repeats = 0;
  }

  private stamp(): string {
    return `+${Math.round(this.now() - this.start)}`;
  }
}
