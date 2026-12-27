import { stepSegment, type StepState } from '@/components/player/transport';
import { quietly } from '@/lib/quietly';
import { useSettings } from '@/stores/settings';

/**
 * A next (1) / previous (-1) track press from headphones, a keyboard's media keys or the
 * browser's media controls (web Media Session, `onTrackKey`): the listener's choice in
 * Settings, a skip by the skip lengths or a chapter step, read at press time. The apps
 * decide natively, by the same rule (`setConfig`'s `headphoneKeys`).
 */
export function runTrackKey(
  player: StepState & { skipSeconds: (delta: number) => unknown },
  dir: 1 | -1,
): void {
  const { headphoneKeys, skipForward, skipBackward } = useSettings.getState();
  if (headphoneKeys === 'chapter') stepSegment(player, dir);
  else quietly(player.skipSeconds(dir === 1 ? skipForward : -skipBackward));
}
