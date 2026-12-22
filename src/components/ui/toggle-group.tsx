import * as ToggleGroupPrimitive from '@rn-primitives/toggle-group';
import { Fragment, type ReactNode, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  type LayoutChangeEvent,
  Platform,
  ScrollView,
  View,
  type ScrollViewInstance,
} from 'react-native';
import { useReducedMotion } from 'react-native-reanimated';
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg';

import { formatCount } from '@/lib/format';
import { isLargeText, linesFor, useFontScale } from '@/lib/text-scale';
import { useDomId } from '@/lib/use-dom-id';
import { useLatestRef } from '@/lib/use-latest';
import { cn } from '@/lib/utils';
import { tabularNums } from '@/theme/tabular-nums';
import { useThemeColors } from '@/theme/use-theme-colors';

import { Button } from './button';
import { HORIZONTAL_SCROLLER } from './horizontal-scroller';
import { FOCUS_RING_CLASS, Text, TextClassContext } from './text';
import { slopForPx, slopTo44 } from './touch-target';

/**
 * The Stacks segmented control (STYLEGUIDE.md section 8: "muted track + raised card for
 * the active item"), built on react-native-reusables' ToggleGroup in `single` mode.
 *
 * It is a single choice that switches something in place, so it carries radio
 * semantics: the track is a `radiogroup` and each segment a `radio` whose `checked`
 * state says which is chosen (rn-primitives on native; set explicitly on web, where
 * rn-primitives would otherwise mark the items as plain buttons). For tabs that own a
 * panel, use `Tabs` (./tabs) instead.
 */
const track = 'rounded-[11px] border border-border bg-muted p-[3px]';

// A min height, not a height: a label that wraps under large text grows the segment.
const itemBase = cn(
  'min-h-[30px] flex-row items-center justify-center gap-1.5 rounded-lg border border-transparent px-3',
  Platform.select({
    web: `cursor-pointer select-none whitespace-nowrap transition-colors ${FOCUS_RING_CLASS}`,
  }),
);

/** A measured segment (`SegmentMeasures`): out of the flow, as wide as its content (up to
 * the room). */
const MEASURE = 'absolute left-0 top-0';

// The raised segment. Dark mode lifts it to `secondary`: the dark `card` is darker
// than the `muted` track, so a card-coloured segment would read as sunken.
const segmentActive =
  'border-border bg-card shadow-xs dark:border-border-strong dark:bg-secondary dark:shadow-none';

export function ToggleGroup({
  className,
  children,
  ...props
}: React.ComponentProps<typeof ToggleGroupPrimitive.Root> & { className?: string }) {
  return (
    <ToggleGroupPrimitive.Root
      role={props.type === 'single' ? 'radiogroup' : 'group'}
      className={cn('flex-row gap-0.5', track, className)}
      {...props}
    >
      {children}
    </ToggleGroupPrimitive.Root>
  );
}

/** A segment's type: one weight chosen or not, so a choice never moves the widths. */
const SEGMENT_TEXT = 'font-sans-semibold text-sm';

export function ToggleGroupItem({
  className,
  children,
  ...props
}: React.ComponentProps<typeof ToggleGroupPrimitive.Item> & { className?: string }) {
  const { value, type } = ToggleGroupPrimitive.useRootContext();
  const selected = ToggleGroupPrimitive.utils.getIsSelected(value, props.value);
  return (
    <TextClassContext.Provider
      value={cn(SEGMENT_TEXT, selected ? 'text-foreground' : 'text-muted-foreground')}
    >
      <ToggleGroupPrimitive.Item
        // A 30 tall segment in a 36 track; the slop makes the touch the minimum target.
        hitSlop={{ top: slopForPx(30), bottom: slopForPx(30) }}
        className={cn(
          itemBase,
          selected && segmentActive,
          props.disabled && 'opacity-50',
          className,
        )}
        // Space presses a radio/checkbox like Enter (@/lib/rnw-button-fix).
        {...(Platform.OS === 'web' && {
          role: type === 'single' ? 'radio' : 'checkbox',
          'aria-checked': selected,
        })}
        {...props}
      >
        {children}
      </ToggleGroupPrimitive.Item>
    </TextClassContext.Provider>
  );
}

export type SegmentedOption<T extends string> = {
  value: T;
  label: string;
  /** An optional count after the label, in subtle tabular figures (STYLEGUIDE section 8:
   * the sub-nav's "Authors 612"). It is part of the segment's accessible name. */
  count?: number;
};

/** A label's hyphens with a word joiner after each, so a line never breaks inside a
 * hyphenated word ("On Wi- / Fi"). The joiner is zero width; the segment's accessible
 * name keeps the plain label. */
function unbreakableLabel(label: string): string {
  return label.replace(/-/g, '-\u2060');
}

/** A segment's width with its label on one line (`max`) and with only its longest word
 * per line (`min`), padding and count included. */
type SegmentSize = { min: number; max: number };

/**
 * The widths of a `grow` control's segments in `room` px (the track's inside): each
 * starts at its longest word and the rest of the room is shared out evenly, a segment
 * taking no more than its one-line width until every one has it (the auto columns of a
 * table). So a label stays on one line whenever the labels fit, and the longest ones wrap
 * between words first when they don't. `null` when even the longest words don't fit side
 * by side: the segments stack then.
 */
export function shareSegments(room: number, sizes: SegmentSize[]): number[] | null {
  const widths = sizes.map((s) => s.min);
  let free = room - widths.reduce((sum, w) => sum + w, 0);
  if (free < 0) return null;
  let open = sizes.map((_, i) => i).filter((i) => sizes[i].max > widths[i]);
  while (free > 0.01 && open.length) {
    const share = free / open.length;
    open = open.filter((i) => {
      const give = Math.min(share, sizes[i].max - widths[i]);
      widths[i] += give;
      free -= give;
      return sizes[i].max - widths[i] > 0.01;
    });
  }
  return free > 0.01 ? widths.map((w) => w + free / widths.length) : widths;
}

/** The track's border and padding (`track`: 1 + 3 a side). */
const TRACK_INSET = 8;
/** The gap between segments (`gap-0.5`). Counted at the text scale: on the web it is a
 * rem and grows with the root font; on native that leaves a pixel or two spare. */
const SEGMENT_GAP = 2;

/**
 * A typed one-of-N segmented control over a string union: the common case of
 * `ToggleGroup type="single"` with one text segment per option. Pressing the chosen
 * segment again keeps it chosen (a toggle group would otherwise clear it).
 */
export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  grow,
  scrollable,
  wrap,
  accessibilityLabel,
  className,
}: {
  options: SegmentedOption<T>[];
  value: T;
  onChange: (value: T) => void;
  /** Segments filling the row, each as wide as its label and sharing the rest
   * (`shareSegments`): a label stays on one line while they fit and wraps between words,
   * never inside one, where they don't (fe#417: "Invite code" at 320 px). Where even the
   * longest words don't fit side by side, the segments stack, as under large text. Ignored
   * when `scrollable` (a scroller has no width to divide, and a flex-1 segment in one
   * collapses to nothing). */
  grow?: boolean;
  /** Scroll horizontally when the options don't fit (long labels, many options): the
   * chosen segment is kept in view and scroll arrows mark the sides with more. */
  scrollable?: boolean;
  /** Wrap onto more lines instead (a long list such as the languages). */
  wrap?: boolean;
  /** The group's accessible name: what is being chosen ("Reading order"). */
  accessibilityLabel?: string;
  className?: string;
}) {
  const scale = useFontScale();
  const large = isLargeText(scale);
  const shares = !!grow && !scrollable;
  // A grown control's room and its segments' measured sizes (`SegmentMeasures`), at this
  // text size and language: unknown until the first layout, when the segments share the
  // row by flex alone.
  const [room, setRoom] = useState(0);
  const [sizes, setSizes] = useState<Partial<Record<string, SegmentSize>>>({});
  // Each measure lands here first; the control draws again only once every segment has
  // both, not once per measure (each arrives on its own on the web).
  const measured = useRef<Partial<Record<string, Partial<SegmentSize>>>>({});
  const known = options.map((o) => sizes[o.value]);
  const widths =
    shares && !large && room > 0 && known.every((k) => k !== undefined)
      ? shareSegments(
          room - TRACK_INSET - SEGMENT_GAP * Math.max(1, scale) * (options.length - 1),
          known as SegmentSize[],
        )
      : undefined;
  // Under large text a control that does not scroll stacks its segments, one per line at
  // the full width, and a label wraps rather than cut the chosen option to "Sys...". A
  // scrolling one keeps its row (it has the room) with whole labels. A grown one also
  // stacks where its longest words don't fit side by side (DE at 20 px on 320).
  const stacked = !scrollable && (large || widths === null);
  const shared = shares && !stacked;
  const items = (onItemLayout?: (value: T, e: LayoutChangeEvent) => void) =>
    options.map((o, i) => (
      <ToggleGroupItem
        key={o.value}
        value={o.value}
        onLayout={onItemLayout ? (e) => onItemLayout(o.value, e) : undefined}
        accessibilityLabel={o.count === undefined ? o.label : `${o.label}, ${o.count}`}
        className={cn(
          stacked && 'py-1',
          shared && 'flex-auto',
          (stacked || shared) && Platform.OS === 'web' && 'whitespace-normal',
        )}
        style={
          shared && widths
            ? { flexBasis: widths[i], flexGrow: 1, flexShrink: 1, minWidth: known[i]?.min }
            : undefined
        }
      >
        <Text
          numberOfLines={shared ? undefined : linesFor(1, stacked)}
          className={cn((stacked || shared) && 'shrink', shared && 'text-center')}
        >
          {stacked || shared ? unbreakableLabel(o.label) : o.label}
        </Text>
        {o.count === undefined ? null : <SegmentCount count={o.count} />}
      </ToggleGroupItem>
    ));
  const control = (
    <ToggleGroup
      type="single"
      value={value}
      onValueChange={(next) => {
        if (next) onChange(next as T);
      }}
      accessibilityLabel={accessibilityLabel}
      className={cn(wrap && 'flex-wrap', (scrollable || stacked) && 'flex-col', className)}
    >
      {scrollable ? (
        <SegmentScroller value={value}>{(onItemLayout) => items(onItemLayout)}</SegmentScroller>
      ) : (
        items()
      )}
    </ToggleGroup>
  );
  if (!shares) return control;
  return (
    <View testID="segment-room" onLayout={(e) => setRoom(e.nativeEvent.layout.width)}>
      {control}
      {large ? null : (
        <SegmentMeasures
          options={options}
          onMeasure={(v, key, width) => {
            const all = measured.current;
            if (all[v]?.[key] === width) return;
            all[v] = { ...all[v], [key]: width };
            if (options.every((o) => all[o.value]?.min && all[o.value]?.max)) {
              setSizes({ ...all } as Record<string, SegmentSize>);
            }
          }}
        />
      )}
    </View>
  );
}

function SegmentCount({ count }: { count: number }) {
  return (
    <Text
      className="font-sans text-[11px] web:text-[0.6875rem] text-subtle-foreground"
      style={tabularNums}
    >
      {formatCount(count)}
    </Text>
  );
}

/**
 * A grown control's segments drawn unseen, to measure each one's width with its label on
 * one line and with only its longest word per line (`SegmentSize`), at the text size and
 * language they are drawn in: they lay out again when either changes. Hidden from screen
 * readers and touches. A measure rounds up a pixel, so a label measured on one line stays
 * on one in a segment that wide.
 */
function SegmentMeasures<T extends string>({
  options,
  onMeasure,
}: {
  options: SegmentedOption<T>[];
  onMeasure: (value: T, key: keyof SegmentSize, width: number) => void;
}) {
  const measure = (v: T, key: keyof SegmentSize) => (e: LayoutChangeEvent) =>
    onMeasure(v, key, Math.ceil(e.nativeEvent.layout.width) + 1);
  return (
    <View
      testID="segment-measures"
      pointerEvents="none"
      aria-hidden
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="absolute inset-x-0 top-0 opacity-0"
    >
      <TextClassContext.Provider value={SEGMENT_TEXT}>
        {options.map((o) => {
          const label = unbreakableLabel(o.label);
          const count = o.count === undefined ? null : <SegmentCount count={o.count} />;
          return (
            <Fragment key={o.value}>
              <View
                testID={`segment-measure-${o.value}-max`}
                className={cn(itemBase, MEASURE)}
                onLayout={measure(o.value, 'max')}
              >
                <Text numberOfLines={1}>{label}</Text>
                {count}
              </View>
              <View
                testID={`segment-measure-${o.value}-min`}
                className={cn(itemBase, MEASURE)}
                onLayout={measure(o.value, 'min')}
              >
                <View>
                  {label.split(/\s+/).map((word, i) => (
                    <Text key={i} numberOfLines={1}>
                      {word}
                    </Text>
                  ))}
                </View>
                {count}
              </View>
            </Fragment>
          );
        })}
      </TextClassContext.Provider>
    </View>
  );
}

/** The width of the fade over a cut-off side of a scrolling segmented control. */
const FADE = 28;

/**
 * The horizontal scroller of a `scrollable` SegmentedControl. A plain scroller hid the
 * segments past its edge with nothing to say they were there (the Library's Folders on
 * an 834 wide tablet), and a chosen segment could sit cut off at the edge. So it:
 * - scrolls the chosen segment fully into view (clear of the fade) when it changes or
 *   first lays out;
 * - fades the side(s) that have more, with labelled scroll arrows;
 * - on the web, turns a mouse wheel's vertical scroll into a horizontal one while the
 *   pointer is over it (a mouse can't scroll sideways otherwise).
 */
function SegmentScroller<T extends string>({
  value,
  children,
}: {
  value: T;
  children: (onItemLayout: (value: T, e: LayoutChangeEvent) => void) => ReactNode;
}) {
  const { t } = useTranslation();
  const ref = useRef<ScrollViewInstance>(null);
  const reduced = useReducedMotion();
  const [layouts, setLayouts] = useState<Partial<Record<string, { x: number; width: number }>>>({});
  const [viewport, setViewport] = useState(0);
  const [content, setContent] = useState(0);
  const [x, setX] = useState(0);
  // The effect below reads the scroll position without re-running on the reader's scroll.
  const xRef = useLatestRef(x);
  const selected = layouts[value];

  useEffect(() => {
    if (!selected || viewport <= 0) return;
    const cur = xRef.current;
    let next = cur;
    if (selected.x - FADE < cur) next = Math.max(0, selected.x - FADE);
    else if (selected.x + selected.width + FADE > cur + viewport)
      next = Math.min(content - viewport, selected.x + selected.width + FADE - viewport);
    if (Math.abs(next - cur) > 1) ref.current?.scrollTo({ x: next, animated: !reduced });
    // Positions, not the object: a re-render must not scroll back over the reader's own.
  }, [selected?.x, selected?.width, viewport, content, reduced]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const node = (
      ref.current as unknown as { getScrollableNode?: () => HTMLElement } | null
    )?.getScrollableNode?.();
    if (!node) return;
    const onWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      if (node.scrollWidth <= node.clientWidth) return;
      e.preventDefault();
      node.scrollLeft += e.deltaY;
    };
    node.addEventListener('wheel', onWheel, { passive: false });
    return () => node.removeEventListener('wheel', onWheel);
  }, []);

  const overflow = content - viewport > 1;
  const moreLeft = overflow && x > 1;
  const moreRight = overflow && x + viewport < content - 1;
  const scroll = (direction: -1 | 1) =>
    ref.current?.scrollTo({
      x: Math.max(0, Math.min(content - viewport, x + direction * (viewport - FADE))),
      animated: !reduced,
    });
  return (
    <View className="relative min-w-0">
      <ScrollView
        ref={ref}
        testID="segment-scroller"
        horizontal
        style={HORIZONTAL_SCROLLER}
        showsHorizontalScrollIndicator={false}
        contentContainerClassName="flex-row gap-0.5"
        scrollEventThrottle={32}
        onLayout={(e) => setViewport(e.nativeEvent.layout.width)}
        onContentSizeChange={(w) => setContent(w)}
        onScroll={(e) => setX(e.nativeEvent.contentOffset.x)}
      >
        {children((v, e) => {
          const { x: lx, width } = e.nativeEvent.layout;
          setLayouts((prev) =>
            prev[v]?.x === lx && prev[v]?.width === width
              ? prev
              : { ...prev, [v]: { x: lx, width } },
          );
        })}
      </ScrollView>
      {moreLeft ? <EdgeFade side="left" /> : null}
      {moreRight ? <EdgeFade side="right" /> : null}
      {moreLeft ? (
        <Button
          variant="outline"
          size="sm"
          icon="chevron-left"
          hitSlop={ARROW_SLOP}
          accessibilityLabel={t('common.scrollPrevious')}
          onPress={() => scroll(-1)}
          className="absolute left-0 top-0 w-7 px-0"
        />
      ) : null}
      {moreRight ? (
        <Button
          variant="outline"
          size="sm"
          icon="chevron-right"
          hitSlop={ARROW_SLOP}
          accessibilityLabel={t('common.scrollNext')}
          onPress={() => scroll(1)}
          className="absolute right-0 top-0 w-7 px-0"
        />
      ) : null}
    </View>
  );
}

/** A scroll arrow (`w-7`, a 30 px tall `sm` button) grown to a 44 pt touch target. */
const ARROW_SLOP = { top: 7, bottom: 7, left: slopTo44(1.75), right: slopTo44(1.75) };

function EdgeFade({ side }: { side: 'left' | 'right' }) {
  const id = useDomId('fade');
  const muted = useThemeColors().muted;
  const left = side === 'left';
  return (
    <View
      testID={`segment-fade-${side}`}
      pointerEvents="none"
      aria-hidden
      style={{ position: 'absolute', top: 0, bottom: 0, width: FADE, [side]: 0 }}
    >
      <Svg width="100%" height="100%">
        <Defs>
          <LinearGradient id={id} x1="0" y1="0" x2="1" y2="0">
            <Stop offset={0} stopColor={muted} stopOpacity={left ? 1 : 0} />
            <Stop offset={1} stopColor={muted} stopOpacity={left ? 0 : 1} />
          </LinearGradient>
        </Defs>
        <Rect width="100%" height="100%" fill={`url(#${id})`} />
      </Svg>
    </View>
  );
}
