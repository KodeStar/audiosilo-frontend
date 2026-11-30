import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Platform, StyleSheet, View } from 'react-native';
import GoogleCast, { CastButton as SdkCastButton } from 'react-native-google-cast';

import { pillClass } from '@/components/player/control-pill';
import { onForeground } from '@/lib/when-active';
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

/** How often (ms) Android reads the listed devices again (`useSdkButtonDraws`). */
const DISCOVERY_CHECK_MS = 2_000;
/** How many times Android reads the devices again (`DISCOVERY_CHECK_MS` apart) after the button
 * starts waiting or the app comes to the foreground: on a phone with no Cast device the button hides
 * for good, and the read is a hop to the UI thread. */
const ANDROID_DEVICE_READS = 15;

/**
 * Whether the SDK's Cast button draws its icon now (`sdkButtonDraws`): the SDK's cast state
 * as it changes and, on iOS, whether discovery runs, read again on each device list the SDK
 * publishes (the patched iOS bridge also publishes one when discovery starts, the button's
 * first tap, so no poll is needed). On Android the cast state can lag the devices the media
 * router lists, so the button also follows them (`onDevicesUpdated`). The patched Android bridge
 * asks the media router for the app's receivers on each resume and on `startDiscovery`, which
 * each read window below sends too (a start while the phone was locked can miss the first). A
 * device can go with no event, so while the button hangs on that word (`enabled`: the SDK's button
 * would show and the state says none) Android reads the devices at once, then every
 * `DISCOVERY_CHECK_MS`, `ANDROID_DEVICE_READS` times, and again after each return to the
 * foreground. The newest word on the devices wins: a read that answers after a later read or
 * an event already did (Android's getters can hang) is dropped. A read that fails or never
 * answers leaves the button as the cast state says.
 */
function useSdkButtonDraws(enabled: boolean): boolean {
  const [state, setState] = useState<string | null>(null);
  const [running, setRunning] = useState<boolean | null>(null);
  const [devices, setDevices] = useState<number | null>(null);
  // Android's word on the devices, in the order asked (`asked`) and the newest one applied
  // (`told`), shared by the listener and the reads.
  const devicesWord = useRef({ asked: 0, told: 0 });
  const ios = Platform.OS === 'ios';
  useEffect(() => {
    let live = true;
    // A change the listener told is newer than a first read that lands after it.
    let heard = false;
    let read = 0;
    const discovery = GoogleCast.getDiscoveryManager();
    const readRunning = () => {
      if (!ios) return;
      const seq = ++read;
      discovery.isRunning().then(
        (r) => {
          if (live && read === seq) setRunning(r);
        },
        () => undefined,
      );
    };
    GoogleCast.getCastState().then(
      (s) => {
        if (live && !heard) setState(s ?? null);
      },
      () => undefined,
    );
    readRunning();
    const stateSub = GoogleCast.onCastStateChanged((s) => {
      heard = true;
      setState(s);
      readRunning();
    });
    const word = devicesWord.current;
    const devicesSub = discovery.onDevicesUpdated(
      ios
        ? readRunning
        : (list) => {
            if (!live) return;
            word.told = ++word.asked;
            setDevices(list?.length ?? 0);
          },
    );
    return () => {
      live = false;
      stateSub.remove();
      devicesSub.remove();
    };
  }, [ios]);
  // Android reads whether or not devices are listed: one can go with no event (the listener
  // a cold start may lack), and the button must go with it.
  const waiting = !ios && enabled && state === 'noDevicesAvailable';
  useEffect(() => {
    if (!waiting) return;
    let live = true;
    let timer: ReturnType<typeof setInterval> | undefined;
    const discovery = GoogleCast.getDiscoveryManager();
    const word = devicesWord.current;
    const read = () => {
      const ticket = ++word.asked;
      discovery.getDevices().then(
        (list) => {
          if (!live || ticket < word.told) return;
          word.told = ticket;
          setDevices(list?.length ?? 0);
        },
        () => undefined,
      );
    };
    const readWindow = () => {
      clearInterval(timer);
      let reads = 0;
      // Ask the media router for the app's receivers again (after a start while locked).
      void discovery.startDiscovery().catch(() => undefined);
      read();
      timer = setInterval(() => {
        read();
        if (++reads >= ANDROID_DEVICE_READS) clearInterval(timer);
      }, DISCOVERY_CHECK_MS);
    };
    readWindow();
    const stopForeground = onForeground(readWindow);
    return () => {
      live = false;
      clearInterval(timer);
      stopForeground();
    };
  }, [waiting]);
  return sdkButtonDraws(state, Platform.OS, running, devices);
}

const styles = StyleSheet.create({ compact: { width: 44, height: 44, margin: -4 } });
