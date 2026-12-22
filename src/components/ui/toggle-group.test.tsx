import { fireEvent, render, screen } from '@testing-library/react-native';
import { Platform, ScrollView, StyleSheet } from 'react-native';

import { setFontScale } from '@/testing/font-scale';

import { SegmentedControl, shareSegments } from './toggle-group';

function mount(ui: React.ReactElement) {
  return render(ui);
}

const options = [
  { value: 'all', label: 'All' },
  { value: 'books', label: 'Books' },
] as const;

describe('SegmentedControl', () => {
  const prevOS = Platform.OS;
  afterEach(() => {
    Platform.OS = prevOS;
  });

  it('is a labelled radio group with exactly the chosen segment checked', async () => {
    await mount(
      <SegmentedControl
        options={[...options]}
        value="books"
        onChange={jest.fn()}
        accessibilityLabel="Kind"
      />,
    );
    expect(screen.getAllByRole('radio')).toHaveLength(2);
    expect(screen.getByRole('radio', { name: 'Books', checked: true })).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'All', checked: false })).toBeTruthy();
    expect(screen.getByLabelText('Kind')).toBeTruthy();
  });

  it('reports the pressed option, and keeps the chosen one on a second press', async () => {
    const onChange = jest.fn();
    await mount(<SegmentedControl options={[...options]} value="all" onChange={onChange} />);

    await fireEvent.press(screen.getByRole('radio', { name: 'Books' }));
    expect(onChange).toHaveBeenCalledWith('books');

    onChange.mockClear();
    await fireEvent.press(screen.getByRole('radio', { name: 'All' }));
    expect(onChange).not.toHaveBeenCalled();
  });

  it('shows an optional count after the label, inside its accessible name', async () => {
    await mount(
      <SegmentedControl
        options={[
          { value: 'all', label: 'All' },
          { value: 'books', label: 'Books', count: 3249 },
        ]}
        value="all"
        onChange={jest.fn()}
      />,
    );
    expect(screen.getByRole('radio', { name: 'Books, 3249' })).toBeTruthy();
    expect(screen.getByText('3,249')).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'All' })).toBeTruthy();
  });

  it('raises the chosen segment on a card (Stacks), not a pink fill', async () => {
    await mount(<SegmentedControl options={[...options]} value="books" onChange={jest.fn()} />);
    const chosen = String(screen.getByRole('radio', { name: 'Books' }).props.className);
    expect(chosen).toContain('bg-card');
    expect(chosen).not.toContain('bg-brand');
  });

  it('sizes grown segments to their labels and never cuts a label (fe#417)', async () => {
    await mount(<SegmentedControl options={[...options]} value="all" onChange={jest.fn()} grow />);
    // Before a layout the segments share the row by flex alone.
    expect(String(screen.getAllByRole('radio')[0].props.className)).toContain('flex-auto');
    expect(String(screen.getAllByRole('radio')[0].props.className)).not.toContain('flex-1');
    expect(screen.getByText('Books').props.numberOfLines).toBeUndefined();
  });

  /** Lays out a grown control: its room, then each option's measured widths. */
  async function layOut(room: number, sizes: Record<string, { min: number; max: number }>) {
    const width = (testID: string, w: number) =>
      fireEvent(screen.getByTestId(testID, { includeHiddenElements: true }), 'layout', {
        nativeEvent: { layout: { x: 0, y: 0, width: w, height: 30 } },
      });
    await width('segment-room', room);
    for (const [value, { min, max }] of Object.entries(sizes)) {
      // A measure rounds up and adds a pixel (`SegmentMeasures`).
      await width(`segment-measure-${value}-min`, min - 1);
      await width(`segment-measure-${value}-max`, max - 1);
    }
  }

  const flat = (node: { props: { style?: unknown } }) =>
    StyleSheet.flatten(node.props.style as never);

  it('gives each grown segment its one-line width where the labels fit', async () => {
    await mount(
      <SegmentedControl
        options={[
          { value: 'code', label: 'Invite code' },
          { value: 'password', label: 'Username and password' },
        ]}
        value="code"
        onChange={jest.fn()}
        grow
        accessibilityLabel="Sign in with"
      />,
    );
    // 300 wide: 290 inside after the track's inset and the gap, 100 + 180 of labels.
    await layOut(300, { code: { min: 60, max: 100 }, password: { min: 90, max: 180 } });
    const [code, password] = screen.getAllByRole('radio');
    expect(flat(code)).toMatchObject({ flexBasis: 105, minWidth: 60 });
    expect(flat(password)).toMatchObject({ flexBasis: 185, minWidth: 90 });
    expect(String(screen.getByLabelText('Sign in with').props.className)).not.toContain('flex-col');
  });

  it('wraps the longest label between words first where the labels do not fit', async () => {
    await mount(
      <SegmentedControl
        options={[
          { value: 'code', label: 'Invite code' },
          { value: 'password', label: 'Username and password' },
        ]}
        value="code"
        onChange={jest.fn()}
        grow
      />,
    );
    // 250 inside: "Invite code" keeps its 100, the other takes the 150 left (>= 90).
    await layOut(260, { code: { min: 60, max: 100 }, password: { min: 90, max: 180 } });
    const [code, password] = screen.getAllByRole('radio');
    expect(flat(code)).toMatchObject({ flexBasis: 100 });
    expect(flat(password)).toMatchObject({ flexBasis: 150, minWidth: 90 });
    expect(screen.getByText('Username and password').props.numberOfLines).toBeUndefined();
  });

  it('stacks grown segments whose longest words do not fit side by side', async () => {
    await mount(
      <SegmentedControl
        options={[
          { value: 'code', label: 'Einladungscode' },
          { value: 'password', label: 'Benutzername und Passwort' },
        ]}
        value="code"
        onChange={jest.fn()}
        grow
        accessibilityLabel="Anmelden mit"
      />,
    );
    await layOut(272, { code: { min: 150, max: 150 }, password: { min: 130, max: 260 } });
    expect(String(screen.getByLabelText('Anmelden mit').props.className)).toContain('flex-col');
    const code = screen.getByRole('radio', { name: 'Einladungscode' });
    expect(flat(code)?.flexBasis).toBeUndefined();
    expect(screen.getByText('Einladungscode').props.numberOfLines).toBeUndefined();
    // Room again (a wider window): back to a row.
    await layOut(400, { code: { min: 150, max: 150 }, password: { min: 130, max: 260 } });
    expect(String(screen.getByLabelText('Anmelden mit').props.className)).not.toContain('flex-col');
  });

  it('never breaks a grown label at its hyphen, and keeps its name plain', async () => {
    await mount(
      <SegmentedControl
        options={[
          { value: 'never', label: 'Never' },
          { value: 'wifi', label: 'On Wi-Fi' },
        ]}
        value="never"
        onChange={jest.fn()}
        grow
      />,
    );
    expect(screen.getByText('On Wi-\u2060Fi')).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'On Wi-Fi' })).toBeTruthy();
  });

  it('ignores grow when scrollable (a flex segment would collapse)', async () => {
    await mount(
      <SegmentedControl options={[...options]} value="all" onChange={jest.fn()} grow scrollable />,
    );
    expect(String(screen.getAllByRole('radio')[0].props.className)).not.toContain('flex-auto');
    expect(screen.queryByTestId('segment-measures', { includeHiddenElements: true })).toBeNull();
  });

  it('presses a segment like a tap (Space on web reaches the same press: rnw-button-fix)', async () => {
    const onChange = jest.fn();
    await mount(<SegmentedControl options={[...options]} value="all" onChange={onChange} />);
    await fireEvent.press(screen.getByRole('radio', { name: 'Books' }));
    expect(onChange).toHaveBeenCalledWith('books');
  });

  // Native-only layout jest can't measure (HORIZONTAL_SCROLLER says why): the phone
  // Library's sections ate the screen and its grid got 0 height.
  it('keeps a scrolling control to its own height (no native flex-grow)', async () => {
    await mount(
      <SegmentedControl options={[...options]} value="all" onChange={jest.fn()} scrollable />,
    );
    const scroller = screen.getByTestId('segment-scroller');
    expect(StyleSheet.flatten(scroller.props.style)?.flexGrow).toBe(0);
  });

  // PLAYER-14: the You hub's six sections at 390 (a 350 viewport over 451 of tabs) must
  // say there are more past the edge.
  it('fades the side that has more, while the segments overflow the scroller', async () => {
    const six = ['Stats', 'Year', 'Journal', 'Settings', 'Household', 'Account'].map((l) => ({
      value: l.toLowerCase(),
      label: l,
    }));
    await mount(<SegmentedControl options={six} value="stats" onChange={jest.fn()} scrollable />);
    const scroller = screen.getByTestId('segment-scroller');
    const fade = (side: string) =>
      screen.queryByTestId(`segment-fade-${side}`, { includeHiddenElements: true });
    await fireEvent(scroller, 'layout', { nativeEvent: { layout: { width: 350, height: 36 } } });
    await fireEvent(scroller, 'contentSizeChange', 451, 36);
    expect(fade('right')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Scroll to more sections' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Scroll to previous sections' })).toBeNull();
    expect(fade('left')).toBeNull();
    // Scrolled to the end: the start has more now, the end none.
    await fireEvent.scroll(scroller, { nativeEvent: { contentOffset: { x: 101, y: 0 } } });
    expect(fade('left')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Scroll to previous sections' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Scroll to more sections' })).toBeNull();
    expect(fade('right')).toBeNull();
    // Room for every segment: no fade at all.
    await fireEvent(scroller, 'layout', { nativeEvent: { layout: { width: 460, height: 36 } } });
    await fireEvent.scroll(scroller, { nativeEvent: { contentOffset: { x: 0, y: 0 } } });
    expect(fade('left')).toBeNull();
    expect(fade('right')).toBeNull();
  });

  it('keeps a selected end section in view and lets the arrow reveal the start', async () => {
    const scrollTo = jest.spyOn(ScrollView.prototype, 'scrollTo').mockImplementation(() => {});
    try {
      await mount(
        <SegmentedControl options={[...options]} value="books" onChange={jest.fn()} scrollable />,
      );
      const scroller = screen.getByTestId('segment-scroller');
      await fireEvent(scroller, 'layout', { nativeEvent: { layout: { width: 350, height: 36 } } });
      await fireEvent(scroller, 'contentSizeChange', 650, 36);
      await fireEvent(screen.getByRole('radio', { name: 'Books' }), 'layout', {
        nativeEvent: { layout: { x: 550, width: 100, height: 30 } },
      });
      expect(scrollTo).toHaveBeenCalledWith({ x: 300, animated: expect.any(Boolean) });
      await fireEvent.scroll(scroller, { nativeEvent: { contentOffset: { x: 300, y: 0 } } });
      await fireEvent.press(screen.getByRole('button', { name: 'Scroll to previous sections' }));
      expect(scrollTo).toHaveBeenLastCalledWith({ x: 0, animated: expect.any(Boolean) });
    } finally {
      scrollTo.mockRestore();
    }
  });

  it('stacks its segments and lets a label wrap under large text (fe#267)', async () => {
    await setFontScale(2);
    try {
      await mount(
        <SegmentedControl
          options={[...options]}
          value="all"
          onChange={jest.fn()}
          grow
          accessibilityLabel="Kind"
        />,
      );
      expect(String(screen.getByLabelText('Kind').props.className)).toContain('flex-col');
      const all = screen.getByRole('radio', { name: 'All' });
      expect(String(all.props.className)).not.toContain('flex-auto');
      expect(screen.getByText('All').props.numberOfLines).toBeUndefined();
      // Stacked by the text size alone: nothing is measured.
      expect(screen.queryByTestId('segment-measures', { includeHiddenElements: true })).toBeNull();
    } finally {
      await setFontScale(1);
    }
  });
});

describe('shareSegments', () => {
  it('shares out the room past each one-line width evenly', () => {
    expect(
      shareSegments(100, [
        { min: 20, max: 30 },
        { min: 20, max: 30 },
      ]),
    ).toEqual([50, 50]);
  });

  it('fills the shortest labels first, then the longest up to what is left', () => {
    expect(
      shareSegments(200, [
        { min: 30, max: 40 },
        { min: 30, max: 50 },
        { min: 60, max: 200 },
      ]),
    ).toEqual([40, 50, 110]);
  });

  it('keeps every segment at least as wide as its longest word, or gives up', () => {
    expect(
      shareSegments(100, [
        { min: 50, max: 90 },
        { min: 50, max: 90 },
      ]),
    ).toEqual([50, 50]);
    expect(
      shareSegments(99, [
        { min: 50, max: 90 },
        { min: 50, max: 90 },
      ]),
    ).toBeNull();
  });
});
