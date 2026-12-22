import { type ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';

import { isLargeText, useFontScale } from '@/lib/text-scale';
import { cn } from '@/lib/utils';
import { useThemeColors } from '@/theme/use-theme-colors';

import { Icon } from './icon';
import { Text } from './text';
import { touchTarget } from './touch-target';

/** The drawn step button's size in rem (`h-9 w-9`). */
const STEP_REM = 2.25;

/**
 * One − or + button of a stepper: a 36 px circle with a 44 pt target (`touchTarget`: a real
 * frame on iOS and Android, a slop on the web), named for a screen reader. The glyph is
 * ink, like the other secondary controls (one pink thing per view: a Settings pane has a
 * stepper on every row); disabled, the whole button fades.
 */
export function StepButton({
  icon,
  onPress,
  disabled,
  accessibilityLabel,
}: {
  icon: 'minus' | 'plus';
  onPress: () => void;
  disabled?: boolean;
  accessibilityLabel: string;
}) {
  const themed = useThemeColors();
  const { frameClass, hitSlop } = touchTarget(STEP_REM, STEP_REM);
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      hitSlop={hitSlop}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled: !!disabled }}
      className={cn('items-center justify-center', frameClass)}
    >
      <View
        className={cn(
          'h-9 w-9 items-center justify-center rounded-full bg-muted',
          disabled && 'opacity-40',
        )}
      >
        <Icon name={icon} size={14} color={themed.foreground} />
      </View>
    </Pressable>
  );
}

/**
 * The row of a stepper: − value +. Under large text, where that row is wider than its room
 * (a 32 px browser font at 320 or 390: two 72 px buttons beside the value left the + out of
 * the card, fe#267), the value goes above the two buttons. The row's width is the +
 * button's far edge, measured while the row shows at this text size; at another size the
 * row shows again to be measured afresh.
 */
export function StepperFrame({
  minus,
  value,
  plus,
}: {
  minus: ReactNode;
  value: ReactNode;
  plus: ReactNode;
}) {
  const scale = useFontScale();
  const [room, setRoom] = useState(0);
  const [row, setRow] = useState<{ scale: number; width: number } | null>(null);
  const stacked = isLargeText(scale) && room > 0 && row?.scale === scale && row.width > room;
  // One tree either way, so the buttons stay mounted when the value moves: a + press that
  // widens the value past the room must not drop the focus off the + (keyboard, screen
  // reader). Only the value moves, above the buttons' row or between them.
  return (
    <View testID="stepper-room" onLayout={(e) => setRoom(e.nativeEvent.layout.width)}>
      <View
        testID={stacked ? 'stepper-stacked' : undefined}
        className={stacked ? 'self-start items-center gap-2' : 'flex-row items-center'}
      >
        {stacked ? value : null}
        <View className="flex-row items-center gap-3">
          {minus}
          {stacked ? null : value}
          <View
            testID="stepper-plus"
            onLayout={(e) => {
              // The row's width is only measured while the value sits in it.
              if (stacked) return;
              const { x, width } = e.nativeEvent.layout;
              setRow((was) =>
                was?.scale === scale && was.width === x + width ? was : { scale, width: x + width },
              );
            }}
          >
            {plus}
          </View>
        </View>
      </View>
    </View>
  );
}

/** A −/value/+ stepper. Used for skip seconds and playback speed. `label` names the
 * setting, so a screen reader hears "Skip back, less" and the value. */
export function Stepper({
  value,
  onChange,
  step,
  min,
  max,
  format,
  label,
}: {
  value: number;
  onChange: (v: number) => void;
  step: number;
  min: number;
  max: number;
  format: (v: number) => string;
  label: string;
}) {
  const { t } = useTranslation();
  const set = (v: number) => onChange(Math.min(max, Math.max(min, Math.round(v * 100) / 100)));
  return (
    <StepperFrame
      minus={
        <StepButton
          icon="minus"
          onPress={() => set(value - step)}
          disabled={value <= min}
          accessibilityLabel={t('settings.stepper.less', { label })}
        />
      }
      value={
        // A min width, so the buttons don't jump as the value changes, and the value grows
        // with the text size instead of wrapping to "15 / s" (fe#267).
        <Text
          variant="label"
          testID="stepper-value"
          className="min-w-16 text-center"
          numberOfLines={1}
          accessibilityLiveRegion="polite"
        >
          {format(value)}
        </Text>
      }
      plus={
        <StepButton
          icon="plus"
          onPress={() => set(value + step)}
          disabled={value >= max}
          accessibilityLabel={t('settings.stepper.more', { label })}
        />
      }
    />
  );
}
