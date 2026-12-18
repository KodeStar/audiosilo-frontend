/**
 * The stored server clock skews' one reader (fe#211). They live in the listening outbox's
 * sync state (`clockSkewMs`), which the outbox reads; it registers that read
 * here as it loads, and `progress-sync`'s merges ask through `readStoredSkews`, so that
 * module never reads the outbox's document itself. A module of its own, imported by both:
 * `progress-sync` cannot import the outbox (the outbox imports it). None registered (a
 * reader loaded without the outbox): no stored skews, only this launch's measurements.
 */
type SkewReader = () => Promise<Record<string, number>>;

let reader: SkewReader | null = null;

/** The outbox's reader of the stored skews (null: none, as before one registered). */
export function provideStoredSkews(read: SkewReader | null): void {
  reader = read;
}

/** Whether a reader is registered yet. */
export function hasStoredSkews(): boolean {
  return reader !== null;
}

/** Each connection's stored skew (ms), through the registered reader; none without one. */
export function readStoredSkews(): Promise<Record<string, number>> {
  return reader ? reader() : Promise.resolve({});
}

/** Whether a connection's server dates its rows on its own clock. */
type ClockGate = (connectionId: string) => boolean;

let serverClockRows: ClockGate | null = null;

/** The outbox's rule for which servers date their rows on their own clock: those its
 * listening goes to as events (`usesListeningSync`). A server of the PUT path keeps each
 * device's own `updated_at`, so its clock says nothing of its rows (null: none registered). */
export function provideServerClockRows(gate: ClockGate | null): void {
  serverClockRows = gate;
}

/** Whether `connectionId`'s rows are dated on its server's clock, so a place read's `Date`
 * header measures the skew they are read with (`noteAnswerClock`). None registered: yes. */
export function rowsOnServerClock(connectionId: string): boolean {
  return serverClockRows ? serverClockRows(connectionId) : true;
}
