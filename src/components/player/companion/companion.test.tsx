import { act, fireEvent, render, screen } from '@testing-library/react-native';

jest.mock('@/playback/store', () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('@/testing/player-store-mock').createPlayerStoreMock(),
);
jest.mock('react-native-marked', () => ({ useMarkdown: () => [] }));
jest.mock('@/theme/theme-provider', () => ({ useTheme: () => ({ scheme: 'light' }) }));
jest.mock('../playing-target', () => ({
  usePlayingTarget: () => ({ connectionId: 'gone', libraryId: 1, path: 'Corey/Calibans War' }),
}));
// The book's connection is gone (a download playing on after its server was removed):
// no client, and the throwing hooks behind Bookmarks, Notes and History throw as `useApi`.
// Its scope renders nothing then, as the real one does, unless kept (`keepWhenGone`).
jest.mock('@/api/provider', () => ({
  ConnectionScope: ({ children, keepWhenGone }: { children: unknown; keepWhenGone?: boolean }) =>
    keepWhenGone ? children : null,
  useOptionalApi: () => null,
  useCid: (cid?: string) => cid ?? '',
}));
const mockNoClient = () => {
  throw new Error('useApi() requires a configured server connection');
};
jest.mock('@/api/hooks', () => ({
  useCapability: () => undefined,
  useBook: () => ({ data: undefined, isLoading: false }),
  useBookProgress: () => ({ data: undefined }),
  useChapters: () => ({ data: undefined, isLoading: false }),
  useBookMeta: () => ({ data: undefined, isLoading: false }),
  useBookmarks: mockNoClient,
  useDeleteBookmark: mockNoClient,
  useNotes: mockNoClient,
  useAddNote: mockNoClient,
  useDeleteNote: mockNoClient,
  useHistory: mockNoClient,
}));

// The Text tab's model and panel (their own tests): whether the book has one.
let mockText = { shown: false, map: null, book: undefined };
jest.mock('./use-text-tab', () => ({ useTextTab: () => mockText }));
jest.mock('./text-panel', () => ({
  TextPanel: ({ fill }: { fill: boolean }) => {
    const { Text } = jest.requireActual<typeof import('react-native')>('react-native');
    return <Text testID="text-panel">{fill ? 'fill' : 'inline'}</Text>;
  },
}));

// The community data, where a test sets it (its own tests cover the hook).
let mockData: CompanionData | undefined;
jest.mock('./use-companion-data', () => {
  const actual = jest.requireActual('./use-companion-data');
  return {
    ...actual,
    useCompanionData: (target: PlayTarget) => {
      const read = actual.useCompanionData(target);
      return mockData ?? read;
    },
  };
});
jest.mock('@/components/bridge/generate-offer', () => ({ GenerateOffer: () => null }));

/* eslint-disable import/first */
import type { PlayTarget } from '../use-play-book';
import { Companion } from './companion';
import type { CompanionTab } from './companion-model';
import { useCompanion } from './companion-store';
import type { CompanionData } from './use-companion-data';
/* eslint-enable import/first */

describe('Companion', () => {
  beforeEach(() => {
    mockText = { shown: false, map: null, book: undefined };
    mockData = undefined;
  });

  it('has no Text tab for a book without a read-along to follow', async () => {
    useCompanion.setState({ tab: 'text' });
    await act(async () => {
      render(<Companion variant="column" />);
    });
    expect(screen.queryByTestId('companion-tab-text')).toBeNull();
    expect(screen.queryByTestId('text-panel')).toBeNull();
  });

  it('shows the Text tab, and its panel filling the column, when the book has one', async () => {
    mockText = { ...mockText, shown: true };
    useCompanion.setState({ tab: 'text' });
    await act(async () => {
      render(<Companion variant="column" />);
    });
    expect(screen.getByTestId('companion-tab-text')).toBeTruthy();
    expect(screen.getByTestId('text-panel').props.children).toBe('fill');
  });

  it('gives the Text panel a height of its own inline (the tablet page scrolls)', async () => {
    mockText = { ...mockText, shown: true };
    useCompanion.setState({ tab: 'text' });
    await act(async () => {
      render(<Companion variant="inline" />);
    });
    expect(screen.getByTestId('text-panel').props.children).toBe('inline');
  });

  it.each<CompanionTab>(['bookmarks', 'notes', 'history'])(
    "says the book's server is not connected on %s, instead of crashing",
    async (tab) => {
      useCompanion.setState({ tab });
      await act(async () => {
        render(<Companion variant="column" />);
      });
      expect(screen.getByText("This book's server isn't connected")).toBeTruthy();
    },
  );

  // fe#599: a book with no community notes opened on an empty Who's who.
  describe('the tab it opens on', () => {
    const data = (over: Partial<CompanionData> = {}): CompanionData => ({
      target: { connectionId: 'gone', libraryId: 1, path: 'Corey/Calibans War' },
      key: 'gone:1:Corey/Calibans War',
      status: 'none',
      characters: [],
      recaps: [],
      metaKnown: true,
      listening: { chapter: 1, finished: false },
      ...over,
    });
    const holden = { id: 'holden', name: 'Holden', reveal: { chapter: 1 } };
    const recap = { text: 'So far.', through: { chapter: 1 } };
    const selected = () =>
      screen.getAllByRole('tab', { selected: true }).map((tab) => tab.props.testID);
    const mount = async (d: CompanionData) => {
      mockData = d;
      await render(<Companion variant="column" />);
    };
    beforeEach(() => useCompanion.setState({ tab: null }));

    it("is Chapters for a book with no notes, Who's who or Story so far where they have some", async () => {
      await mount(data());
      expect(selected()).toEqual(['companion-tab-chapters']);
      await mount(data({ status: 'ready', recaps: [recap] as CompanionData['recaps'] }));
      expect(selected()).toEqual(['companion-tab-story']);
      await mount(data({ status: 'ready', characters: [holden] }));
      expect(selected()).toEqual(['companion-tab-who']);
    });

    it('waits for the lookup, and keeps its tab when notes arrive later', async () => {
      await mount(data({ status: 'loading', metaKnown: false }));
      expect(selected()).toEqual(['companion-tab-who']);
      mockData = data();
      await screen.rerender(<Companion variant="column" className="answered" />);
      expect(selected()).toEqual(['companion-tab-chapters']);
      mockData = data({ status: 'ready', characters: [holden] });
      await screen.rerender(<Companion variant="column" className="generated" />);
      expect(selected()).toEqual(['companion-tab-chapters']);
      // The next book opens on its own first tab.
      mockData = data({ key: 'gone:1:Other', status: 'ready', characters: [holden] });
      await screen.rerender(<Companion variant="column" className="next" />);
      expect(selected()).toEqual(['companion-tab-who']);
    });

    it('says nothing is there only once the lookup answered (a failed one has not)', async () => {
      await mount(data({ metaKnown: false }));
      expect(selected()).toEqual(['companion-tab-who']);
    });

    it('is its own first where the book lacks the tab picked', async () => {
      // Text, picked in a book with a read-along; this one has none, and no notes.
      useCompanion.setState({ tab: 'text' });
      await mount(data());
      expect(selected()).toEqual(['companion-tab-chapters']);
    });

    it('is the one picked, for the session', async () => {
      await mount(data());
      await fireEvent.press(screen.getByTestId('companion-tab-who'));
      expect(selected()).toEqual(['companion-tab-who']);
      await screen.unmount();
      await mount(data({ key: 'gone:1:Other' }));
      expect(selected()).toEqual(['companion-tab-who']);
    });
  });
});
