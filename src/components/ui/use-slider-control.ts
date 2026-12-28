import { useEffect, useMemo } from 'react';
import { type LayoutChangeEvent, Platform } from 'react-native';
import {
  PointerType,
  useCompetingGestures,
  usePanGesture,
  useTapGesture,
} from 'react-native-gesture-handler';
import { runOnJS, useSharedValue } from 'react-native-reanimated';

import { webKeyDown } from '@/lib/keyboard';
import { useLatest } from '@/lib/use-latest';

/** The pointer gesture-handler makes up on the web when Space or Enter is pressed on a
 * focused detector: a press at the view's centre. The slider's own `onKeyDown` handles
 * its keys, and Space is play/pause there, so the gestures ignore it (else Space on the
 * focused timeline jumps to the middle of the book). A plain number at module scope, so
 * the worklets capture a value. */
const KEY_POINTER = PointerType.KEY;

/** How far (points) a drag must move sideways before it scrubs, and how far up or down
 * fails it first: a vertical swipe that starts on a scrubber belongs to the scroll view
 * around it (the full player's column), not to a seek. */
const DRAG_SLOP = 10;

/**
 * `pointerEvents` for what is drawn inside a slider (its bars, thumb, playhead, pins): nothing
 * there takes a touch of its own. Not `none` on Android (fe#724): exploring by touch, TalkBack
 * focuses what reports the hover, and a `none` view under the finger reports nothing while the
 * slider around it leaves the report to its child, so touching the drawing focused nothing. The
 * slider's gestures get the touch either way.
 */
export function drawingPointerEvents(): 'none' | 'auto' {
  return Platform.OS === 'android' ? 'auto' : 'none';
}

function clampFrac(v: number): number {
  'worklet';
  return Math.max(0, Math.min(1, v));
}

export type SliderControlOptions = {
  value: number;
  min?: number;
  max: number;
  /** Keyboard (web) and screen-reader increment/decrement step, in value units. */
  step: number;
  /** Replaces the one-`step` move of the arrow keys and the screen-reader actions (the
   * seek bar skips by the listener's skip lengths, which differ back and forward). Page
   * Up/Down and Home/End still move by value. */
  onStep?: (direction: 1 | -1) => void;
  /** Commits a value: a tap, the end of a drag, a key, a screen-reader swipe. */
  onValueCommit: (value: number) => void;
  /** The value under the finger while dragging, then `null` when the drag ends. */
  onPreview?: (value: number | null) => void;
  /** Moves a TAP's value before it commits (the timeline's pins: a tap on one lands on
   * it exactly). Drags and keys commit as they are. */
  snapTap?: (value: number) => number;
  /** The accessible name. */
  accessibilityLabel: string;
  /** What a screen reader reads for the value (`aria-valuetext`). */
  valueText?: (value: number) => string;
  disabled?: boolean;
  /** Locked by the listener (the player's seek lock): given, the slider is announced as
   * disabled and moves nothing, and a tap, a drag or a screen-reader swipe calls this
   * instead (a scroll that starts on it does not). Its keys go to the page's shortcuts. */
  onBlocked?: () => void;
};

/**
 * The behaviour of a horizontal slider, shared by the `Slider` primitive, the seek bar
 * and the whole-book timeline, so the fixes live once:
 *
 * - Gesture-handler + reanimated: a tap jumps, a sideways drag scrubs (previewed through
 *   `onPreview` on the JS thread) and commits on release; a vertical swipe, or a drag
 *   something else took over, seeks nothing. The worklets call the callbacks through
 *   stable `useLatest` stand-ins, so an event that lands mid-drag uses the newest props.
 * - The live value reaches the UI thread in an EFFECT (`posFrac`), never during render
 *   (Reanimated warns about a shared-value write while rendering).
 * - One accessibility element: `adjustable` with min/max/now/value text through the
 *   `aria-value*` props (react-native-web reads only those) and increment/decrement
 *   actions; on web it is focusable and takes the arrow keys, Page Up/Down (ten steps)
 *   and Home/End.
 *
 * The caller draws: `posFrac` is where the value is (0..1), `dragFrac` where the finger
 * is while `dragging` is 1, `width` the measured track width (set by `onLayout`); `track`
 * is the four together, one stable object for a worklet to read (the player's
 * `Playhead`). Spread `controlProps` on the View that
 * `<GestureDetector gesture={gesture} touchAction="pan-y">` wraps: on the web the
 * detector otherwise sets `touch-action: none`, and a touch that starts on the slider
 * could never scroll the page.
 */
export function useSliderControl({
  value,
  min = 0,
  max,
  step,
  onStep,
  onValueCommit,
  onPreview,
  snapTap,
  accessibilityLabel,
  valueText,
  disabled = false,
  onBlocked,
}: SliderControlOptions) {
  const blocked = !!onBlocked;
  const inert = disabled || blocked;
  const span = max - min;
  const frac = span > 0 ? clampFrac((value - min) / span) : 0;
  const width = useSharedValue(0);
  const dragging = useSharedValue(0);
  const dragFrac = useSharedValue(0);
  const posFrac = useSharedValue(frac);

  // `set()` rather than `.value =`: the React Compiler-safe form.
  useEffect(() => {
    posFrac.set(frac);
  }, [frac, posFrac]);

  const valueAt = (f: number) => min + f * (span > 0 ? span : 0);
  const commit = useLatest((f: number) => onValueCommit(valueAt(f)));
  const commitTap = useLatest((f: number) => {
    const v = valueAt(f);
    onValueCommit(snapTap ? snapTap(v) : v);
  });
  // The value under the finger (none on an empty range), then null when the drag is over.
  const preview = useLatest((f: number | null) => {
    if (f === null) onPreview?.(null);
    else if (span > 0) onPreview?.(valueAt(f));
  });
  const refuse = useLatest(() => onBlocked?.());
  const fracAt = (x: number) => {
    'worklet';
    const w = width.get();
    return clampFrac(w > 0 ? x / w : 0);
  };

  const pan = usePanGesture({
    testID: `${accessibilityLabel}-pan`,
    enabled: !disabled,
    activeOffsetX: [-DRAG_SLOP, DRAG_SLOP],
    failOffsetY: [-DRAG_SLOP, DRAG_SLOP],
    onBegin: (e) => {
      if (blocked || e.pointerType === KEY_POINTER) return;
      dragging.set(1);
      dragFrac.set(fracAt(e.x));
      runOnJS(preview)(dragFrac.get());
    },
    onActivate: () => {
      if (blocked) runOnJS(refuse)();
    },
    // Only a drag that began live moves anything: one that began locked stays refused when
    // the lock comes off under it (a second finger on the padlock).
    onUpdate: (e) => {
      if (blocked || !dragging.get() || e.pointerType === KEY_POINTER) return;
      dragFrac.set(fracAt(e.x));
      runOnJS(preview)(dragFrac.get());
    },
    onDeactivate: (e) => {
      // The scroll view or system may take over the drag. Finalize still clears the preview.
      if (blocked || !dragging.get() || e.canceled || e.pointerType === KEY_POINTER) return;
      const f = fracAt(e.x);
      posFrac.set(f); // hold at release, no snap-back before the prop catches up
      runOnJS(commit)(f);
    },
    onFinalize: () => {
      dragging.set(0);
      runOnJS(preview)(null);
    },
  });
  // Keep the default tap window so a deliberate, slow press-and-release still jumps.
  const tap = useTapGesture({
    testID: `${accessibilityLabel}-tap`,
    enabled: !disabled,
    onDeactivate: (e) => {
      if (e.canceled || e.pointerType === KEY_POINTER) return;
      if (blocked) {
        runOnJS(refuse)();
        return;
      }
      const f = fracAt(e.x);
      posFrac.set(f);
      runOnJS(commitTap)(f);
    },
  });
  const gesture = useCompetingGestures(pan, tap);

  const onLayout = (e: LayoutChangeEvent) => {
    width.set(e.nativeEvent.layout.width);
  };

  const moveBy = (delta: number) => {
    if (disabled || span <= 0) return;
    onValueCommit(Math.max(min, Math.min(max, value + delta)));
  };
  const stepOnce = (direction: 1 | -1) => {
    if (disabled || span <= 0) return;
    if (onStep) onStep(direction);
    else moveBy(direction * step);
  };

  // Web keyboard: react-native-web forwards onKeyDown to the DOM node.
  const keyboard =
    Platform.OS === 'web'
      ? {
          focusable: !inert,
          onKeyDown: webKeyDown((e) => {
            // Left to the page: a locked slider's arrows are the player's shortcuts
            // (`ownsArrows`), which the seek lock leaves live.
            if (blocked) return;
            const steps: Record<string, 1 | -1> = {
              ArrowRight: 1,
              ArrowUp: 1,
              ArrowLeft: -1,
              ArrowDown: -1,
            };
            const moves: Record<string, number> = {
              PageUp: step * 10,
              PageDown: -step * 10,
              Home: min - value,
              End: max - value,
            };
            if (steps[e.key] !== undefined) {
              e.preventDefault();
              stepOnce(steps[e.key]);
            } else if (moves[e.key] !== undefined) {
              e.preventDefault();
              moveBy(moves[e.key]);
            }
          }),
        }
      : {};

  const controlProps = {
    onLayout,
    // One accessibility element (a View isn't one by default): VoiceOver/TalkBack focus
    // it and swipe up/down to adjust.
    accessible: true,
    accessibilityRole: 'adjustable' as const,
    accessibilityLabel,
    // The aria-* props, not `accessibilityState` and `accessibilityValue`: react-native maps
    // both on native, but react-native-web reads only these. Always a boolean: with the state
    // gone Android's accessibility node keeps the last one, and TalkBack would go on calling an
    // unlocked slider disabled.
    'aria-disabled': inert,
    'aria-valuemin': Math.round(min),
    'aria-valuemax': Math.max(Math.round(min), Math.round(max)),
    'aria-valuenow': Math.round(Math.max(min, Math.min(max, value))),
    'aria-valuetext': valueText?.(value),
    accessibilityActions: [{ name: 'increment' }, { name: 'decrement' }],
    onAccessibilityAction: (e: { nativeEvent: { actionName: string } }) => {
      if (blocked) return refuse();
      if (e.nativeEvent.actionName === 'increment') stepOnce(1);
      else if (e.nativeEvent.actionName === 'decrement') stepOnce(-1);
    },
    ...keyboard,
  };

  const track = useMemo(
    () => ({ width, dragging, dragFrac, posFrac }),
    [width, dragging, dragFrac, posFrac],
  );

  return { gesture, width, dragging, dragFrac, posFrac, track, controlProps };
}
