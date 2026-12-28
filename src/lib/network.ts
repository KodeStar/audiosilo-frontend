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

/** What makes two network reports the same one: Android reports its network again every few
 * seconds, changed or not (the signal's strength moved). */
export const networkKey = (
  s: Pick<Network.NetworkState, 'isConnected' | 'type' | 'isInternetReachable'>,
): string => `${s.type}|${s.isConnected}|${s.isInternetReachable}`;

/** Calls `changed` each time `read` of the device's network says something else than before
 * (`was`: undefined for a report that beats the first read). Returns the stop; the web, and a
 * platform without network events, report nothing. */
function watchNetwork<T>(
  read: (s: Network.NetworkState) => T,
  changed: (now: T, was: T | undefined) => void,
): () => void {
  if (Platform.OS === 'web') return () => undefined;
  let was: T | undefined;
  try {
    const sub = Network.addNetworkStateListener((s) => {
      const now = read(s);
      if (now === was) return;
      const before = was;
      was = now;
      changed(now, before);
    });
    void Promise.resolve(Network.getNetworkStateAsync()).then(
      (s) => {
        was ??= read(s);
      },
      () => undefined,
    );
    return () => sub.remove();
  } catch {
    return () => undefined;
  }
}

/** Calls `listener` whenever the device's network changes (native: Wi-Fi coming back, or a
 * Wi-Fi that now reaches the internet); returns the unsubscribe. Another network of the same
 * kind (a second Wi-Fi, a VPN over it) can read the same and say nothing: a caller that needs
 * its server listens for it too (`onReconnect`). */
export function onNetworkChange(listener: () => void): () => void {
  return watchNetwork(networkKey, () => listener());
}

/** Wi-Fi or Ethernet connected (a Cast device is on the local network). */
const onLan = (s: Network.NetworkState): boolean => s.isConnected === true && isLanType(s.type);

/**
 * Calls `fn` each time the device is back on a local network (Wi-Fi or Ethernet connected after
 * it was not): the Cast rejoin (`cast-rejoin.ts`). Not `watchDeviceOnline`: a phone with mobile
 * data stays online through a Wi-Fi drop, and only the Wi-Fi's return can reach the TV again.
 * Returns the stop; the web reports nothing.
 */
export function watchLanBack(fn: () => void): () => void {
  return watchNetwork(onLan, (now, was) => {
    if (was === false && now) fn();
  });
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
