import { Platform } from 'react-native';
import * as Network from 'expo-network';

import type { AutoDownloadMode } from '@/stores/settings';

/**
 * Whether an auto-download is allowed under the user's `autoDownloadNext` preference,
 * given the current network. `'never'`/`'always'` are absolute; `'wifi'` allows only an
 * unmetered connection (Wi-Fi or Ethernet).
 *
 * The probe fails open: browsers can't reliably report the connection type and a desktop
 * is almost never metered, so `UNKNOWN`/undefined type, web, and any probe error all
 * allow the download - a failed probe should never block a wifi user. Only a type we
 * positively know is metered/none (cellular, no connection, ...) denies.
 */
export async function canAutoDownload(mode: AutoDownloadMode): Promise<boolean> {
  if (mode === 'never') return false;
  if (mode === 'always') return true;
  // mode === 'wifi'
  if (Platform.OS === 'web') return true; // the browser can't tell us; assume unmetered
  try {
    const state = await Network.getNetworkStateAsync();
    const type = state.type;
    if (type === undefined || type === Network.NetworkStateType.UNKNOWN) return true;
    return isLanType(type);
  } catch {
    return true; // fail open: a failed probe shouldn't strand a user on wifi
  }
}

/** Wi-Fi or Ethernet: an unmetered connection, on the local network. */
const isLanType = (type: Network.NetworkStateType | undefined): boolean =>
  type === Network.NetworkStateType.WIFI || type === Network.NetworkStateType.ETHERNET;

/** Calls `listener` whenever the device's network changes (native: Wi-Fi coming back);
 * returns the unsubscribe. The web reports nothing, and a platform without network
 * events subscribes to nothing. */
export function onNetworkChange(listener: () => void): () => void {
  if (Platform.OS === 'web') return () => undefined;
  try {
    const sub = Network.addNetworkStateListener(() => listener());
    return () => sub.remove();
  } catch {
    return () => undefined;
  }
}

/** Wi-Fi or Ethernet connected (a Cast device is on the local network). */
const onLan = (s: Network.NetworkState | undefined): boolean =>
  s?.isConnected === true && isLanType(s.type);

/**
 * Calls `fn` each time the device is back on a local network (Wi-Fi or Ethernet connected after
 * it was not): the Cast rejoin (`cast-rejoin.ts`). Not `watchDeviceOnline`: a phone with mobile
 * data stays online through a Wi-Fi drop, and only the Wi-Fi's return can reach the TV again.
 * Returns the stop; the web reports nothing.
 */
export function watchLanBack(fn: () => void): () => void {
  if (Platform.OS === 'web') return () => undefined;
  let was: boolean | undefined;
  try {
    const sub = Network.addNetworkStateListener((s) => {
      const now = onLan(s);
      if (was === false && now) fn();
      was = now;
    });
    void Promise.resolve(Network.getNetworkStateAsync()).then(
      (s) => {
        was ??= onLan(s);
      },
      () => undefined,
    );
    return () => sub.remove();
  } catch {
    return () => undefined;
  }
}

/** Is the device on a local network now (Wi-Fi or Ethernet connected)? False when it can't
 * tell, and on the web. */
export async function isOnLan(): Promise<boolean> {
  if (Platform.OS === 'web') return false;
  try {
    return onLan(await Network.getNetworkStateAsync());
  } catch {
    return false;
  }
}
