import { act, renderHook } from '@testing-library/react-native';

import type { TFunction } from 'i18next';

import type { User } from '@/api/types';

const mockSendPair = jest.fn();
const mockSendBook = jest.fn();
const mockRead = jest.fn();
const mockItem = jest.fn();
let mockKind = 'apple';
let mockListener: ((s: unknown) => void) | null = null;
jest.mock('./link', () => ({
  watchLink: {
    supported: true,
    get kind() {
      return mockKind;
    },
    read: () => mockRead(),
    subscribe: (l: (s: unknown) => void) => {
      mockListener = l;
    },
    sendPair: (m: unknown) => mockSendPair(m),
    sendBook: (m: unknown) => mockSendBook(m),
  },
}));
jest.mock('@/lib/device', () => ({ getDeviceName: () => 'iPhone' }));
const mockToast = jest.fn();
jest.mock('@/components/ui/toast', () => ({
  toast: (o: unknown) => mockToast(o),
  dismissToast: jest.fn(),
}));
let mockRenditions: string[] | undefined = ['watch'];
jest.mock('@/api/hooks', () => ({
  useServerInfo: () => ({ data: { renditions: mockRenditions } }),
}));
const mockPair = jest.fn();
jest.mock('@/api/provider', () => ({ useOptionalApi: () => ({ pair: mockPair, item: mockItem }) }));
let mockUser: Partial<User> = { id: 7, username: 'ada' };
function mockSessionState() {
  return {
    connections: [
      {
        id: 'srv.7',
        serverId: 'srv',
        name: 'Hearthside',
        serverUrl: 'https://books.example',
        user: mockUser,
      },
    ],
  };
}
jest.mock('@/stores/session', () => ({
  useSession: Object.assign((select: (s: unknown) => unknown) => select(mockSessionState()), {
    getState: mockSessionState,
    subscribe: () => () => {},
  }),
  onConnectionRemoved: () => () => {},
}));
const mockAsk = jest.fn();
jest.mock('./watch-quality-dialog', () => ({
  askWatchQuality: (title: string, offer: unknown) => mockAsk(title, offer),
}));
const mockOpenDownloads = jest.fn();
jest.mock('@/lib/open', () => ({ openDownloads: (c: string) => mockOpenDownloads(c) }));

/* eslint-disable import/first */
import { BOOK_CHECK_MS } from './original-quality';
import { WatchBusyError } from './send';
import { useSendToWatch, useWatchStatus, watchErrorText } from './use-watch';
import { NO_WATCH } from './watch-model';
import { useWatchStore } from './watch-store';
/* eslint-enable import/first */

const installed = { ...NO_WATCH, paired: true, installed: true };
const book = { rel_path: 'A/B', title: 'B', author: 'A' };

beforeEach(() => {
  mockRenditions = ['watch'];
  mockKind = 'apple';
  mockItem.mockReset();
  mockUser = { id: 7, username: 'ada' };
  mockRead.mockReset().mockResolvedValue(installed);
  mockPair.mockReset().mockResolvedValue({ base_url: 'https://b', pairing_token: 't' });
  mockSendPair.mockReset().mockResolvedValue(undefined);
  mockSendBook.mockReset().mockResolvedValue(undefined);
  mockToast.mockReset();
  mockAsk.mockReset();
  useWatchStore.setState({ status: installed, pairUntil: {} });
});

describe('useWatchStatus', () => {
  it('reads the watch once, then follows its events', async () => {
    const { result } = await renderHook(() => useWatchStatus());
    await act(async () => {});
    expect(mockRead).toHaveBeenCalledTimes(1);
    const next = { ...installed, installed: false };
    await act(async () => mockListener?.(next));
    expect(result.current).toEqual(next);
  });
});

describe('useSendToWatch', () => {
  const mount = () => renderHook(() => useSendToWatch('srv.7', 3));

  it('is offered for a paired watch with the app on a server that serves it', async () => {
    const { result } = await mount();
    expect(result.current).not.toBeNull();
  });

  it('is not offered on a server without the watch rendition', async () => {
    mockRenditions = [];
    const { result } = await mount();
    expect(result.current).toBeNull();
  });

  it('is not offered to a kid', async () => {
    mockUser = { id: 7, member_kind: 'kid' };
    const { result } = await mount();
    expect(result.current).toBeNull();
  });

  const aacBook = {
    ...book,
    rel_path: 'Book.m4b',
    codec: 'aac',
    size: 104857600,
    duration: 3600,
    is_folder: false,
  };
  const capable = {
    ...installed,
    state: {
      original_downloads: true as const,
      signed_in: true,
      server_id: 'srv',
      user_id: 7,
      books: [],
      unsent_events: 0,
      couldnt_sync: 0,
    },
  };
  function useCapableWatch() {
    mockRead.mockResolvedValue(capable);
    mockItem.mockResolvedValue(aacBook);
    useWatchStore.setState({ status: capable });
  }

  it.each(['Original quality', 'Watch copy', 'Cancel'])(
    'compares both sizes before %s',
    async (button) => {
      useCapableWatch();
      let answer!: (q: { original?: string } | null) => void;
      mockAsk.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      const { result } = await mount();
      await act(async () => result.current!(aacBook));
      expect(mockSendPair).not.toHaveBeenCalled();
      expect(mockSendBook).not.toHaveBeenCalled();
      const [title, offer] = mockAsk.mock.calls[0];
      expect(title).toBe('B');
      expect(offer).toMatchObject({ bytes: 104857600, renditionBytes: 22_000_000 });
      expect(offer.digest).toMatch(/^[a-f0-9]{64}$/);
      await act(async () =>
        answer(
          button === 'Cancel' ? null : button === 'Watch copy' ? {} : { original: offer.digest },
        ),
      );
      if (button === 'Cancel') {
        expect(mockSendBook).not.toHaveBeenCalled();
      } else {
        const sent = mockSendBook.mock.calls[0][0];
        expect(sent.v).toBe(1);
        if (button === 'Original quality') expect(sent.original_files_sha256).toBe(offer.digest);
        else expect(sent).not.toHaveProperty('original_files_sha256');
      }
    },
  );

  it('sends the watch copy without asking when the check runs out of time', async () => {
    jest.useFakeTimers();
    try {
      useCapableWatch();
      mockItem.mockReturnValue(new Promise(() => {}));
      const { result } = await mount();
      await act(async () => result.current!(aacBook));
      await act(async () => jest.advanceTimersByTime(BOOK_CHECK_MS));
      expect(mockAsk).not.toHaveBeenCalled();
      expect(mockSendBook).toHaveBeenCalledTimes(1);
      expect(mockSendBook.mock.calls[0][0]).not.toHaveProperty('original_files_sha256');
      // The checking toast is gone and the row takes a tap again.
      await act(async () => result.current!(aacBook));
      expect(mockItem).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('can send the watch copy while a slow file check is still running', async () => {
    jest.useFakeTimers();
    try {
      useCapableWatch();
      let finish!: (b: typeof aacBook) => void;
      mockItem.mockReturnValue(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      const { result } = await mount();
      await act(async () => result.current!(aacBook));
      await act(async () => jest.advanceTimersByTime(800));
      const wait = mockToast.mock.calls.at(-1)?.[0];
      expect(wait.action.label).toBe('Watch copy');
      await act(async () => wait.action.onPress());
      expect(mockSendBook).toHaveBeenCalledTimes(1);
      expect(mockSendBook.mock.calls[0][0]).not.toHaveProperty('original_files_sha256');
      // The lookup was stopped: the row takes a tap again while the first one never answered.
      await act(async () => result.current!(aacBook));
      expect(mockItem).toHaveBeenCalledTimes(2);
      // Only the second tap's lookup reaches the prompt.
      await act(async () => finish(aacBook));
      expect(mockAsk).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it.each(['older watch', 'Wear', 'already queued', 'lookup failed'])(
    'sends the rendition for %s',
    async (reason) => {
      if (reason !== 'older watch') useCapableWatch();
      if (reason === 'Wear') mockKind = 'wear';
      if (reason === 'already queued') {
        const status = {
          ...capable,
          state: {
            ...capable.state,
            books: [{ library_id: 3, path: aacBook.rel_path, title: 'B', state: 'ready' as const }],
          },
        };
        mockRead.mockResolvedValue(status);
        useWatchStore.setState({ status });
      }
      if (reason === 'lookup failed') mockItem.mockRejectedValue(new Error('offline'));
      const { result } = await mount();
      await act(async () => result.current!(aacBook));
      expect(mockItem).toHaveBeenCalledTimes(reason === 'lookup failed' ? 1 : 0);
      expect(mockSendBook.mock.calls[0][0]).not.toHaveProperty('original_files_sha256');
    },
  );

  it('says what may be left to do when it had to sign the watch in', async () => {
    const { result } = await mount();
    await act(async () => result.current!(book));
    expect(mockSendPair).toHaveBeenCalledTimes(1);
    expect(mockSendBook).toHaveBeenCalledTimes(1);
    // True whether the watch app is closed or open and already signing in: the phone can't tell yet.
    expect(mockToast).toHaveBeenCalledWith({
      title: 'Sent to your watch',
      description: "If AudioSilo isn't open on your watch, open it to finish signing in.",
      action: { label: 'Show', onPress: expect.any(Function) },
    });
  });

  it('names the book when the watch was signed in', async () => {
    const here = {
      ...installed,
      state: {
        signed_in: true,
        server_id: 'srv',
        user_id: 7,
        books: [],
        unsent_events: 0,
        couldnt_sync: 0,
      },
    };
    mockRead.mockResolvedValue(here);
    const { result } = await mount();
    await act(async () => result.current!(book));
    expect(mockSendPair).not.toHaveBeenCalled();
    expect(mockToast).toHaveBeenCalledWith({
      title: 'Sent to your watch',
      description: 'B',
      action: { label: 'Show', onPress: expect.any(Function) },
    });
    // The toast's link goes to this connection's section in Downloads.
    mockToast.mock.calls[0][0].action.onPress();
    expect(mockOpenDownloads).toHaveBeenCalledWith('srv.7');
  });

  it('says the watch was not reached when the link fails, not the server', async () => {
    mockSendBook.mockRejectedValue(new Error('ERR_NO_WATCH'));
    const { result } = await mount();
    await act(async () => result.current!(book));
    expect(mockToast).toHaveBeenCalledWith({
      title: "Couldn't reach your watch. Nothing was sent, so try again.",
    });
  });

  it('says whose sign-in holds the book, or another account when it has no name (fe#322)', async () => {
    const { result } = await mount();
    useWatchStore.setState({ pairUntil: { 'gone.3': Date.now() + 300_000 } });
    await act(async () => result.current!(book));
    expect(mockSendBook).not.toHaveBeenCalled();
    expect(mockToast).toHaveBeenCalledWith({
      title:
        'Your watch is being set up for another account. Send this book once it has signed in.',
    });
    const t = ((key: string, p?: object) => JSON.stringify([key, p])) as unknown as TFunction;
    const named = { user: 'bo', server: 'Hearthside' };
    expect(watchErrorText(new WatchBusyError(named), 'x', t)).toBe(
      JSON.stringify(['account.watch.settingUpFor', named]),
    );
  });

  it('says the server was not reached when the token could not be made', async () => {
    mockPair.mockRejectedValue(new Error('offline'));
    const { result } = await mount();
    await act(async () => result.current!(book));
    expect(mockSendBook).not.toHaveBeenCalled();
    expect(mockToast.mock.calls[0][0].title).toContain('Hearthside');
  });
});
