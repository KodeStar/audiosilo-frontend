import { View } from 'react-native';

import { cn } from '@/lib/utils';

/**
 * A thin progress bar (STYLEGUIDE section 8): a rounded track (`h-1 bg-track`; size or
 * recolour it with `className`) and the brand fill (recolour it with `fillClassName`: a
 * second bar in a view whose one pink thing is elsewhere) at `fraction` (0..1), never
 * thinner than `minPercent` so a started bar shows. The brand fill is 3:1 on the track;
 * high contrast moves the track's own colour further from the page (tokens.json), with
 * no outline. Decorative: the text beside it says the figure.
 */
export function ProgressBar({
  fraction,
  minPercent = 0,
  className,
  fillClassName,
  fillTestID,
}: {
  fraction: number;
  minPercent?: number;
  className?: string;
  fillClassName?: string;
  fillTestID?: string;
}) {
  const percent = Math.max(minPercent, Math.min(1, Math.max(0, fraction)) * 100);
  return (
    <View className={cn('h-1 overflow-hidden rounded-full bg-track', className)}>
      <View
        testID={fillTestID}
        className={cn('h-full rounded-full bg-brand', fillClassName)}
        style={{ width: `${percent}%` }}
      />
    </View>
  );
}
