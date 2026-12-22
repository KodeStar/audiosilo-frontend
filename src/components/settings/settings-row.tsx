import { createContext, type ReactNode, useContext, useState } from 'react';
import { View } from 'react-native';

import { Card } from '@/components/ui/card';
import { Text } from '@/components/ui/text';
import { useLargeText } from '@/lib/text-scale';
import { cn } from '@/lib/utils';

import { INLINE_MIN } from './settings-model';

/** Whether the card around a row is wide enough to put a wide control beside its label. */
const InlineContext = createContext(false);

/** A pane's card (the prototype's `card` around `SetRow`s): rows separated by hairlines.
 * It measures itself, so its rows put a wide control beside or under their label by the
 * room the card actually has. */
export function SettingsCard({ children, testID }: { children: ReactNode; testID?: string }) {
  const [width, setWidth] = useState(0);
  return (
    <Card
      testID={testID}
      className="overflow-hidden px-4 py-0 lg:px-5"
      onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
    >
      <InlineContext.Provider value={width >= INLINE_MIN}>{children}</InlineContext.Provider>
    </Card>
  );
}

/**
 * One setting: its label, an optional description, and its control. A string
 * description is one caption line; pass nodes for several (each its own caption `Text`).
 * - `compact` (a stepper, a select): always beside the label.
 * - `wide` (a segmented control): beside it in a wide card, under it in a narrow one.
 * - `block` (a wrapping list, a status line): always under it, full width.
 * Under large text (`useLargeText`) every control goes under its label: beside a stepper
 * the words had a letter's width left ("Skip fo/rward").
 * Every row but the card's first has a hairline above it.
 */
export function SettingRow({
  label,
  description,
  control = 'compact',
  first,
  children,
  testID,
}: {
  label: string;
  description?: ReactNode;
  control?: 'compact' | 'wide' | 'block';
  first?: boolean;
  children?: ReactNode;
  testID?: string;
}) {
  const wideCard = useContext(InlineContext);
  const large = useLargeText();
  const inline = !large && (control === 'compact' || (control === 'wide' && wideCard));
  return (
    <View
      testID={testID}
      className={cn(
        'py-3.5',
        !first && 'border-t border-border',
        inline ? 'flex-row flex-wrap items-center justify-between gap-4' : 'gap-2.5',
      )}
    >
      {/* Inline, the words take the room the control leaves (`flex-1`, not `shrink`): a
          shrunk column kept the height of its unshrunk one-line text on native (Yoga), so
          a description that wrapped beside two buttons was cut to its first line. They
          keep a rem min width and the row wraps, so below large text a stepper too wide
          for the row moves under its label instead of leaving it a letter's width ("Skip
          back" at a 20 px browser font on a 320 px screen, fe#305). */}
      <View
        testID={testID ? `${testID}-text` : undefined}
        className={cn('gap-0.5', inline && 'min-w-20 flex-1')}
      >
        <Text>{label}</Text>
        {typeof description === 'string' && description ? (
          <Text variant="caption">{description}</Text>
        ) : (
          description || null
        )}
      </View>
      {children ? (
        <View className={control === 'wide' && inline ? 'w-[280px] shrink-0' : undefined}>
          {children}
        </View>
      ) : null}
    </View>
  );
}
