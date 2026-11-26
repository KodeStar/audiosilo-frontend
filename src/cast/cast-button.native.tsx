import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AppState, Platform, StyleSheet, View } from 'react-native';
import GoogleCast, { CastButton as SdkCastButton } from 'react-native-google-cast';

import { pillClass } from '@/components/player/control-pill';
import { useThemeColors } from '@/theme/use-theme-colors';

import {
  type CastButtonProps,
  castButtonWhenSupported,
  castLabel,
  DrawnCastButton,
  explainBlocked,
} from './cast-button-parts';
import { sdkButtonDraws } from './cast-button-model';
import { useCastButton } from './use-cast-button';

/**
 * The Cast button on iOS and Android: the Cast SDK's own button (react-native-google-cast's
 * `CastButton`: it opens the SDK's device chooser, starts discovery on its first tap and
 * shows the session's state), in the player's pill. Shown only when the book's server has
 * `cast` and this binary has the Cast module (see `useCastButton`), and only while the SDK's
 * button draws (`useSdkButtonDraws`: it hides itself while no Cast device is found, which
 * left an empty pill). A book that can't be cast gets a button of ours instead that says why.
 */
export const CastButton = castButtonWhenSupported(ShownCastButton);

function ShownCastButton(props: CastButtonProps) {
  const { t } = useTranslation();
  const themed = useThemeColors();
  const model = useCastButton();
  const draws = useSdkButtonDraws(model.show && !model.blocked);
  if (!model.show) return null;
  const label = castLabel(t, model);
  if (model.blocked) {
    const reason = model.blocked;
    return (
      <DrawnCastButton
        {...props}
        model={model}
        label={t('cast.button.blockedLabel')}
        onPress={() => explainBlocked(t, reason)}
      />
    );
  }
  if (!draws) return null;
  const sdk = (
    <SdkCastButton
      accessibilityLabel={label}
      tintColor={themed.foreground}
      style={StyleSheet.absoluteFill}
    />
  );
  // The SDK's button is a native view: its frame is its touch target, so it gets a real
  // 44 pt one (the docked row is 36 pt: the frame overhangs it by 4 pt each side).
  return props.compact ? (
    <View testID={props.testID} style={styles.compact}>
      {sdk}
    </View>
  ) : (
    <View testID={props.testID} className={pillClass(props.look ?? 'ghost', props.className)}>
      {sdk}
    </View>
  );
}

/** How often (ms) the button's discovery is read again while the cast state alone can't tell
 * (`useSdkButtonDraws`): iOS, whether discovery has started; Android, the devices listed. */
const DISCOVERY_CHECK_MS = 2_000;
/** How many times Android reads the devices again (`DISCOVERY_CHECK_MS` apart) after the button
 * mounts or the app comes to the foreground: on a phone with no Cast device the button hides
 * for good, and the read is a hop to the UI thread. */
const ANDROID_DEVICE_READS = 15;

/** Reads the SDK's discovery: on iOS whether it runs (`onRunning`), on Android how many Cast
 * devices the media router lists (`onDevices`). A read that fails tells nothing. */
function readDiscovery(
  ios: boolean,
  onRunning: (running: boolean) => void,
  onDevices: (devices: number) => void,
): void {
  const discovery = GoogleCast.getDiscoveryManager();
  if (ios) discovery.isRunning().then(onRunning, () => undefined);
  else
    discovery.getDevices().then(
      (list) => onDevices(list?.length ?? 0),
      () => undefined,
    );
}

/**
 * Whether the SDK's Cast button draws its icon now (`sdkButtonDraws`): the SDK's cast state
 * as it changes and, on iOS, whether discovery runs; on Android, the devices the media router
 * lists (`onDevicesUpdated`), since the cast state can lag them. Neither has a sure event:
 * discovery starting (iOS: the button's first tap) has none, and the library's device listener
 * (Android) is attached only on an `onHostResume` that a cold start may have passed already. So
 * while the button hangs on that word (`enabled`: the SDK's button would show) it is read again
 * every `DISCOVERY_CHECK_MS`: on iOS while it has not started, on Android (devices listed or
 * not, since they can go with no event too) `ANDROID_DEVICE_READS` times after mount and after
 * each return to the foreground. A read that fails or never answers
 * (Android's getters can hang) leaves the button as the cast state says.
 */
function useSdkButtonDraws(enabled: boolean): boolean {
  const [state, setState] = useState<string | null>(null);
  const [running, setRunning] = useState<boolean | null>(null);
  const [devices, setDevices] = useState<number | null>(null);
  const [woken, setWoken] = useState(0);
  const ios = Platform.OS === 'ios';
  const android = Platform.OS === 'android';
  useEffect(() => {
    let live = true;
    // A change the listener told is newer than a first read that lands after it.
    let heard = false;
    const read = () =>
      readDiscovery(
        ios,
        (r) => live && setRunning(r),
        (n) => live && setDevices(n),
      );
    GoogleCast.getCastState().then(
      (s) => {
        if (live && !heard) setState(s ?? null);
      },
      () => undefined,
    );
    read();
    const stateSub = GoogleCast.onCastStateChanged((s) => {
      heard = true;
      setState(s);
      read();
    });
    const devicesSub = android
      ? GoogleCast.getDiscoveryManager().onDevicesUpdated((list) => setDevices(list.length))
      : null;
    const appSub = android
      ? AppState.addEventListener('change', (app) => {
          if (app === 'active') setWoken((n) => n + 1);
        })
      : null;
    return () => {
      live = false;
      stateSub.remove();
      devicesSub?.remove();
      appSub?.remove();
    };
  }, [ios, android]);
  // Android reads on whatever the last read said: a device that went with no event (the
  // listener a cold start may lack) must take the button with it.
  const waiting = enabled && state === 'noDevicesAvailable' && (ios ? running === false : android);
  useEffect(() => {
    if (!waiting) return;
    let live = true;
    let reads = 0;
    const read = () =>
      readDiscovery(
        ios,
        (r) => live && setRunning(r),
        (n) => live && setDevices(n),
      );
    if (woken > 0) read();
    const timer = setInterval(() => {
      read();
      if (!ios && ++reads >= ANDROID_DEVICE_READS) clearInterval(timer);
    }, DISCOVERY_CHECK_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [waiting, ios, woken]);
  return sdkButtonDraws(state, Platform.OS, running, devices);
}

const styles = StyleSheet.create({ compact: { width: 44, height: 44, margin: -4 } });
