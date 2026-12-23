/**
 * Fire and forget a call whose failure the caller has nothing to add to: a press that moves
 * the player (`seekBook`, `seekInTrack`, `goToTrack`, `skipSeconds`), which rejects when the
 * engine refused the move (Android's `ERR_MOVE_NOT_TAKEN`, a Cast receiver that failed it)
 * once the store has put itself right, or plays (`toggle`, `retry`), whose reload can be refused
 * (Android's `ERR_NO_CONTROLLER`) and is then said by the stall watchdog. Left bare, `void` makes that an unhandled rejection.
 * Takes any value (a test's `jest.fn()` returns none).
 */
export function quietly(result: unknown): void {
  void Promise.resolve(result).catch(() => undefined);
}
