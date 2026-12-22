import { fireEvent, render, screen } from '@testing-library/react-native';
import { Platform } from 'react-native';

import { setFontScale } from '@/testing/font-scale';
import { expectNativeTarget } from '@/testing/touch-target';
import { colors } from '@/theme/tokens';

import { Stepper } from './stepper';

/** A `#rrggbb` token as react-native-svg's processed opaque ARGB number. */
const argb = (hex: string) => 0xff000000 + parseInt(hex.slice(1), 16);

/** The fills of every drawn glyph path in a rendered tree. */
function glyphFills(node: unknown): number[] {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flatMap(glyphFills);
  const n = node as { type?: string; props?: { fill?: { payload?: number } }; children?: unknown };
  const own = n.type === 'RNSVGPath' && n.props?.fill?.payload ? [n.props.fill.payload] : [];
  return [...own, ...glyphFills(n.children)];
}

const props = {
  value: 15,
  step: 5,
  min: 5,
  max: 120,
  format: (v: number) => `${v}s`,
  label: 'Skip back',
};

describe('Stepper', () => {
  it('names its buttons after the setting and clamps at its bounds', async () => {
    const onChange = jest.fn();
    await render(<Stepper {...props} onChange={onChange} />);
    await fireEvent.press(screen.getByLabelText('Skip back, more'));
    expect(onChange).toHaveBeenCalledWith(20);
    await fireEvent.press(screen.getByLabelText('Skip back, less'));
    expect(onChange).toHaveBeenCalledWith(10);

    await render(<Stepper {...props} value={5} onChange={onChange} />);
    expect(screen.getByLabelText('Skip back, less')).toBeDisabled();
  });

  // fe#267: a fixed w-16 wrapped "15s" to "15 / s" at iOS's AX5.
  it('keeps its value on one line in a box that grows with it', async () => {
    await render(<Stepper {...props} onChange={jest.fn()} />);
    const value = screen.getByTestId('stepper-value');
    expect(value.props.numberOfLines).toBe(1);
    expect(String(value.props.className)).toContain('min-w-16');
    expect(String(value.props.className)).not.toMatch(/(^|\s)w-16/);
  });

  it('gives each button a 44 pt frame on native and a slop on the web', async () => {
    const prev = Platform.OS;
    try {
      Platform.OS = 'ios';
      await render(<Stepper {...props} onChange={jest.fn()} />);
      expectNativeTarget(screen.getByLabelText('Skip back, more'));
      Platform.OS = 'web';
      await render(<Stepper {...props} onChange={jest.fn()} />);
      expect(screen.getByLabelText('Skip back, more').props.hitSlop).toEqual({
        top: 4,
        bottom: 4,
        left: 4,
        right: 4,
      });
    } finally {
      Platform.OS = prev;
    }
  });

  it('draws its glyphs in ink, never pink (one pink thing per view)', async () => {
    // The device pass: a Settings pane has a stepper on every row, each pair pink.
    await render(<Stepper {...props} onChange={jest.fn()} />);
    const fills = glyphFills(screen.toJSON());
    expect(fills.length).toBeGreaterThan(0);
    expect(new Set(fills)).toEqual(new Set([argb(colors.light.foreground)]));
  });

  /** Lays the stepper out in `room`, its row ending at `rowEnd` (the + button's far edge). */
  async function layOut(room: number, rowEnd: number) {
    await fireEvent(screen.getByTestId('stepper-plus'), 'layout', {
      nativeEvent: { layout: { x: rowEnd - 72, y: 0, width: 72, height: 72 } },
    });
    await fireEvent(screen.getByTestId('stepper-room'), 'layout', {
      nativeEvent: { layout: { x: 0, y: 0, width: room, height: 72 } },
    });
  }

  // The verify pass: a 32 px font at 320 put "Skip back, more" at x 313-385 in a card ending
  // at 288.
  it('puts the value above its buttons under large text where the row does not fit', async () => {
    await setFontScale(2);
    try {
      await render(<Stepper {...props} onChange={jest.fn()} />);
      const more = screen.getByLabelText('Skip back, more');
      await layOut(190, 320);
      // Stacked: the value, then the two buttons on their own row.
      expect(screen.getByTestId('stepper-stacked')).toBeTruthy();
      expect(screen.getByTestId('stepper-value')).toBeTruthy();
      expect(screen.getByLabelText('Skip back, less')).toBeTruthy();
      // The same + button, not a new one: a press that stacks the row keeps its focus.
      expect(screen.getByLabelText('Skip back, more')).toBe(more);
      // The stacked row's narrower + edge is not taken for the row's width.
      await layOut(190, 160);
      expect(screen.getByTestId('stepper-stacked')).toBeTruthy();
      // A wider room (the window grew): the row again.
      await layOut(400, 320);
      expect(screen.queryByTestId('stepper-stacked')).toBeNull();
    } finally {
      await setFontScale(1);
    }
  });

  it('keeps its row under large text where it fits, and always at the normal size', async () => {
    await setFontScale(2);
    try {
      await render(<Stepper {...props} onChange={jest.fn()} />);
      await layOut(330, 320);
      expect(screen.queryByTestId('stepper-stacked')).toBeNull();
    } finally {
      await setFontScale(1);
    }
    await render(<Stepper {...props} onChange={jest.fn()} />);
    await layOut(150, 200);
    expect(screen.queryByTestId('stepper-stacked')).toBeNull();
  });
});
