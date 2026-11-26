import { castBlockReason, type CastBlockReason } from './cast-media';
import type { CastStatus } from './cast-state';
import type { Book, ChaptersResponse } from '@/api/types';

/** What the Cast button shows: nothing, a button that explains why this book can't be cast
 * (`blocked`), or the button that casts. */
export type CastButtonModel = {
  show: boolean;
  blocked: CastBlockReason | null;
  status: CastStatus;
  deviceName: string | null;
};

/**
 * The Cast button's rule, pure: shown only while a book is loaded, on a device that can
 * cast (`supported`: the native module in this binary with Play services, or Chromium in a
 * secure context) and when the book's server has `cast` (an older server, or one whose
 * flags aren't known yet: no button). Shown while a session is connected whatever the book,
 * so it can always be stopped. Blocked (it explains instead of casting) when the address in
 * use is this device, or the book needs a transcoder the server lacks. Never offered for a
 * podcast episode (`episode`: a cast token never covers one, Bridge Phase 2d-1), unless a
 * session is connected (so it can be stopped). Not offered while the device has no network
 * (`online`: no Cast device can be found, and the SDK's button drew an empty pill, fe#275),
 * unless a session is connected.
 */
export function castButtonModel(input: {
  loaded: boolean;
  /** The loaded item is a podcast episode. */
  episode?: boolean;
  supported: boolean | null;
  /** The device has a network (`useDeviceOnline`). */
  online: boolean;
  canCast: boolean | undefined;
  canTranscode: boolean | undefined;
  baseUrl: string | null;
  book?: Pick<Book, 'codec' | 'direct_playable'> | null;
  chapters?: Pick<ChaptersResponse, 'codec' | 'direct_playable'> | null;
  status: CastStatus;
  deviceName: string | null;
  /** The address in use is behind the connection's auth proxy (`behindProxy`). */
  proxied?: boolean;
}): CastButtonModel {
  const { status, deviceName } = input;
  const connected = status !== 'off';
  const show =
    input.supported === true &&
    (connected || (input.online && input.loaded && !input.episode && input.canCast === true));
  const blocked =
    show && !connected
      ? castBlockReason({
          canCast: input.canCast,
          canTranscode: input.canTranscode,
          baseUrl: input.baseUrl,
          book: input.book,
          chapters: input.chapters,
          proxied: input.proxied,
        })
      : null;
  return { show, blocked, status, deviceName };
}

/**
 * Whether the Cast SDK's own button (`CastButton` on iOS and Android) draws its icon, pure.
 * The SDK hides it while no Cast device is found (`noDevicesAvailable`: Android's
 * MediaRouteButton goes invisible, iOS's GCKUICastButton hides), so the player's pill around
 * it was an empty slot on a network with no Chromecast (seen on an iPhone with the network
 * back after airplane mode); the slot goes with it. On iOS the button still draws before
 * discovery has ever run (discovery starts on its first tap, which asks for local network
 * access: `iosStartDiscoveryAfterFirstTapOnCastButton`), so there it hides only while
 * discovery runs (`discoveryRunning`). On Android the SDK's state can stay `noDevicesAvailable`
 * while the media router lists Cast devices (Play services had published them before the app
 * asked, so no change reached the SDK, FE-CAST-4): it draws while that list has any
 * (`devices`, unknown: none). Unknown (a state not read yet) draws, as before.
 */
export function sdkButtonDraws(
  state: string | null | undefined,
  os: string,
  discoveryRunning: boolean | null,
  devices: number | null = null,
): boolean {
  if (state !== 'noDevicesAvailable') return true;
  if (os === 'ios') return discoveryRunning !== true;
  return os === 'android' && (devices ?? 0) > 0;
}
