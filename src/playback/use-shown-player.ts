import { atShownPlace } from './shown-place';
import { usePlayer } from './store';

type PlayerState = ReturnType<typeof usePlayer.getState>;

/** `usePlayer` for a component that shows the live place or chapter: the selector reads the
 * place as screens show it (`atShownPlace`). */
export function useShownPlayer<T>(selector: (s: PlayerState) => T): T {
  return usePlayer((s) => selector(atShownPlace(s)));
}
