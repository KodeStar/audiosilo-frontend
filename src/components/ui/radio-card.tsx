import { Platform, Pressable, View } from 'react-native';

import { FOCUS_RING_CLASS, Text } from '@/components/ui/text';
import { cn } from '@/lib/utils';

/** One radio card (put a few in a `role="radiogroup"` View): a ring that fills when chosen,
 * the option's name and one line. "What can they listen to?" (`AccessPicker`) and the
 * Generate confirmation's series choice use it. */
export function RadioCard({
  selected,
  title,
  body,
  onPress,
  testID,
}: {
  selected: boolean;
  title: string;
  body: string;
  onPress: () => void;
  testID?: string;
}) {
  return (
    <Pressable
      testID={testID}
      role="radio"
      aria-checked={selected}
      accessibilityState={{ checked: selected }}
      accessibilityLabel={`${title}, ${body}`}
      onPress={onPress}
      className={cn(
        'min-h-[56px] flex-row items-start gap-3 rounded-card border bg-card px-3.5 py-3 active:bg-accent',
        selected ? 'border-primary' : 'border-border',
        Platform.select({ web: `cursor-pointer hover:bg-accent ${FOCUS_RING_CLASS}` }),
      )}
    >
      <View
        className={cn(
          'mt-0.5 h-5 w-5 items-center justify-center rounded-full border-2',
          selected ? 'border-primary' : 'border-border-strong',
        )}
      >
        {selected ? <View className="h-2.5 w-2.5 rounded-full bg-primary" /> : null}
      </View>
      <View className="min-w-0 flex-1 gap-0.5">
        <Text variant="label">{title}</Text>
        <Text variant="caption">{body}</Text>
      </View>
    </Pressable>
  );
}
