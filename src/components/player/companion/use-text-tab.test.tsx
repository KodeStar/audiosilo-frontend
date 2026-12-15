import { renderHook } from '@testing-library/react-native';

import type { Book } from '@/api/types';

// The book, the server's flags and the person (their hooks' own tests).
let mockBook: Partial<Book> | undefined;
let mockEbooks: boolean | undefined;
let mockServer: object | undefined;
// The read-along estimate (its hook's own tests cover the request): what it is asked with,
// and the answer it gives once asked.
let mockEstimate: object | undefined;
const mockEstimateAsked = jest.fn();
jest.mock('@/api/hooks', () => ({
  useBook: () => ({ data: mockBook }),
  useCapability: () => mockEbooks,
  useServerInfo: () => ({ data: mockServer }),
  useReadalongEstimate: (
    _lib: number,
    _path: string,
    _cid: string,
    { enabled }: { enabled: boolean },
  ) => {
    mockEstimateAsked(enabled);
    return { data: enabled ? mockEstimate : undefined };
  },
}));
let mockUser: object | undefined;
jest.mock('@/stores/session', () => ({
  useSession: (select: (s: unknown) => unknown) =>
    select({ connections: [{ id: 'c1', user: mockUser }] }),
}));
let mockSavedEbook: string | undefined;
jest.mock('@/downloads/store', () => ({ useDownloadedEbook: () => mockSavedEbook }));
// The map (`useBookReadalong`'s own tests decide where it comes from).
type MockMap = {
  map: object | null;
  pending: boolean;
  failure?: string | null;
  offline?: boolean;
  retry?: () => void;
};
let mockMap: MockMap = { map: null, pending: false };
const mockReadable = jest.fn();
jest.mock('@/reader/use-book-readalong', () => ({
  useBookReadalong: (_ref: unknown, _book: unknown, readable: boolean) => {
    mockReadable(readable);
    return { failure: null, offline: false, ...mockMap };
  },
}));

/* eslint-disable import/first */
import { useTextTab } from './use-text-tab';
/* eslint-enable import/first */

const TARGET = { connectionId: 'c1', libraryId: 1, path: 'A/Book' };
const MAP = { sections: [{ href: 'c1.xhtml', spans: [] }] };
const EBOOK = { path: 'A/Book/a.epub', size: 3 };
const LISTENER = { role: 'user' };
const ADMIN = { role: 'admin' };
const BRIDGE_SERVER = {
  capabilities: { bridge: true, readalong: true },
  bridge: { version: '0.5.0', features: ['readalong'] },
};

const tab = async () => (await renderHook(() => useTextTab(TARGET))).result.current;

describe('useTextTab', () => {
  beforeEach(() => {
    mockBook = { ebook: EBOOK, readalong: { state: 'ready', generated_at: 'g1' } };
    mockEbooks = true;
    mockServer = BRIDGE_SERVER;
    mockUser = LISTENER;
    mockSavedEbook = undefined;
    mockMap = { map: MAP, pending: false };
    mockReadable.mockClear();
    mockEstimate = undefined;
    mockEstimateAsked.mockClear();
  });

  it('is there for a listener once the map is in', async () => {
    expect(await tab()).toMatchObject({ shown: true, map: MAP });
  });

  it('is absent for a listener while the map is on its way, or with none', async () => {
    mockMap = { map: null, pending: true };
    expect((await tab()).shown).toBe(false);
    mockBook = { ebook: EBOOK };
    mockMap = { map: null, pending: false };
    expect((await tab()).shown).toBe(false);
  });

  it("keeps an admin's tab while the map is on its way (a job that just made it)", async () => {
    mockUser = ADMIN;
    mockMap = { map: null, pending: true };
    expect(await tab()).toMatchObject({ shown: true, map: null, pending: true });
  });

  it("keeps a listener's tab when the map failed to load, with its retry", async () => {
    const retry = jest.fn();
    mockMap = { map: null, pending: false, failure: 'retry', retry };
    expect(await tab()).toMatchObject({ shown: true, map: null, failure: 'retry', retry });
    // A refusal Try again can't mend keeps the tab too, saying why.
    mockMap = { map: null, pending: false, failure: 'denied' };
    expect(await tab()).toMatchObject({ shown: true, failure: 'denied' });
  });

  it('shows an admin no tab while the map waits for the connection (fe#192)', async () => {
    mockUser = ADMIN;
    mockMap = { map: null, pending: false, offline: true };
    expect((await tab()).shown).toBe(false);
  });

  it('is absent for a listener when the map is stale, and offers an admin Make', async () => {
    mockBook = { ebook: EBOOK, readalong: { state: 'stale', reason: 'audio_changed' } };
    mockMap = { map: null, pending: false };
    expect((await tab()).shown).toBe(false);
    mockUser = ADMIN;
    expect(await tab()).toMatchObject({ shown: true, map: null });
  });

  it('offers no Make where the Bridge cannot make maps, nor for a book without an ebook', async () => {
    mockUser = ADMIN;
    mockMap = { map: null, pending: false };
    mockServer = { capabilities: { bridge: true, readalong: true }, bridge: { features: [] } };
    expect((await tab()).shown).toBe(false);
    mockServer = BRIDGE_SERVER;
    mockBook = { readalong: undefined };
    expect((await tab()).shown).toBe(false);
  });

  it('reads offline from a download holding the EPUB, the capability unknown', async () => {
    mockEbooks = undefined;
    mockSavedEbook = 'file:///d/book.epub';
    expect((await tab()).shown).toBe(true);
    expect(mockReadable).toHaveBeenLastCalledWith(true);
    // Without the EPUB on the device, nothing reads offline.
    mockSavedEbook = undefined;
    await tab();
    expect(mockReadable).toHaveBeenLastCalledWith(false);
  });

  describe('a book with no ebook (Phase 3d)', () => {
    const NARRATION_SERVER = {
      capabilities: { bridge: true, readalong: true },
      bridge: { version: '0.9.0', features: ['readalong', 'readalong_narration'] },
    };
    beforeEach(() => {
      mockBook = { title: 'Book' };
      mockMap = { map: null, pending: false };
      mockServer = NARRATION_SERVER;
      mockUser = ADMIN;
      mockEstimate = { from_narration: true };
    });

    it("shows an admin's tab once the estimate says it is made from the narration", async () => {
      expect(await tab()).toMatchObject({ shown: true, map: null, fromNarration: true });
      expect(mockEstimateAsked).toHaveBeenLastCalledWith(true);
    });

    it('shows no tab before the estimate answers, nor when its library is switched off', async () => {
      mockEstimate = undefined;
      expect(await tab()).toMatchObject({ shown: false, fromNarration: false });
      mockEstimate = { from_narration: false };
      expect(await tab()).toMatchObject({ shown: false, fromNarration: false });
      // An older server's estimate has no field.
      mockEstimate = {};
      expect((await tab()).shown).toBe(false);
    });

    it.each([
      ['a listener', () => (mockUser = LISTENER)],
      ['a Bridge without the feature', () => (mockServer = BRIDGE_SERVER)],
      ['a book with an ebook', () => (mockBook = { title: 'Book', ebook: EBOOK })],
      ['a book not loaded yet', () => (mockBook = undefined)],
      // A podcast library refuses the estimate (409 `not_book_library`).
      [
        'a podcast episode',
        () => (mockBook = { title: 'Episode', episode: {} as Book['episode'] }),
      ],
    ])('never asks the estimate for %s', async (_, set) => {
      set();
      expect((await tab()).fromNarration).toBe(false);
      expect(mockEstimateAsked).not.toHaveBeenCalledWith(true);
    });
  });
});
