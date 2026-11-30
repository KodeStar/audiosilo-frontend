import type { TFunction } from 'i18next';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  type AccessibilityActionEvent,
  Platform,
  Pressable,
  View,
  type ViewInstance,
} from 'react-native';
import {
  GestureDetector,
  type PanGestureConfig,
  usePanGesture,
} from 'react-native-gesture-handler';
import Animated, {
  runOnJS,
  type SharedValue,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';

import type { QueueEntry } from '@/api/types';
import { BookCover } from '@/components/library/book-cover';
import { slopTo44 } from '@/components/player/control-pill';
import { AnimatedPressable } from '@/components/ui/animated-pressable';
import { Icon } from '@/components/ui/icon';
import { Skeleton } from '@/components/ui/skeleton';
import { FOCUS_RING_CLASS, Text } from '@/components/ui/text';
import { formatDuration } from '@/lib/format';
import { useOpen } from '@/lib/open';
import { bookTitle } from '@/lib/paths';
import { bookSeriesNumber } from '@/lib/series-position';
import { webKeyDown } from '@/lib/keyboard';
import { linesFor, useLargeText } from '@/lib/text-scale';
import { useLatest } from '@/lib/use-latest';
import { cn } from '@/lib/utils';
import { useThemeColors } from '@/theme/use-theme-colors';

import {
  dragShift,
  dragTarget,
  dropIndex,
  entryKey,
  entryState,
  keyMove,
  moveItem,
  type ProgressIndex,
} from './up-next-model';

const SHIFT_MS = 150;

/** A queued book's name, from its indexed metadata, else its folder. */
export function entryTitle(e: QueueEntry): string {
  return bookTitle(e.book?.title, e.path);
}

/** The row's second line: "Series · 2" or the author, then where the listener is
 * ("55%", "Finished") or, before they start, the book's length. */
export function entryCaption(e: QueueEntry, progress: ProgressIndex, t: TFunction): string {
  const b = e.book;
  const number = b ? bookSeriesNumber(b) : '';
  const where = b?.series ? (number ? `${b.series} · ${number}` : b.series) : (b?.author ?? '');
  const state = entryState(progress.get(entryKey(e)));
  const status =
    state.kind === 'finished'
      ? t('upnext.finished')
      : state.kind === 'progress'
        ? t('upnext.percent', { percent: state.percent })
        : formatDuration(b?.duration);
  return [where, status].filter(Boolean).join(' · ');
}

type DragValues = {
  /** The lifted entry (`entryKey`), its row at the lift, and its row in the list now. */
  key: SharedValue<string | null>;
  origin: SharedValue<number>;
  from: SharedValue<number>;
  dy: SharedValue<number>;
  step: SharedValue<number>;
};

/**
 * The queue, reorderable three ways, every one a positioned add of ONE entry (`onMove`
 * with its index in this visible list - never a whole-list PUT, which would drop the
 * rows the listener can't see):
 * - drag the grip (gesture-handler: a mouse on the web; on touch, hold the grip briefly
 *   so a scroll isn't taken for a drag);
 * - the keyboard (web): ArrowUp/ArrowDown on a focused grip, or Alt/Option+Arrow anywhere
 *   in the row; focus stays on the moved row;
 * - a screen reader's "Move up" / "Move down" actions on the grip.
 * The new order shows at once and gives way to the server's answer when it arrives. While a
 * row is lifted the list holds the order the drag started with, and the drop puts the entry
 * into the latest queue beside the row it was dropped against (`dropIndex`); the entry
 * leaving the queue ends the drag.
 */
export function QueueList({
  entries,
  progress,
  connectionId,
  onMove,
  onRemove,
  onPlay,
  onNavigate,
}: {
  entries: readonly QueueEntry[];
  progress: ProgressIndex;
  connectionId: string;
  onMove: (entry: QueueEntry, to: number) => Promise<boolean>;
  onRemove: (entry: QueueEntry) => void;
  onPlay: (entry: QueueEntry) => void;
  /** Runs before a row opens its book's page (the sheet closes itself then). */
  onNavigate?: () => void;
}) {
  // An optimistic order (the same entries, moved) until the server's queue next changes.
  const [pending, setPending] = useState<{
    base: readonly QueueEntry[];
    list: QueueEntry[];
  } | null>(null);
  const latest = pending && pending.base === entries ? pending.list : entries;
  // While a row is lifted the list keeps the order the drag started with: a queue refresh
  // that moved another row above it re-ordered the DOM under the pointer and the browser
  // cancelled the drag (lostpointercapture). The drop applies to the latest queue.
  const [held, setHeld] = useState<{ key: string; list: readonly QueueEntry[] } | null>(null);
  const latestIndexes = useMemo(() => indexByKey(latest), [latest]);
  const holding = held !== null && latestIndexes.has(held.key);
  // The lifted entry left the queue: the drag ends (below) and the hold goes with it, so the
  // same book queued again later never brings the old order back.
  if (held && !holding) setHeld(null);
  const shown = holding ? held.list : latest;
  const { t } = useTranslation();
  const [refocus, setRefocus] = useState<string | null>(null);
  const key = useSharedValue<string | null>(null);
  const origin = useSharedValue(-1);
  const from = useSharedValue(-1);
  const dy = useSharedValue(0);
  const step = useSharedValue(0);
  const drag = useMemo<DragValues>(
    () => ({ key, origin, from, dy, step }),
    [key, origin, from, dy, step],
  );
  const indexes = useMemo(
    () => (shown === latest ? latestIndexes : indexByKey(shown)),
    [shown, latest, latestIndexes],
  );

  // The queue changed under a drag: drop the drag if the lifted entry went, else follow its
  // row (it stays put once the list is held).
  useEffect(() => {
    const lifted = key.get();
    if (lifted === null) return;
    if (!latestIndexes.has(lifted)) {
      key.set(null);
      from.set(-1);
      return;
    }
    from.set(indexes.get(lifted) ?? -1);
  }, [key, from, indexes, latestIndexes]);

  // The order on screen, which a row lifted while another is held keeps too.
  const lift = useLatest((lifted: string) => setHeld({ key: lifted, list: shown }));
  // A drag that ended, dropped or cancelled, lets the list show the latest queue again; a
  // touch on another grip that never lifted leaves the held list alone.
  const release = useCallback(
    (lifted: string) => setHeld((h) => (h?.key === lifted ? null : h)),
    [],
  );

  // A row can re-render during a drag. `toIndex` is a slot in the order shown (held through
  // a drag): the entry goes into the latest queue beside the row it was dropped against, so
  // rows added, removed or moved during the drag keep the server's order around it.
  const move = useLatest((lifted: string, toIndex: number, viaKeyboard = false) => {
    // A drop puts the row down here, with the new order: cleared on the UI thread as the
    // gesture ended, the rows snapped back to the held order until this render.
    if (key.get() === lifted) key.set(null);
    release(lifted);
    const fromIndex = latestIndexes.get(lifted) ?? -1;
    toIndex = dropIndex(
      shown.map(entryKey),
      latest.map(entryKey),
      indexes.get(lifted) ?? -1,
      toIndex,
    );
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0) return;
    const entry = latest[fromIndex];
    setPending({ base: entries, list: moveItem(latest, fromIndex, toIndex) });
    if (viaKeyboard) setRefocus(entryKey(entry));
    void onMove(entry, toIndex).then((ok) => {
      if (!ok) setPending(null);
    });
  });
  const focused = useCallback(() => setRefocus(null), []);

  return (
    <View role="list">
      {shown.map((e, i) => (
        <QueueRow
          key={entryKey(e)}
          entry={e}
          index={i}
          count={shown.length}
          caption={entryCaption(e, progress, t)}
          connectionId={connectionId}
          drag={drag}
          focusGrip={refocus === entryKey(e)}
          onFocused={focused}
          onLift={lift}
          onRelease={release}
          onMove={move}
          onRemove={() => onRemove(e)}
          onPlay={() => onPlay(e)}
          onNavigate={onNavigate}
        />
      ))}
    </View>
  );
}

function QueueRow({
  entry,
  index,
  count,
  caption,
  connectionId,
  drag,
  focusGrip,
  onFocused,
  onLift,
  onRelease,
  onMove,
  onRemove,
  onPlay,
  onNavigate,
}: {
  entry: QueueEntry;
  index: number;
  count: number;
  caption: string;
  connectionId: string;
  drag: DragValues;
  focusGrip: boolean;
  onFocused: () => void;
  /** The row lifted: the list holds its order. */
  onLift: (key: string) => void;
  /** The row's gesture ended, dropped or not: the list lets go of the order it held. */
  onRelease: (key: string) => void;
  onMove: (key: string, to: number, viaKeyboard?: boolean) => void;
  onRemove: () => void;
  onPlay: () => void;
  onNavigate?: () => void;
}) {
  const { t } = useTranslation();
  const themed = useThemeColors();
  const reduced = useReducedMotion();
  const { openBook } = useOpen();
  const web = Platform.OS === 'web';
  // Under large text the title and caption wrap; where the web can hover, the actions float
  // over the row's end instead of holding their width (rem-sized, they grow with the text
  // and left the title a column too narrow for one word, fe#267). A touch browser has no
  // hover to show them, so there they keep their place.
  const large = useLargeText();
  const floatActions = web && large && canHover();
  const title = entryTitle(entry);
  const key = entryKey(entry);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  // Lifted off the list while dragged: an opaque card with the overlay shadow.
  const [dragging, setDragging] = useState(false);
  const height = useSharedValue(0);
  const grip = useRef<ViewInstance>(null);

  useEffect(() => {
    if (!focusGrip) return;
    (grip.current as unknown as { focus?: () => void } | null)?.focus?.();
    onFocused();
  }, [focusGrip, onFocused]);

  const panConfig = useMemo<PanGestureConfig>(
    () => ({
      testID: `upnext-reorder-${index}`,
      // Touch: a brief hold first, so scrolling the list over a grip still scrolls.
      activateAfterLongPress: web ? undefined : 180,
      onActivate: () => {
        'worklet';
        drag.step.set(height.get());
        runOnJS(setDragging)(true);
        drag.origin.set(index);
        drag.from.set(index);
        drag.dy.set(0);
        drag.key.set(key);
        runOnJS(onLift)(key);
      },
      onUpdate: (e) => {
        'worklet';
        if (drag.key.get() === key) drag.dy.set(e.translationY);
      },
      // Only a row that was lifted (active) drops or puts itself back: a touch on another
      // grip that never lifts must not reset the shared values of the row being dragged.
      onDeactivate: (e) => {
        'worklet';
        if (drag.key.get() !== key) return;
        // A drag the system or a scroll took over drops nothing: the row goes back. A drop
        // stays lifted until `onMove` shows the new order.
        if (e.canceled) {
          drag.key.set(null);
          return;
        }
        const to = dragTarget(drag.origin.get(), drag.dy.get(), drag.step.get(), count);
        runOnJS(onMove)(key, to);
      },
      onFinalize: () => {
        'worklet';
        runOnJS(setDragging)(false);
        runOnJS(onRelease)(key);
      },
    }),
    [count, drag, height, index, key, onLift, onMove, onRelease, web],
  );
  const pan = usePanGesture(panConfig);

  const style = useAnimatedStyle(() => {
    const lifted = drag.key.get();
    if (lifted === key) {
      const offset = (drag.origin.get() - index) * drag.step.get() + drag.dy.get();
      return { transform: [{ translateY: offset }], zIndex: 2 };
    }
    const from = lifted === null ? -1 : drag.from.get();
    // No drag (or one just dropped): rows sit where they are at once, since the new
    // order has already moved them; easing back from the shifted spot would jump.
    if (from < 0) return { transform: [{ translateY: 0 }], zIndex: 0 };
    const to = dragTarget(drag.origin.get(), drag.dy.get(), drag.step.get(), count);
    const offset = dragShift(index, from, to) * drag.step.get();
    return {
      transform: [{ translateY: reduced ? offset : withTiming(offset, { duration: SHIFT_MS }) }],
      zIndex: 0,
    };
  });

  const moves = [
    index > 0 ? { name: 'moveUp', label: t('upnext.moveUp') } : null,
    index < count - 1 ? { name: 'moveDown', label: t('upnext.moveDown') } : null,
  ].filter((a): a is { name: string; label: string } => a !== null);
  const onAction = (e: AccessibilityActionEvent) => {
    if (e.nativeEvent.actionName === 'moveUp') onMove(key, index - 1, true);
    if (e.nativeEvent.actionName === 'moveDown') onMove(key, index + 1, true);
  };
  const keyHandler = (onGrip: boolean) =>
    web
      ? {
          onKeyDown: webKeyDown((e) => {
            const to = keyMove(e, onGrip, index, count);
            if (to === null) return;
            e.preventDefault();
            e.stopPropagation();
            onMove(key, to, true);
          }),
        }
      : {};

  // Hover or focus shows the row's actions on the web; touch has no hover, so they stay.
  const showActions = !web || hovered || focused;

  return (
    <Animated.View
      style={style}
      onLayout={(e) => height.set(e.nativeEvent.layout.height)}
      role="listitem"
    >
      <Pressable
        accessible={false}
        focusable={false}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        // Focus bubbles from the row's buttons on the web (focusin).
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        {...keyHandler(false)}
        className={cn(
          'mb-[2px] flex-row items-center gap-2.5 rounded-xl py-2 pl-1 pr-1.5',
          dragging ? 'bg-popover shadow-overlay' : Platform.select({ web: 'hover:bg-muted' }),
        )}
      >
        <GestureDetector gesture={pan}>
          <Pressable
            ref={grip}
            testID={`upnext-grip-${index}`}
            accessibilityRole="button"
            accessibilityLabel={t('upnext.reorder', { title })}
            accessibilityHint={web ? t('upnext.reorderHint') : undefined}
            accessibilityActions={moves}
            onAccessibilityAction={onAction}
            {...keyHandler(true)}
            className={cn(
              'h-11 w-6 items-center justify-center rounded-md',
              Platform.select({
                web: `cursor-grab touch-none hover:bg-accent ${FOCUS_RING_CLASS}`,
              }),
            )}
          >
            <Icon name="grip" size={16} color={themed.subtleForeground} />
          </Pressable>
        </GestureDetector>
        <AnimatedPressable
          onPress={() => {
            onNavigate?.();
            openBook(connectionId, entry.library_id, entry.path);
          }}
          accessibilityRole="button"
          accessibilityLabel={`${title}, ${caption}`}
          className={cn(
            'flex-1 flex-row items-center gap-2.5 rounded-lg',
            Platform.select({
              web: FOCUS_RING_CLASS,
            }),
          )}
        >
          <BookCover
            connectionId={connectionId}
            libraryId={entry.library_id}
            path={entry.path}
            coverVersion={entry.book?.cover_version}
            width={44}
            title={title}
            author={entry.book?.author}
          />
          <View className="flex-1 gap-0.5">
            <Text
              variant="label"
              className="text-[13px] web:text-[0.8125rem] leading-[17px] web:leading-[1.0625rem]"
              numberOfLines={linesFor(2, large)}
            >
              {title}
            </Text>
            <Text variant="caption" numberOfLines={linesFor(1, large)}>
              {caption}
            </Text>
          </View>
        </AnimatedPressable>
        <View
          testID={`upnext-actions-${index}`}
          className={cn(
            'flex-row',
            floatActions && 'absolute bottom-0 right-1.5 top-0 items-center rounded-xl bg-muted',
            !showActions && 'opacity-0',
            // Hidden over the title, they must not take its clicks.
            floatActions && !showActions && 'pointer-events-none',
          )}
        >
          <RowButton
            icon="play"
            label={t('upnext.playNow', { title })}
            onPress={onPlay}
            size={14}
          />
          <RowButton
            icon="close"
            label={t('upnext.remove', { title })}
            onPress={onRemove}
            size={15}
          />
        </View>
      </Pressable>
    </Animated.View>
  );
}

/** Each entry's index in `list`, by `entryKey`. */
function indexByKey(list: readonly QueueEntry[]): Map<string, number> {
  return new Map(list.map((e, i) => [entryKey(e), i]));
}

/** Whether the pointer can hover (a mouse or trackpad), so hover-shown actions can show. */
function canHover(): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia?.('(hover: hover)').matches;
}

/** A row button is `h-9 w-9`: 36 px on the web, 31.5 pt on native, where this makes 44 pt. */
const ROW_BUTTON_SLOP = slopTo44(2.25);

function RowButton({
  icon,
  label,
  onPress,
  size,
}: {
  icon: 'play' | 'close';
  label: string;
  onPress: () => void;
  size: number;
}) {
  const themed = useThemeColors();
  return (
    <AnimatedPressable
      onPress={onPress}
      hitSlop={ROW_BUTTON_SLOP}
      accessibilityRole="button"
      accessibilityLabel={label}
      className={cn(
        'h-9 w-9 items-center justify-center rounded-lg active:bg-accent',
        Platform.select({
          web: `hover:bg-accent ${FOCUS_RING_CLASS}`,
        }),
      )}
    >
      <Icon name={icon} size={size} color={themed.foreground} />
    </AnimatedPressable>
  );
}

/** Cover-shaped placeholder rows while the queue loads. */
export function QueueSkeleton() {
  return (
    <View testID="upnext-skeleton">
      {Array.from({ length: 3 }, (_, i) => (
        <View key={i} className="flex-row items-center gap-2.5 py-2 pl-1">
          <View className="w-6" />
          <Skeleton className="h-[44px] w-[44px] rounded-cover" />
          <View className="flex-1 gap-1.5">
            <Skeleton className="h-3.5 w-3/4 rounded" />
            <Skeleton className="h-3 w-1/2 rounded" />
          </View>
        </View>
      ))}
    </View>
  );
}
