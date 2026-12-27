import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';

import type { Book } from '@/api/types';
import type { ReaderHostHandle, ReaderHostProps } from '@/reader/reader-host-types';

import type { TextTabModel } from './use-text-tab';

jest.mock('@/theme/theme-provider', () => ({ useTheme: () => ({ scheme: 'light' }) }));
let mockReaderTheme = 'follow';
jest.mock('@/reader/reader-settings', () => ({
  loadFontScale: () => Promise.resolve(1),
  loadReaderTheme: () => Promise.resolve(mockReaderTheme),
}));
let mockApi: object | null = {};
jest.mock('@/api/provider', () => ({ useOptionalApi: () => mockApi }));
// The narration (its own tests): where the player is, and the seek.
const mockSeek = jest.fn();
let mockNarrating = true;
jest.mock('@/reader/narration', () => ({
  useNarration: () => ({
    narrating: mockNarrating,
    readalongPosition: () => ({ t: 20, rate: 1, playing: true }),
    onSeek: mockSeek,
  }),
}));
const mockToast = jest.fn((_: { title: string }) => 1);
jest.mock('@/components/ui/toast', () => ({
  toast: (o: { title: string }) => mockToast(o),
  dismissToast: jest.fn(),
}));
// The Make offer (its own tests): what it was given.
jest.mock('@/components/bridge/make-readalong', () => ({
  MakeReadalongOffer: ({
    again,
    canMake,
    narrationEbook,
  }: {
    again?: boolean;
    canMake: boolean;
    narrationEbook?: boolean;
  }) => {
    const { Text } = jest.requireActual<typeof import('react-native')>('react-native');
    return (
      <Text testID="make-offer">
        {`${again ? 'again' : 'first'}:${canMake}${narrationEbook ? ':narration' : ''}`}
      </Text>
    );
  },
}));
// The connection that needs signing in again (the layout's own tests cover the state).
let mockSignedOut: { id: string; name: string } | undefined;
jest.mock('@/components/layout/sign-in-again', () => ({
  useSignedOutConnection: () => mockSignedOut,
  SignInAgainState: ({ connection }: { connection: { name: string } }) => {
    const { Text } = jest.requireActual<typeof import('react-native')>('react-native');
    return <Text testID="sign-in-again">{connection.name}</Text>;
  },
}));
// The host is the platform's part (its own tests): here it hands the panel the reader's
// messages and takes its commands.
const mockHandle: ReaderHostHandle = {
  goto: jest.fn(),
  next: jest.fn(),
  prev: jest.fn(),
  follow: jest.fn(),
  syncPosition: jest.fn(),
};
let mockHost: ReaderHostProps | null = null;
let mockMounts = 0;
jest.mock('@/reader/reader-host', () => {
  const React = jest.requireActual<typeof import('react')>('react');
  return {
    ReaderHost: (props: ReaderHostProps) => {
      mockHost = props;
      React.useEffect(() => {
        mockMounts++;
      }, []);
      React.useImperativeHandle(props.ref, () => mockHandle);
      return null;
    },
  };
});

/* eslint-disable import/first */
import { FOLLOW_PILL_ROOM } from '@/reader/page-edge';
import { useSettings } from '@/stores/settings';

import { TextPanel } from './text-panel';
/* eslint-enable import/first */

const TARGET = { connectionId: 'c1', libraryId: 1, path: 'A/Book' };
const EARLY = 'epubcfi(/6/4!/4/2,/1:0,/1:9)';
const NOW = 'epubcfi(/6/4!/4/4,/1:0,/1:9)';
const MAP = {
  sections: [
    {
      href: 'c1.xhtml',
      spans: [
        { cfi: EARLY, start: 1, end: 10 },
        { cfi: NOW, start: 18, end: 25 },
        { cfi: 'epubcfi(/6/4!/4/6,/1:0,/1:9)', start: 30, end: 40 },
      ],
    },
  ],
};
const BOOK = {
  title: 'Alice',
  ebook: { path: 'A/Book/alice.epub', size: 7 },
  readalong: { state: 'ready', generated_at: 'g1' },
} as unknown as Book;

const model = (p: Partial<TextTabModel> = {}): TextTabModel => ({
  shown: true,
  map: MAP,
  pending: false,
  failure: null,
  retry: jest.fn(),
  book: BOOK,
  ebookSha256: undefined,
  ebookSelectionKey: 'selection',
  onEbook: jest.fn(),
  selectingEbook: false,
  fromNarration: false,
  ...p,
});

async function mount(text = model(), fill = true) {
  await act(async () => {
    render(<TextPanel target={TARGET} text={text} fill={fill} />);
  });
  await waitFor(() => expect(mockHost).not.toBeNull());
}

const host = () => mockHost!;
const shows = async () => {
  await act(async () => {
    host().onMessage({ type: 'opened', title: 'Alice', toc: [], rtl: false });
    host().onReadalongState!({ state: 'ok', unresolved: 0 });
  });
};

describe('TextPanel', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockHost = null;
    mockMounts = 0;
    mockApi = {};
    mockNarrating = true;
    mockSignedOut = undefined;
    mockReaderTheme = 'follow';
    useSettings.setState({ seekLocked: false });
  });

  it("draws the book in the reader's page colours on this device (fe#246)", async () => {
    mockReaderTheme = 'black';
    await mount();
    expect(host().theme).toEqual({ scheme: 'dark', background: '#000000', foreground: '#e7ebf4' });
  });

  it('opens the book at the sentence being read, following the narration', async () => {
    await mount();
    expect(host()).toMatchObject({
      connectionId: 'c1',
      libraryId: 1,
      path: 'A/Book',
      ebookSize: 7,
      at: { cfi: NOW },
      readalongMap: MAP,
      followNarration: true,
    });
    expect(host().onSeek).toBe(mockSeek);
  });

  it('moves nothing on a tapped sentence while the seek controls are locked, and says why', async () => {
    useSettings.setState({ seekLocked: true });
    await mount();
    host().onSeek!(30);
    expect(mockSeek).not.toHaveBeenCalled();
    expect(mockToast).toHaveBeenCalledTimes(1);
    await act(async () => useSettings.setState({ seekLocked: false }));
    host().onSeek!(30);
    expect(mockSeek).toHaveBeenCalledWith(30);
    expect(mockToast).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])(
    'selects the actual EPUB before settling a download mismatch (matching: %s)',
    async (matching) => {
      const onEbook = jest.fn();
      const view = await render(
        <TextPanel
          target={TARGET}
          text={model({ map: null, failure: 'ebookChanged', selectingEbook: true, onEbook })}
          fill
        />,
      );
      await waitFor(() => expect(mockHost).not.toBeNull());
      expect(host().readalongMap).toBeNull();
      expect(host().at).toBeUndefined();
      await act(async () => host().onEbook!({ source: 'server', size: 7, sha256: 'sha-new' }));
      expect(onEbook).toHaveBeenCalledWith({ source: 'server', size: 7, sha256: 'sha-new' });
      // The model settles the host's identity against the map, without sending a wrong map.
      await view.rerender(
        <TextPanel
          target={TARGET}
          text={model({
            map: matching ? MAP : null,
            failure: matching ? null : 'ebookChanged',
            selectingEbook: false,
            ebookSha256: matching ? 'sha-new' : undefined,
            onEbook,
          })}
          fill
        />,
      );
      if (matching) {
        expect(mockMounts).toBe(1);
        expect(host().readalongMap).toBe(MAP);
        expect(host().readalongEbookSha256).toBe('sha-new');
        await shows();
        expect(screen.getByLabelText('Next page')).toBeTruthy();
      } else {
        expect(screen.getByTestId('companion-text-ebookChanged')).toBeTruthy();
        expect(screen.queryByTestId('companion-text')).toBeNull();
        expect(screen.queryByTestId('companion-text-pending')).toBeNull();
      }
    },
  );

  it('shows a retryable failure when the EPUB cannot be selected', async () => {
    await mount(
      model({ map: null, failure: 'ebookChanged', selectingEbook: true, onEbook: jest.fn() }),
    );
    await act(async () => host().onLoadError(new Error('EIO')));
    expect(screen.getByTestId('companion-text-failed')).toBeTruthy();
    expect(screen.getByText('Try again')).toBeTruthy();
  });

  it('remounts the host before a changed same-target download can take a new map', async () => {
    const view = await render(
      <TextPanel target={TARGET} text={model({ ebookSelectionKey: 'download-1' })} fill />,
    );
    await waitFor(() => expect(mockMounts).toBe(1));
    await shows();
    await view.rerender(
      <TextPanel
        target={TARGET}
        text={model({ ebookSelectionKey: 'download-2', ebookSha256: 'sha-new' })}
        fill
      />,
    );
    await waitFor(() => expect(mockMounts).toBe(2));
    expect(screen.queryByLabelText('Next page')).toBeNull();
    expect(host().readalongEbookSha256).toBe('sha-new');
  });

  it('shows the page edges once the reader took the map, and no pill while it follows', async () => {
    await mount();
    expect(screen.queryByLabelText('Next page')).toBeNull();
    await shows();
    expect(screen.getByLabelText('Next page')).toBeTruthy();
    await act(async () => host().onFollowing!(true));
    expect(screen.queryByText('Back to narration')).toBeNull();
    await fireEvent.press(screen.getByLabelText('Next page'));
    expect(mockHandle.next).toHaveBeenCalled();
  });

  it('narrows the page edges to the margin in a narrow column, clear of the text (fe#165)', async () => {
    await mount();
    await shows();
    await fireEvent(screen.getByTestId('companion-text'), 'layout', {
      nativeEvent: { layout: { width: 420, height: 600, x: 0, y: 0 } },
    });
    expect(screen.getByLabelText('Next page').props.className).toMatch(/\bw-6\b/);
    await fireEvent(screen.getByTestId('companion-text'), 'layout', {
      nativeEvent: { layout: { width: 900, height: 600, x: 0, y: 0 } },
    });
    expect(screen.getByLabelText('Next page').props.className).toMatch(/\bw-11\b/);
  });

  it('offers Back to narration once the listener turned away, and follows on a press', async () => {
    await mount();
    await shows();
    await act(async () => host().onFollowing!(false));
    await fireEvent.press(screen.getByText('Back to narration'));
    expect(mockHandle.follow).toHaveBeenCalled();
  });

  it('ends the page above the Back to narration pill while it shows (fe#192)', async () => {
    await mount();
    await shows();
    const page = () => screen.getByTestId('companion-text-page');
    expect(page().props.style).toBeUndefined();
    await act(async () => host().onFollowing!(false));
    expect(page().props.style).toEqual({ paddingBottom: FOLLOW_PILL_ROOM });
    await act(async () => host().onFollowing!(true));
    expect(page().props.style).toBeUndefined();
  });

  it('says a part of the book that did not load, and Try again opens it again (fe#164)', async () => {
    await mount();
    await shows();
    await act(async () => host().onMessage({ type: 'error', code: 'section', message: 'x' }));
    expect(screen.getByText("Couldn't load the text")).toBeTruthy();
    expect(screen.getByText(/A part of the book didn't load/)).toBeTruthy();
    const before = mockMounts;
    await fireEvent.press(screen.getByText('Try again'));
    await waitFor(() => expect(mockMounts).toBe(before + 1));
  });

  it("says when the map names nothing in this ebook, with an admin's Make again", async () => {
    await mount();
    await act(async () => host().onReadalongState!({ state: 'none', unresolved: 3 }));
    expect(screen.getByText("The text can't follow this narration")).toBeTruthy();
    expect(screen.getByTestId('make-offer').props.children).toBe('again:true');
  });

  it('says a map that failed to load, with Try again, and never offers Make', async () => {
    const retry = jest.fn();
    await act(async () => {
      render(
        <TextPanel target={TARGET} text={model({ map: null, failure: 'retry', retry })} fill />,
      );
    });
    expect(screen.getByText("Couldn't load the text")).toBeTruthy();
    expect(screen.getByText(/The read-along didn't load/)).toBeTruthy();
    expect(screen.queryByTestId('make-offer')).toBeNull();
    expect(mockHost).toBeNull();
    await fireEvent.press(screen.getByText('Try again'));
    expect(retry).toHaveBeenCalled();
  });

  it.each([
    ['denied', "This read-along isn't yours to open", /no longer shares this book/],
    ['missing', "This book isn't on the server any more", /moved or been removed/],
    [
      'ebookChanged',
      'The read-along is for a different edition of the ebook',
      /download the book again/,
    ],
    ['signedOut', "Couldn't load the text", /Sign in to this server again/],
  ] as const)(
    'says a %s map read as its own state, with no Try again and no Make (fe#192, fe#193)',
    async (failure, title, hint) => {
      await act(async () => {
        render(<TextPanel target={TARGET} text={model({ map: null, failure })} fill />);
      });
      expect(screen.getByTestId(`companion-text-${failure}`)).toBeTruthy();
      expect(screen.getByText(title)).toBeTruthy();
      expect(screen.getByText(hint)).toBeTruthy();
      expect(screen.queryByText('Try again')).toBeNull();
      expect(screen.queryByTestId('make-offer')).toBeNull();
      expect(mockHost).toBeNull();
    },
  );

  it('says a connection that needs signing in again as the sign-in state (CONNECT-03)', async () => {
    mockSignedOut = { id: 'c1', name: 'Hearthside' };
    await act(async () => {
      render(<TextPanel target={TARGET} text={model({ map: null, failure: 'retry' })} fill />);
    });
    expect(screen.getByTestId('sign-in-again').props.children).toBe('Hearthside');
    expect(screen.queryByText('Try again')).toBeNull();
  });

  it('offers an admin Make read-along for a book with no map yet', async () => {
    await act(async () => {
      render(
        <TextPanel
          target={TARGET}
          text={model({ map: null, book: { ...BOOK, readalong: undefined } })}
          fill
        />,
      );
    });
    expect(screen.getByText('No read-along for this book yet')).toBeTruthy();
    expect(screen.getByTestId('make-offer').props.children).toBe('first:true');
    expect(mockHost).toBeNull();
  });

  it('offers an admin Make for a book with no ebook when it is made from the narration', async () => {
    const noEbook = { title: 'Alice' } as Book;
    await act(async () => {
      render(
        <TextPanel
          target={TARGET}
          text={model({ map: null, book: noEbook, fromNarration: true })}
          fill
        />,
      );
    });
    expect(screen.getByText('No read-along for this book yet')).toBeTruthy();
    expect(screen.getByText(/The Bridge can write one from the narration/)).toBeTruthy();
    expect(screen.getByTestId('make-offer').props.children).toBe('first:true');
    expect(mockHost).toBeNull();
  });

  it("offers no Make for a book with no ebook that isn't made from the narration", async () => {
    await act(async () => {
      render(
        <TextPanel
          target={TARGET}
          text={model({ map: null, book: { title: 'Alice' } as Book })}
          fill
        />,
      );
    });
    expect(screen.getByTestId('make-offer').props.children).toBe('first:false');
  });

  it('names a narration ebook to its reader frame and its Make again', async () => {
    const narration = {
      ...BOOK,
      ebook: { ...BOOK.ebook!, source: 'transcript' },
    } as Book;
    await mount(model({ book: narration }));
    expect(host().title).toBe('Alice, written from the narration');
    await act(async () => host().onReadalongState!({ state: 'none', unresolved: 3 }));
    expect(screen.getByTestId('make-offer').props.children).toBe('again:true:narration');
  });

  it('says a map on its way with a spinner, never the Make offer', async () => {
    await act(async () => {
      render(<TextPanel target={TARGET} text={model({ map: null, pending: true })} fill />);
    });
    expect(screen.getByTestId('companion-text-pending')).toBeTruthy();
    expect(screen.queryByTestId('make-offer')).toBeNull();
    expect(mockHost).toBeNull();
  });

  it('says why a stale map no longer fits, offering to make it again', async () => {
    const stale = { ...BOOK, readalong: { state: 'stale', reason: 'ebook_changed' } } as Book;
    await act(async () => {
      render(<TextPanel target={TARGET} text={model({ map: null, book: stale })} fill />);
    });
    expect(screen.getByText('The read-along is out of date')).toBeTruthy();
    expect(screen.getByText(/The ebook changed since it was made/)).toBeTruthy();
    expect(screen.getByTestId('make-offer').props.children).toBe('again:true');
  });

  it('opens its own reader for another book playing under the open tab', async () => {
    let view!: Awaited<ReturnType<typeof render>>;
    await act(async () => {
      view = await render(<TextPanel target={TARGET} text={model()} fill />);
    });
    await shows();
    const other = { ...TARGET, path: 'B/Book' };
    await act(async () => {
      view.rerender(
        <TextPanel target={other} text={model({ ebookSelectionKey: 'B/Book' })} fill />,
      );
    });
    // A reader document says `ready` once: the next book gets a new one, from its start.
    expect(mockMounts).toBe(2);
    expect(host().path).toBe('B/Book');
    expect(screen.queryByLabelText('Next page')).toBeNull();
  });

  it("judges a map made again afresh: the last one's none does not outlast it", async () => {
    let view!: Awaited<ReturnType<typeof render>>;
    await act(async () => {
      view = await render(<TextPanel target={TARGET} text={model()} fill />);
    });
    await act(async () => host().onReadalongState!({ state: 'none', unresolved: 3 }));
    expect(screen.getByText("The text can't follow this narration")).toBeTruthy();
    const remade = { sections: [{ ...MAP.sections[0] }] };
    await act(async () => {
      view.rerender(<TextPanel target={TARGET} text={model({ map: remade })} fill />);
    });
    expect(screen.queryByText("The text can't follow this narration")).toBeNull();
    expect(host().readalongMap).toBe(remade);
    expect(mockMounts).toBe(2);
  });

  it("says the book's server is not connected instead of opening it", async () => {
    mockApi = null;
    await act(async () => {
      render(<TextPanel target={TARGET} text={model()} fill />);
    });
    expect(screen.getByText("This book's server isn't connected")).toBeTruthy();
    expect(mockHost).toBeNull();
  });
});
