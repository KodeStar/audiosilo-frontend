import type { TFunction } from 'i18next';
import { type ReactNode, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Platform,
  type StyleProp,
  StyleSheet,
  View,
  type ViewInstance,
  type ViewStyle,
} from 'react-native';

import { AnimatedPressable, type AnimatedPressableProps } from '@/components/ui/animated-pressable';
import { Icon } from '@/components/ui/icon';
import { dismissToast, toast } from '@/components/ui/toast';
import { slopForPx } from '@/components/ui/touch-target';
import { cn } from '@/lib/utils';
import { useSettings } from '@/stores/settings';
import { useThemeColors } from '@/theme/use-theme-colors';

import { ControlPill } from './control-pill';

/**
 * The player's seek lock (fe#245): with the padlock on, the controls that move the place
 * (the seek bars, the skip buttons, previous / next chapter, the chapter list, a sentence of
 * the companion's Text tab) show a hint and move nothing, on every player surface. Play,
 * speed, the sleep timer and the volume stay live, and so do the web's keys and the lock
 * screen, a headset or the car: the lock is against a touch nobody meant.
 *
 * The rule lives here once: a slider spreads what `useSeekLock` gives for its name, a button is
 * a `SeekPressable`, and a move with neither (a tapped sentence) goes through `useSeekMove`.
 */

/** The hint on screen, so another blocked press replaces it instead of stacking up. */
let hint: number | null = null;

function clearHint(): void {
  if (hint !== null) dismissToast(hint);
}

function showLockedHint(t: TFunction): void {
  clearHint();
  hint = toast({ title: t('player.lock.hintTitle'), description: t('player.lock.hint') });
}

/** The lock as a seek control reads it: `onBlocked` (undefined while unlocked) is what a
 * try at it does, `label` adds "locked" to its name for a screen reader. */
function useLock(): {
  locked: boolean;
  onBlocked: (() => void) | undefined;
  label: (name: string) => string;
} {
  const { t } = useTranslation();
  const locked = useSettings((s) => s.seekLocked);
  return {
    locked,
    onBlocked: locked ? () => showLockedHint(t) : undefined,
    label: (name) => (locked ? t('player.lock.control', { label: name }) : name),
  };
}

/** A slider's whole share of the lock, by its name: spread it on the slider. */
export function useSeekLock(): (name: string) => {
  onBlocked: (() => void) | undefined;
  accessibilityLabel: string;
} {
  const { onBlocked, label } = useLock();
  return (name) => ({ onBlocked, accessibilityLabel: label(name) });
}

/** `move`, or while locked the hint in its place: for a tap on something that is neither a
 * slider nor a button of ours (a sentence in the reader document of the Text tab). */
export function useSeekMove(move: (to: number) => void): (to: number) => void {
  return useLock().onBlocked ?? move;
}

/** How a locked button looks, unless it is a row that still has to be read (`dim`). */
const LOCKED_OPACITY = 0.45;

/**
 * A button that moves the place: an `AnimatedPressable` the seek lock can hold. Locked, a
 * press shows the hint, and it is dimmed and announced as disabled, with why. It is never
 * really `disabled`: that would swallow the press and its hint. On the web the attribute is
 * set on the element, since react-native-web turns `aria-disabled` on a button into a real
 * `disabled`, which takes no click. On Android the state switches the native view off
 * (`setEnabled(false)`), and a touch then lands only on a child of it: a locked button holds
 * one its own size, slop and all, or a press beside its icon would show nothing.
 * `disabled` (nothing to move from) is a real one, dimmed the same.
 */
export function SeekPressable({
  onPress,
  accessibilityLabel,
  accessibilityState,
  className,
  dim = true,
  disabled,
  children,
  ...props
}: Omit<AnimatedPressableProps, 'onPress' | 'accessibilityLabel' | 'children'> & {
  onPress: () => void;
  accessibilityLabel: string;
  children?: ReactNode;
  /** Dimmed while locked or disabled (default). */
  dim?: boolean;
}) {
  const { locked, onBlocked, label } = useLock();
  const ref = useRef<ViewInstance>(null);
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const el = ref.current as unknown as HTMLElement | null;
    if (locked || disabled) el?.setAttribute?.('aria-disabled', 'true');
    else el?.removeAttribute?.('aria-disabled');
  }, [locked, disabled]);
  return (
    <AnimatedPressable
      ref={ref}
      accessibilityRole="button"
      {...props}
      // Never `false`: Pressable would put it over the locked state's own `disabled`.
      disabled={disabled || undefined}
      onPress={onBlocked ?? onPress}
      accessibilityLabel={label(accessibilityLabel)}
      accessibilityState={
        locked || disabled ? { ...accessibilityState, disabled: true } : accessibilityState
      }
      className={cn(
        className,
        (locked || disabled) && Platform.select({ web: 'cursor-not-allowed' }),
      )}
    >
      {locked && Platform.OS === 'android' ? (
        <View
          testID="seek-lock-surface"
          collapsable={false}
          hitSlop={props.hitSlop}
          style={StyleSheet.absoluteFill}
        />
      ) : null}
      {/* The content is dimmed, not the button: a press on the web animates its opacity, and
          leaves it at 1. */}
      {(locked || disabled) && dim ? (
        <View style={{ opacity: LOCKED_OPACITY }}>{children}</View>
      ) : (
        children
      )}
    </AnimatedPressable>
  );
}

/**
 * The padlock: a toggle, closed on brand-soft while the seek controls are locked. In the
 * full player's header and beside the dock's transport; the caller sizes it (`size`, px), and
 * its touch grows to the minimum target around it unless the caller says how (`hitSlop`).
 */
export function SeekLockButton({
  size,
  iconSize,
  hitSlop = slopForPx(size),
  style,
  testID,
}: {
  size: number;
  iconSize: number;
  hitSlop?: AnimatedPressableProps['hitSlop'];
  style?: StyleProp<ViewStyle>;
  testID?: string;
}) {
  const { t } = useTranslation();
  const themed = useThemeColors();
  const locked = useSettings((s) => s.seekLocked);
  const setSeekLocked = useSettings((s) => s.setSeekLocked);
  return (
    <ControlPill
      look={locked ? 'active' : 'ghost'}
      label={t('player.lock.toggle')}
      testID={testID}
      onPress={() => {
        clearHint();
        setSeekLocked(!locked);
      }}
      hitSlop={hitSlop}
      {...(Platform.OS === 'web'
        ? { accessibilityRole: 'button' as const, 'aria-pressed': locked }
        : {
            accessibilityRole: 'togglebutton' as const,
            accessibilityState: { checked: locked },
          })}
      style={[{ width: size, height: size }, style]}
    >
      <Icon
        name={locked ? 'lock' : 'lock-open'}
        size={iconSize}
        color={locked ? themed.brandInk : themed.foreground}
      />
    </ControlPill>
  );
}
