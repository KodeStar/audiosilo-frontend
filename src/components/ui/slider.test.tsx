import { fireEvent, render, screen } from '@testing-library/react-native';
import { Platform } from 'react-native';
import {
  createGestureController,
  fireGestureHandler,
  getByGestureTestId,
} from 'react-native-gesture-handler/jest-utils';

import { builtByCompiler } from '@/testing/react-compiler';

const mockTouchActions: unknown[] = [];
jest.mock('react-native-gesture-handler', () => ({
  ...jest.requireActual('react-native-gesture-handler'),
  GestureDetector: ({
    children,
    touchAction,
  }: {
    children: React.ReactNode;
    touchAction?: string;
  }) => {
    mockTouchActions.push(touchAction);
    return children;
  },
}));

/* eslint-disable import/first */
import { Slider } from './slider';
import { useSliderControl } from './use-slider-control';
/* eslint-enable import/first */

function props(over: Partial<React.ComponentProps<typeof Slider>> = {}) {
  return {
    value: 60,
    max: 300,
    step: 15,
    accessibilityLabel: 'Playback position',
    valueText: (v: number) => `${v} of 300`,
    ...over,
    onValueCommit: jest.fn(),
  };
}

describe('Slider', () => {
  const prevOS = Platform.OS;
  afterEach(() => {
    Platform.OS = prevOS;
  });

  // fe#724: a `none` thumb under the finger kept TalkBack from focusing the slider.
  it('leaves its thumb open to TalkBack on Android', async () => {
    const was = Platform.OS;
    Platform.OS = 'android';
    try {
      await render(
        <Slider value={5} max={10} step={1} onValueCommit={jest.fn()} accessibilityLabel="Speed" />,
      );
      expect(JSON.stringify(screen.toJSON())).not.toContain('"pointerEvents":"none"');
    } finally {
      Platform.OS = was;
    }
  });

  it('is an adjustable control with its range and a spoken value', async () => {
    await render(<Slider {...props()} />);
    const slider = screen.getByRole('adjustable', { name: 'Playback position' });
    expect(slider).toHaveAccessibilityValue({ min: 0, max: 300, now: 60, text: '60 of 300' });
  });

  it('steps with the screen-reader actions, clamped to the range', async () => {
    const p = props({ value: 290 });
    await render(<Slider {...p} />);
    const slider = screen.getByRole('adjustable');

    await fireEvent(slider, 'accessibilityAction', { nativeEvent: { actionName: 'increment' } });
    expect(p.onValueCommit).toHaveBeenLastCalledWith(300);
    await fireEvent(slider, 'accessibilityAction', { nativeEvent: { actionName: 'decrement' } });
    expect(p.onValueCommit).toHaveBeenLastCalledWith(275);
  });

  it('moves with the arrow, page and Home/End keys on web', async () => {
    Platform.OS = 'web';
    const p = props();
    await render(<Slider {...p} />);
    const slider = screen.getByRole('adjustable');
    const key = (k: string) => fireEvent(slider, 'keyDown', { key: k, preventDefault: jest.fn() });

    await key('ArrowRight');
    expect(p.onValueCommit).toHaveBeenLastCalledWith(75);
    await key('ArrowLeft');
    expect(p.onValueCommit).toHaveBeenLastCalledWith(45);
    await key('PageUp');
    expect(p.onValueCommit).toHaveBeenLastCalledWith(210);
    await key('Home');
    expect(p.onValueCommit).toHaveBeenLastCalledWith(0);
    await key('End');
    expect(p.onValueCommit).toHaveBeenLastCalledWith(300);

    p.onValueCommit.mockClear();
    await key('a');
    expect(p.onValueCommit).not.toHaveBeenCalled();
  });

  it('leaves the keys to the page while locked, announced as disabled', async () => {
    Platform.OS = 'web';
    const p = props({ onBlocked: jest.fn() });
    await render(<Slider {...p} />);
    const slider = screen.getByRole('adjustable');
    expect(slider).toBeDisabled();
    expect(slider).toHaveProp('aria-disabled', true);
    expect(slider).toHaveProp('focusable', false);
    const preventDefault = jest.fn();
    for (const key of ['ArrowRight', 'PageUp', 'End']) {
      await fireEvent(slider, 'keyDown', { key, preventDefault });
    }
    expect(preventDefault).not.toHaveBeenCalled();
    expect(p.onValueCommit).not.toHaveBeenCalled();
    expect(p.onBlocked).not.toHaveBeenCalled();
  });

  // Android's accessibility node keeps the last state it was sent when one goes away.
  it('says it is enabled again once unlocked', async () => {
    const p = props();
    await render(<Slider {...p} onBlocked={jest.fn()} />);
    expect(screen.getByRole('adjustable')).toHaveProp('aria-disabled', true);
    await screen.rerender(<Slider {...p} />);
    expect(screen.getByRole('adjustable')).toHaveProp('aria-disabled', false);
  });

  it.each([
    ['comes off', true],
    ['goes on', false],
  ])('moves nothing when the lock %s under a drag', async (_, lockedAtFirst) => {
    const p = props();
    const onPreview = jest.fn();
    const ui = (locked: boolean) => (
      <Slider {...p} onPreview={onPreview} onBlocked={locked ? jest.fn() : undefined} />
    );
    await render(ui(lockedAtFirst));
    await fireEvent(screen.getByRole('adjustable'), 'layout', {
      nativeEvent: { layout: { width: 200, height: 44 } },
    });
    const drag = createGestureController('Playback position-pan');
    drag.begin({ x: 20 });
    drag.activate({ x: 40 });
    await screen.rerender(ui(!lockedAtFirst));
    onPreview.mockClear();
    drag.update({ x: 100 });
    drag.end({ x: 100 });
    expect(p.onValueCommit).not.toHaveBeenCalled();
    // Only the end of the drag: nothing under the finger.
    expect(onPreview.mock.calls).toEqual([[null]]);
  });

  it('hands the arrows and the screen-reader steps to onStep, keeping Page Up by value', async () => {
    Platform.OS = 'web';
    const onStep = jest.fn();
    const p = props({ onStep });
    await render(<Slider {...p} />);
    const slider = screen.getByRole('adjustable');
    const key = (k: string) => fireEvent(slider, 'keyDown', { key: k, preventDefault: jest.fn() });
    await key('ArrowRight');
    await key('ArrowLeft');
    await fireEvent(slider, 'accessibilityAction', { nativeEvent: { actionName: 'increment' } });
    expect(onStep.mock.calls).toEqual([[1], [-1], [1]]);
    expect(p.onValueCommit).not.toHaveBeenCalled();
    await key('PageUp');
    expect(p.onValueCommit).toHaveBeenLastCalledWith(210);
  });

  it('leaves a vertical touch to the page on the web (touch-action pan-y)', async () => {
    // Gesture-handler's default is `none`: a swipe that starts on it could never scroll.
    mockTouchActions.length = 0;
    await render(<Slider {...props()} />);
    expect(mockTouchActions.at(-1)).toBe('pan-y');
  });

  it('ignores input while disabled', async () => {
    const p = props({ disabled: true });
    await render(<Slider {...p} />);
    await fireEvent(screen.getByRole('adjustable'), 'accessibilityAction', {
      nativeEvent: { actionName: 'increment' },
    });
    for (const kind of ['pan', 'tap']) {
      fireGestureHandler(getByGestureTestId(`Playback position-${kind}`), [{ x: 50 }]);
    }
    expect(p.onValueCommit).not.toHaveBeenCalled();
  });

  it('keeps its gestures through a playback tick mid-drag, and calls the latest callbacks', async () => {
    // The React Compiler memoises the gesture configs; skipped, every tick would send the
    // native handlers a new config and rebuild their UI-thread callbacks.
    expect(builtByCompiler(useSliderControl)).toBe(true);
    const first = jest.fn();
    const latest = jest.fn();
    const onPreview = jest.fn();
    const base = { value: 60, max: 300, step: 15, accessibilityLabel: 'Playback position' };
    await render(<Slider {...base} onValueCommit={first} />);
    const slider = screen.getByRole('adjustable');
    await fireEvent(slider, 'layout', { nativeEvent: { layout: { width: 200, height: 44 } } });
    const panId = 'Playback position-pan';
    const tapId = 'Playback position-tap';
    const pan = getByGestureTestId(panId);
    const tap = getByGestureTestId(tapId);
    const drag = createGestureController(panId);
    drag.begin({ x: 20 });
    drag.activate({ x: 30 });
    await screen.rerender(
      <Slider {...base} value={61} onValueCommit={latest} onPreview={onPreview} />,
    );
    expect(getByGestureTestId(panId)).toBe(pan);
    expect(getByGestureTestId(tapId)).toBe(tap);

    drag.update({ x: 40 });
    expect(onPreview).toHaveBeenCalledWith(60);
    drag.end({ x: 50 });
    expect(latest).toHaveBeenLastCalledWith(75);
    fireGestureHandler(getByGestureTestId(tapId), [{ x: 100 }]);
    expect(latest).toHaveBeenLastCalledWith(150);
    expect(first).not.toHaveBeenCalled();
    // A new range (the seek bar's next chapter) maps on the JS side: same gestures.
    await screen.rerender(
      <Slider {...base} max={600} value={61} onValueCommit={latest} onPreview={onPreview} />,
    );
    expect(getByGestureTestId(panId)).toBe(pan);
    fireGestureHandler(getByGestureTestId(panId), [{ x: 20 }, { x: 60 }]);
    expect(onPreview.mock.calls.slice(-3)).toEqual([[60], [180], [null]]);
    expect(latest).toHaveBeenLastCalledWith(180);
  });
});
