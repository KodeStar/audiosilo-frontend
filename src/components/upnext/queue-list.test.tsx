import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { Platform, StyleSheet } from 'react-native';
import {
  createGestureController,
  getByGestureTestId,
} from 'react-native-gesture-handler/jest-utils';

import type { Book, QueueEntry } from '@/api/types';
import * as textScale from '@/lib/text-scale';
import { expectNativeTarget } from '@/testing/touch-target';

jest.mock('react-native-gesture-handler', () => ({
  ...jest.requireActual('react-native-gesture-handler'),
  GestureDetector: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@/components/library/book-cover', () => ({ BookCover: () => null }));
jest.mock('@/theme/theme-provider', () => ({ useTheme: () => ({ scheme: 'light' }) }));
const mockPush = jest.fn();
jest.mock('expo-router', () => ({ router: { push: (h: unknown) => mockPush(h) } }));

/* eslint-disable import/first */
import { entryCaption, QueueList } from './queue-list';
import { progressIndex } from './up-next-model';
/* eslint-enable import/first */

const t = ((key: string, o?: Record<string, unknown>) =>
  key === 'upnext.percent'
    ? `${o?.percent}%`
    : key === 'upnext.finished'
      ? 'Finished'
      : key) as never;

const entry = (path: string, book?: Partial<Book>): QueueEntry => ({
  library_id: 1,
  path,
  added_at: '2026-10-06T10:00:00Z',
  book: book
    ? ({ series: '', series_index: 0, author: '', duration: 0, ...book } as Book)
    : undefined,
});

describe('entryCaption', () => {
  it('names the series and number (or the author), then the place or the length', () => {
    const none = progressIndex([]);
    expect(
      entryCaption(entry('A', { series: 'The Expanse', series_index: 5, duration: 8100 }), none, t),
    ).toBe('The Expanse · 5 · 2h 15m');
    expect(entryCaption(entry('B', { author: 'Andy Weir', duration: 600 }), none, t)).toBe(
      'Andy Weir · 10m',
    );
    const index = progressIndex([
      { library_id: 1, path: 'C', position: 55, duration: 100, finished: false },
      { library_id: 1, path: 'D', position: 100, duration: 100, finished: true },
    ]);
    expect(entryCaption(entry('C', { author: 'X' }), index, t)).toBe('X · 55%');
    expect(entryCaption(entry('D', { series: 'S' }), index, t)).toBe('S · Finished');
    expect(entryCaption(entry('E'), none, t)).toBe('');
  });

  it('numbers an omnibus by its range', () => {
    const omnibus = entry('O', { series: 'The Expanse', series_index: 1, series_index_end: 3 });
    expect(entryCaption(omnibus, progressIndex([]), t)).toBe('The Expanse · 1-3');
  });
});

describe('QueueList', () => {
  const entries = [
    entry('Dir/A', { title: 'Alpha' }),
    entry('Dir/B', { title: 'Beta' }),
    entry('Dir/C', { title: 'Gamma' }),
  ];
  const setup = async (queue: readonly QueueEntry[] = entries) => {
    const onMove = jest.fn().mockResolvedValue(true);
    const onRemove = jest.fn();
    const onPlay = jest.fn();
    const onNavigate = jest.fn();
    const list = (shown: readonly QueueEntry[]) => (
      <QueueList
        entries={shown}
        progress={progressIndex([])}
        connectionId="c"
        onMove={onMove}
        onRemove={onRemove}
        onPlay={onPlay}
        onNavigate={onNavigate}
      />
    );
    await render(list(queue));
    // The server's queue changed: the list re-renders with it.
    const refresh = (next: readonly QueueEntry[]) => screen.rerender(list(next));
    return { onMove, onRemove, onPlay, onNavigate, refresh };
  };
  const rows = () => screen.container.queryAll((node) => node.props.role === 'listitem');
  // Lifts row `index` (50 high) by its grip and drags it `translationY`, without dropping it.
  const liftRow = async (index: number, translationY: number) => {
    await fireEvent(rows()[index], 'layout', { nativeEvent: { layout: { height: 50 } } });
    const pan = createGestureController(getByGestureTestId(`upnext-reorder-${index}`));
    await act(async () => {
      pan.begin();
      pan.activate();
      pan.update({ translationY });
    });
    return pan;
  };
  const titles = () =>
    screen.getAllByText(/^(Alpha|Beta|Gamma|Delta)$/).map((n) => n.props.children);
  const os = Platform.OS;
  afterEach(() => {
    Platform.OS = os;
  });

  it('plays, removes and opens a row (closing the sheet first)', async () => {
    const { onRemove, onPlay, onNavigate } = await setup();
    await fireEvent.press(screen.getByLabelText('Play Beta now'));
    expect(onPlay).toHaveBeenCalledWith(entries[1]);
    await fireEvent.press(screen.getByLabelText('Remove Gamma from Up next'));
    expect(onRemove).toHaveBeenCalledWith(entries[2]);
    await fireEvent.press(screen.getByRole('button', { name: /^Alpha/ }));
    expect(mockPush).toHaveBeenCalledWith({
      pathname: '/book/[libraryId]',
      params: { libraryId: '1', connection: 'c', path: 'Dir/A' },
    });
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });

  // fe#267: under large text the words wrap; on the web the hover actions float over the
  // row's end instead of holding a width that leaves the title no room.
  it('wraps the title under large text, floating the actions where the web can hover', async () => {
    const large = jest.spyOn(textScale, 'useLargeText').mockReturnValue(true);
    const hover = (matches: boolean) =>
      Object.assign(window, { matchMedia: jest.fn(() => ({ matches })) });
    const actions = () => String(screen.getByTestId('upnext-actions-0').props.className);
    const prev = window.matchMedia;
    try {
      hover(true);
      await setup();
      expect(screen.getByText('Alpha').props.numberOfLines).toBeUndefined();
      expect(actions()).not.toContain('absolute'); // native: always shown, in the row
      Platform.OS = 'web';
      await setup();
      // Shown on hover only, floating; hidden, they don't take the title's clicks.
      expect(actions()).toContain('absolute');
      expect(actions()).toContain('pointer-events-none');
      // A touch browser can't hover: the actions keep their place.
      hover(false);
      await setup();
      expect(actions()).not.toContain('absolute');
      expect(actions()).not.toContain('pointer-events-none');
    } finally {
      large.mockRestore();
      Object.assign(window, { matchMedia: prev });
    }
  });

  it('keeps one-line captions and the actions in the row at the default size', async () => {
    Platform.OS = 'web';
    await setup();
    expect(screen.getByText('Alpha').props.numberOfLines).toBe(2);
    expect(String(screen.getByTestId('upnext-actions-0').props.className)).not.toContain(
      'absolute',
    );
  });

  it.each(['ios', 'web'] as const)('reorders on release of the grip on %s', async (os) => {
    Platform.OS = os;
    const { onMove } = await setup();
    const [firstRow] = screen.container.queryAll((node) => node.props.role === 'listitem');
    await fireEvent(firstRow, 'layout', {
      nativeEvent: { layout: { height: 50 } },
    });
    const id = 'upnext-reorder-0';
    const gesture = getByGestureTestId(id);
    expect(gesture.config.activateAfterLongPress).toBe(os === 'web' ? undefined : 180);
    const pan = createGestureController(id);
    await act(async () => {
      pan.begin();
      pan.fail(); // Scrolling took over before the grip activated.
    });
    expect(onMove).not.toHaveBeenCalled();
    await act(async () => {
      pan.begin();
      pan.activate();
      pan.update({ translationY: 80 });
      pan.cancel(); // The system took the lifted row's drag over: it goes back.
    });
    expect(onMove).not.toHaveBeenCalled();
    expect(StyleSheet.flatten(firstRow.props.style).transform).toEqual([{ translateY: 0 }]);
    await act(async () => {
      pan.begin();
      pan.activate();
      pan.update({ translationY: 80 });
    });
    expect(onMove).not.toHaveBeenCalled();
    // Lifting re-renders the row: its gesture (and native handler config) stays the same.
    expect(getByGestureTestId(id)).toBe(gesture);
    // A touch on another grip that never lifts leaves the dragged row where it is.
    const other = createGestureController('upnext-reorder-1');
    await act(async () => {
      other.begin();
      other.fail();
    });
    await fireEvent(screen.getByTestId('upnext-grip-0'), 'hoverIn');
    expect(StyleSheet.flatten(firstRow.props.style).transform).toEqual([{ translateY: 80 }]);
    await act(async () => pan.end());
    expect(onMove.mock.calls).toEqual([[entries[0], 2]]);
    expect(titles()).toEqual(['Beta', 'Gamma', 'Alpha']);
  });

  it.each([false, true])(
    'keeps the drag on the lifted book after a queue refresh (removed: %s)',
    async (removed) => {
      const { onMove, refresh } = await setup();
      const pan = await liftRow(0, 100);
      await refresh(removed ? entries.slice(1) : [entries[1], entries[0], entries[2]]);
      // Still there, the lifted row keeps its place: the list holds the drag's order.
      expect(StyleSheet.flatten(rows()[0].props.style).zIndex).toBe(removed ? 0 : 2);
      expect(titles()).toEqual(removed ? ['Beta', 'Gamma'] : ['Alpha', 'Beta', 'Gamma']);
      await act(async () => pan.end());
      expect(onMove.mock.calls).toEqual(removed ? [] : [[entries[0], 2]]);
      expect(titles()).toEqual(removed ? ['Beta', 'Gamma'] : ['Beta', 'Gamma', 'Alpha']);
    },
  );

  // The web cancelled the drag when a refresh moved a row above the lifted one (React moved
  // its DOM node under the pointer): the list holds its order until the drop, which moves
  // the lifted entry against the latest queue and leaves the other rows in the server's order.
  describe('a queue change that moves a row above the lifted one', () => {
    const four = [...entries, entry('Dir/D', { title: 'Delta' })];
    // Delta moved up past Beta on another device.
    const refreshed = [four[0], four[3], four[1], four[2]];
    const lifted = async () => {
      const { onMove, refresh } = await setup(four);
      const pan = await liftRow(1, -50); // Beta over the top slot.
      await refresh(refreshed);
      expect(titles()).toEqual(['Alpha', 'Beta', 'Gamma', 'Delta']);
      expect(StyleSheet.flatten(rows()[1].props.style).zIndex).toBe(2);
      return { onMove, pan };
    };

    it('drops the lifted entry on the slot it was dropped on, and moves nothing else', async () => {
      const { onMove, pan } = await lifted();
      await act(async () => pan.end());
      expect(onMove.mock.calls).toEqual([[four[1], 0]]);
      expect(titles()).toEqual(['Beta', 'Alpha', 'Delta', 'Gamma']);
    });

    it('shows the latest queue when the drag is cancelled', async () => {
      const { onMove, pan } = await lifted();
      await act(async () => pan.cancel());
      expect(onMove).not.toHaveBeenCalled();
      expect(titles()).toEqual(['Alpha', 'Delta', 'Beta', 'Gamma']);
    });
  });

  // The drop is a slot in the held order: the entry goes beside the row it was dropped
  // against in the latest queue, not at that slot's number there.
  it('drops beside the row it was dropped against when rows were queued above it', async () => {
    const four = [...entries, entry('Dir/D', { title: 'Delta' })];
    const { onMove, refresh } = await setup(entries);
    const pan = await liftRow(0, 100); // Alpha down past Gamma.
    await refresh([four[3], ...entries]); // Delta queued on top on another device.
    expect(titles()).toEqual(['Alpha', 'Beta', 'Gamma']);
    await act(async () => pan.end());
    expect(onMove.mock.calls).toEqual([[entries[0], 3]]);
    expect(titles()).toEqual(['Delta', 'Beta', 'Gamma', 'Alpha']);
  });

  it('keeps the held order when a second row lifts during a drag (two fingers)', async () => {
    const { refresh } = await setup();
    await liftRow(0, 0);
    await refresh([entries[1], entries[0], entries[2]]);
    await liftRow(1, 0); // Beta, where the held order shows it.
    expect(titles()).toEqual(['Alpha', 'Beta', 'Gamma']);
  });

  it('moves nothing when the row is put back on its own slot after a remote move', async () => {
    const { onMove, refresh } = await setup();
    const pan = await liftRow(0, 10); // Lifted, put back where it was.
    await refresh([entries[1], entries[0], entries[2]]); // Alpha moved down elsewhere.
    await act(async () => pan.end());
    expect(onMove).not.toHaveBeenCalled();
    expect(titles()).toEqual(['Beta', 'Alpha', 'Gamma']);
  });

  it('moves a row with the arrow keys on its grip (web), showing the new order at once', async () => {
    Platform.OS = 'web';
    const { onMove } = await setup();
    const key = (k: string, altKey = false) => ({
      key: k,
      altKey,
      preventDefault: jest.fn(),
      stopPropagation: jest.fn(),
    });
    await act(async () => {
      fireEvent(screen.getByLabelText('Reorder Alpha'), 'keyDown', key('ArrowDown'));
    });
    expect(onMove).toHaveBeenCalledWith(entries[0], 1);
    expect(titles()).toEqual(['Beta', 'Alpha', 'Gamma']);
    // Up at the top does nothing.
    await act(async () => {
      fireEvent(screen.getByLabelText('Reorder Beta'), 'keyDown', key('ArrowUp'));
    });
    expect(onMove).toHaveBeenCalledTimes(1);
    // Other keys do nothing, even with Alt.
    await act(async () => {
      fireEvent(screen.getByLabelText('Reorder Gamma'), 'keyDown', key('Enter', true));
    });
    expect(onMove).toHaveBeenCalledTimes(1);
  });

  it('offers screen readers Move up and Move down on the grip', async () => {
    const { onMove } = await setup();
    const grip = screen.getByLabelText('Reorder Beta');
    expect(grip.props.accessibilityActions.map((a: { name: string }) => a.name)).toEqual([
      'moveUp',
      'moveDown',
    ]);
    expect(
      screen
        .getByLabelText('Reorder Alpha')
        .props.accessibilityActions.map((a: { name: string }) => a.name),
    ).toEqual(['moveDown']);
    await act(async () => {
      fireEvent(grip, 'accessibilityAction', { nativeEvent: { actionName: 'moveUp' } });
    });
    expect(onMove).toHaveBeenCalledWith(entries[1], 0);
    expect(titles()).toEqual(['Beta', 'Alpha', 'Gamma']);
  });

  it('goes back to the stored order when a move fails', async () => {
    const { onMove } = await setup();
    onMove.mockResolvedValueOnce(false);
    await act(async () => {
      fireEvent(screen.getByLabelText('Reorder Gamma'), 'accessibilityAction', {
        nativeEvent: { actionName: 'moveUp' },
      });
    });
    expect(titles()).toEqual(['Alpha', 'Beta', 'Gamma']);
  });

  // STYLEGUIDE section 14: the row buttons are `h-9 w-9`, 31.5 pt on native without a slop.
  it('gives the row buttons a 44 pt target on native', async () => {
    await setup();
    expectNativeTarget(screen.getByLabelText('Play Beta now'));
    expectNativeTarget(screen.getByLabelText('Remove Gamma from Up next'));
  });
});
