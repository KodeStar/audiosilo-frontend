import { useWindowDimensions } from 'react-native';

import { ToastHost } from '@/components/ui/toast';
import { useRootInsets } from '@/components/ui/overlay';
import { usePlayerOnTop, usePlayerSheets } from '@/components/player/player-sheets';
import { useLayout } from '@/lib/layout';
import { useLargeText } from '@/lib/text-scale';
import { usePlayer } from '@/playback/store';

import { useActiveTab } from './destinations';
import { bottomChromeTop, useShellMetrics } from './shell-metrics';
import { toastBottomOffset, toastTopOffset } from './toast-offset';

/**
 * The app's one `ToastHost` (root layout, beside the PortalHost, so a toast also shows
 * over the full-screen player), lifted clear of whatever chrome is at the bottom: the
 * top edge the shell measured (`useShellMetrics`: the phone tab bar and mini player, or
 * the docked player bar), through `toastBottomOffset`. Over a phone's full player under
 * large text it sits below the player's header instead (`toastTopOffset`), unless the page is
 * scrolled so far that there is more room under the play button, or one of the player's sheets
 * is open: up there it would cover the sheet's title row and its Close.
 */
export function ShellToastHost() {
  const phone = useLayout() === 'phone';
  const { height } = useWindowDimensions();
  const insets = useRootInsets();
  const overTabs = useActiveTab() !== null;
  const playerLoaded = usePlayer((s) => s.nowPlaying != null);
  const chromeTop = useShellMetrics((s) => bottomChromeTop(s.edges));
  const bottom = toastBottomOffset({
    overTabs,
    hasChrome: phone || playerLoaded,
    safeBottom: insets.bottom,
    chromeTop,
  });
  const largeText = useLargeText();
  const playerOnTop = usePlayerOnTop();
  const sheetOpen = usePlayerSheets((s) => s.open !== null);
  // Worked out in the selector: the transport's place follows the page's scroll, and only a
  // toast that changes sides needs a render.
  const top = useShellMetrics((s) =>
    toastTopOffset({
      phone,
      largeText,
      playerHeader: playerOnTop && !sheetOpen ? s.playerHeader : undefined,
      transport: s.playerTransport,
      floor: height - bottom,
    }),
  );
  return <ToastHost bottomInset={bottom} topInset={top} />;
}
