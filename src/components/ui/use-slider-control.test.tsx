import { fireEvent, render, screen } from '@testing-library/react-native';
import { useEffect } from 'react';
import { View } from 'react-native';
import {
  GestureDetector,
  GestureHandlerRootView,
  type ComposedGesture,
  type PanGesture,
  type TapGesture,
  PointerType,
  State,
} from 'react-native-gesture-handler';
import {
  createGestureController,
  fireGestureHandler,
} from 'react-native-gesture-handler/jest-utils';

import { useSliderControl } from './use-slider-control';

/** 0..100 on a 200-point track: a value is half the x it lands on. */
const WIDTH = 200;

function Harness({
  onGesture,
  ...callbacks
}: {
  onGesture: (gesture: ComposedGesture) => void;
  onValueCommit: (v: number) => void;
  onPreview: (v: number | null) => void;
}) {
  const control = useSliderControl({
    value: 40,
    max: 100,
    step: 1,
    accessibilityLabel: 'Position',
    ...callbacks,
  });
  useEffect(() => onGesture(control.gesture), [control.gesture, onGesture]);
  // gesture-handler 3's detector refuses to mount outside the root view.
  return (
    <GestureHandlerRootView>
      <GestureDetector gesture={control.gesture}>
        <View {...control.controlProps} />
      </GestureDetector>
    </GestureHandlerRootView>
  );
}

async function mount() {
  const onGesture = jest.fn<void, [ComposedGesture]>();
  const onValueCommit = jest.fn();
  const onPreview = jest.fn();
  await render(
    <Harness onGesture={onGesture} onValueCommit={onValueCommit} onPreview={onPreview} />,
  );
  await fireEvent(screen.getByRole('adjustable'), 'layout', {
    nativeEvent: { layout: { width: WIDTH, height: 44 } },
  });
  const gesture = onGesture.mock.lastCall![0];
  expect(gesture.type).toBe('RaceGesture');
  const [pan, tap] = gesture.gestures as [PanGesture, TapGesture];
  return { pan, tap, onValueCommit, onPreview };
}

describe('useSliderControl gestures', () => {
  it('commits a tap where it lands', async () => {
    const { tap, onValueCommit } = await mount();
    fireGestureHandler(tap, [{ x: 50, pointerType: PointerType.TOUCH }]);
    expect(onValueCommit).toHaveBeenCalledWith(25);
  });

  it('jumps nowhere on a tap something else cancelled', async () => {
    const { tap, onValueCommit } = await mount();
    const press = createGestureController(tap);
    press.begin({ x: 50 });
    press.activate({ x: 50 });
    press.cancel({ x: 50 });
    expect(onValueCommit).not.toHaveBeenCalled();
  });

  it('ignores the press Space or Enter makes at the centre of the focused slider (web)', async () => {
    // Gesture-handler's web keyboard manager turns either key into a KEY pointer at the
    // view's centre. Space there is play/pause; the slider's own onKeyDown has the keys.
    const { pan, tap, onValueCommit, onPreview } = await mount();
    const key = { x: WIDTH / 2, pointerType: PointerType.KEY };
    fireGestureHandler(tap, [key]);
    fireGestureHandler(pan, [key, key, key]);
    expect(onValueCommit).not.toHaveBeenCalled();
    // No scrub preview either: only the finalize's "drag over".
    expect(onPreview.mock.calls).toEqual([[null]]);
  });

  it('scrubs sideways and commits on release', async () => {
    const { pan, onValueCommit, onPreview } = await mount();
    fireGestureHandler(pan, [
      { state: State.BEGAN, x: 20 },
      { state: State.ACTIVE, x: 40 },
      { state: State.ACTIVE, x: 150 },
      { state: State.END, x: 150 },
    ]);
    expect(onPreview.mock.calls).toEqual([[10], [75], [null]]);
    expect(onValueCommit).toHaveBeenCalledWith(75);
  });

  it.each([
    ['cancelled', State.CANCELLED],
    ['failed', State.FAILED],
  ])('seeks nothing when the drag is %s (the scroll view took the swipe)', async (_, end) => {
    const { pan, onValueCommit, onPreview } = await mount();
    fireGestureHandler(pan, [
      { state: State.BEGAN, x: 20 },
      { state: State.ACTIVE, x: 40 },
      { state: State.ACTIVE, x: 150 },
      { state: end, x: 150 },
    ]);
    expect(onValueCommit).not.toHaveBeenCalled();
    // The preview still ends.
    expect(onPreview).toHaveBeenLastCalledWith(null);
  });

  it('maps a release against the track as it is then, once (a relayout mid-drag, fe#244)', async () => {
    const { pan, onValueCommit } = await mount();
    const drag = createGestureController(pan);
    const at = (x: number) => ({ x, pointerType: PointerType.MOUSE });
    drag.begin(at(20));
    drag.activate(at(40));
    // The track shrinks while the button is down.
    await fireEvent(screen.getByRole('adjustable'), 'layout', {
      nativeEvent: { layout: { width: 100, height: 44 } },
    });
    drag.end(at(50));
    // Releasing at the new midpoint seeks once.
    expect(onValueCommit.mock.calls).toEqual([[50]]);
  });

  it('seeks nothing without a gesture: a relayout or a new value alone commits nothing', async () => {
    const { onValueCommit, onPreview } = await mount();
    for (const width of [120, 300, WIDTH]) {
      await fireEvent(screen.getByRole('adjustable'), 'layout', {
        nativeEvent: { layout: { width, height: 44 } },
      });
    }
    expect(onValueCommit).not.toHaveBeenCalled();
    expect(onPreview).not.toHaveBeenCalled();
  });

  it('activates only on a sideways move: a vertical one fails the pan first', async () => {
    // The movement thresholds are gesture-handler's (native, and the web's pointer
    // tracking), so the config is what a test can hold: past 10 points sideways the drag
    // scrubs; past 10 up or down, before that, the scroll view keeps the swipe.
    const { pan } = await mount();
    expect(pan.config).toMatchObject({
      activeOffsetXStart: -10,
      activeOffsetXEnd: 10,
      failOffsetYStart: -10,
      failOffsetYEnd: 10,
    });
  });
});
