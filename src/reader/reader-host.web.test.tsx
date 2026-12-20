/**
 * @jest-environment ./src/testing/jsdom-environment.js
 */

import { render, waitFor } from '@testing-library/react-native';
import { act, type ReactNode } from 'react';

import type { ApiClient } from '@/api/client';

import { ebookSha256 } from './ebook-identity';
import type { OpenedEbook } from './ebook-identity';
import { READER_START_MS, type ReaderReadalongProps, ReaderStartError } from './reader-host-types';
import { READER_URL, ReaderHost } from './reader-host.web';

// A book's download (the store and the web engine have their own tests): the host reads
// the EPUB from it when it holds one.
const mockDownloaded = jest.fn((_ref: unknown): unknown => undefined);
const mockReadFile = jest.fn(async (_uri: string): Promise<ArrayBuffer | null> => null);
jest.mock('@/downloads/store', () => ({
  downloadedEntryOf: (ref: unknown) => mockDownloaded(ref),
}));
jest.mock('@/downloads/engine', () => ({
  engine: { readFile: (uri: string) => mockReadFile(uri) },
}));

// The web host's own seams (jest runs the native platform, so the web file is imported
// directly): the sandboxed frame, the book fetched by the host, a failed fetch reported;
// then, in a real page, what passes between the host and its frame.

const theme = { scheme: 'light', background: '#ffffff', foreground: '#111111' } as const;

function mount(api: Partial<ApiClient>, onLoadError = jest.fn()) {
  return render(
    <ReaderHost
      api={api as ApiClient}
      connectionId="c1"
      ebookSize={4}
      libraryId={1}
      path="A/Book"
      name="Book"
      theme={theme}
      fontScale={1}
      title="Reader"
      onMessage={jest.fn()}
      onLoadError={onLoadError}
    />,
  );
}

describe('ReaderHost (web)', () => {
  it('frames the reader document sandboxed, same-origin, with no referrer', async () => {
    const api = { ebook: jest.fn(() => new Promise<ArrayBuffer>(() => {})) };
    const view = await mount(api);
    const frame = view.toJSON() as { type: string; props: Record<string, unknown> };
    expect(frame.type).toBe('iframe');
    expect(frame.props.src).toBe(READER_URL);
    expect(READER_URL).toMatch(/\/reader\.html$/);
    expect(frame.props.sandbox).toBe('allow-scripts allow-same-origin');
    expect(frame.props.referrerPolicy).toBe('no-referrer');
    expect(api.ebook).toHaveBeenCalledWith(1, 'A/Book', expect.any(AbortSignal));
  });

  it("reads a downloaded book's EPUB from its download, fetching nothing", async () => {
    const saved = new ArrayBuffer(8);
    mockDownloaded.mockReturnValueOnce({ manifest: { ebookUri: 'https://h/web/_offline/b' } });
    mockReadFile.mockResolvedValueOnce(saved);
    const host = await mountInPage();
    const posted = host.posted;
    await host.say({ type: 'ready' });
    expect(mockDownloaded).toHaveBeenCalledWith({
      connectionId: 'c1',
      libraryId: 1,
      path: 'A/Book',
    });
    expect(mockReadFile).toHaveBeenCalledWith('https://h/web/_offline/b');
    expect(host.ebook).not.toHaveBeenCalled();
    expect((posted.mock.calls[0]?.[0] as { book: ArrayBuffer }).book).toBe(saved);
    await host.unmount();
  });

  it('fetches the book when its download holds no EPUB (or it cannot be read)', async () => {
    mockDownloaded.mockReturnValueOnce({ manifest: { ebookUri: 'https://h/web/_offline/b' } });
    mockReadFile.mockRejectedValueOnce(new Error('cache gone'));
    const host = await mountInPage();
    await host.say({ type: 'ready' });
    expect(host.ebook).toHaveBeenCalledTimes(1);
    expect(host.types()).toEqual(['open']);
    await host.unmount();
  });

  it('reports a book it could not fetch', async () => {
    const failure = new Error('404');
    const onLoadError = jest.fn();
    await mount({ ebook: jest.fn(() => Promise.reject(failure)) }, onLoadError);
    await waitFor(() => expect(onLoadError).toHaveBeenCalledWith(failure));
  });
});

// The app has no react-dom types (@types/react-dom is not a dependency): the two calls used.
const { createRoot } = jest.requireActual<{
  createRoot: (container: Element) => { render(children: ReactNode): void; unmount(): void };
}>('react-dom/client');

/** The host in a real page (react-dom): its frame has a window, so the reader's messages can
 * come from it and what the host posts to it can be watched. */
async function mountInPage({
  ebook = jest.fn(async () => new ArrayBuffer(4)),
  onMessage = jest.fn(),
  onLoadError = jest.fn(),
  onReopen = jest.fn(),
  onEbook,
  readalong = {},
  placeKnown,
}: {
  ebook?: jest.Mock;
  onMessage?: jest.Mock;
  onLoadError?: jest.Mock;
  onReopen?: jest.Mock;
  onEbook?: (ebook: OpenedEbook) => void;
  readalong?: ReaderReadalongProps;
  placeKnown?: boolean;
} = {}) {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const draw = (known: boolean | undefined, along = readalong) =>
    root.render(
      <ReaderHost
        api={{ ebook } as unknown as ApiClient}
        connectionId="c1"
        ebookSize={4}
        libraryId={1}
        path="A/Book"
        name="Book"
        theme={theme}
        fontScale={1}
        title="Reader"
        onMessage={onMessage}
        onLoadError={onLoadError}
        onReopen={onReopen}
        onEbook={onEbook}
        placeKnown={known}
        at={{ cfi: 'epubcfi(/6/2!/4/2)' }}
        {...along}
      />,
    );
  await act(async () => {
    draw(placeKnown);
  });
  /** The screen now knows where the book opens. */
  const placeFound = () =>
    act(async () => {
      draw(true);
    });
  /** The screen renders the host with other read-along props (a map that came). */
  const follow = (along: ReaderReadalongProps) =>
    act(async () => {
      draw(placeKnown, along);
    });
  const reader = container.querySelector('iframe')!.contentWindow!;
  const posted = jest.spyOn(reader, 'postMessage').mockImplementation(() => {});
  const say = (data: unknown, source: Window = reader) =>
    act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', { data, origin: window.location.origin, source }),
      );
    });
  const types = () => posted.mock.calls.map(([m]) => (m as { type: string }).type);
  const unmount = () =>
    act(async () => {
      root.unmount();
      container.remove();
    });
  return {
    ebook,
    onMessage,
    onLoadError,
    onReopen,
    say,
    types,
    unmount,
    posted,
    placeFound,
    follow,
  };
}

// jsdom's Blob has no `arrayBuffer()` (every browser the player runs in does).
Blob.prototype.arrayBuffer ??= function arrayBuffer(this: Blob) {
  return new Promise<ArrayBuffer>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.readAsArrayBuffer(this);
  });
};

describe('ReaderHost (web) in a page', () => {
  it.each([true, false])(
    'withholds the map on reload and preserves following=%s',
    async (following) => {
      const book = new Uint8Array([1, 2, 3, 4]).buffer;
      let fetched!: (book: ArrayBuffer) => void;
      const ebook = jest
        .fn()
        .mockResolvedValueOnce(book)
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              fetched = resolve;
            }),
        );
      const host = await mountInPage({
        ebook,
        onEbook: jest.fn(),
        readalong: {
          readalongMap: { sections: [] },
          readalongEbookSha256: await ebookSha256(book),
          followNarration: !following,
        },
      });
      const maps = () =>
        host.posted.mock.calls.filter(
          ([message]) =>
            (message as { type: string; map?: unknown }).type === 'readalong' &&
            (message as { map?: unknown }).map !== null,
        );
      await host.say({ type: 'ready' });
      expect(maps()).toHaveLength(1);
      await host.say({ type: 'following', value: following });
      const reloadedAt = host.posted.mock.calls.length;
      await host.say({ type: 'ready' });
      expect(maps()).toHaveLength(1);
      // No null map either: the document would answer `readalong: none`, which a Text tab
      // takes for a map naming nothing in this ebook.
      expect(
        host.posted.mock.calls
          .slice(reloadedAt)
          .some(([message]) => (message as { type: string }).type === 'readalong'),
      ).toBe(false);
      const before = host.posted.mock.calls.length;
      await act(async () => fetched(book));
      expect(maps()).toHaveLength(2);
      expect(
        host.posted.mock.calls
          .slice(before)
          .some(([message]) => (message as { type: string }).type === 'follow'),
      ).toBe(following);
      await host.unmount();
    },
  );

  it('identifies the server fallback bytes and withholds the old download map', async () => {
    const book = new Uint8Array([1, 2, 3, 4]).buffer;
    mockDownloaded.mockReturnValueOnce({ manifest: { ebookUri: 'https://h/web/_offline/b' } });
    mockReadFile.mockRejectedValueOnce(new Error('cache gone'));
    const onEbook = jest.fn();
    const host = await mountInPage({
      ebook: jest.fn(async () => book),
      onEbook,
      readalong: { readalongMap: { sections: [] }, readalongEbookSha256: 'sha-old' },
    });
    await host.say({ type: 'ready' });
    expect(onEbook).toHaveBeenCalledWith({
      source: 'server',
      size: 4,
      sha256: await ebookSha256(book),
    });
    expect(host.types()).toEqual(['open']);
    await host.unmount();
  });

  describe('a book no map could apply to (fe#234)', () => {
    const map = { sections: [] };
    /** A second file of the same size: another edition. */
    const other = () => new Uint8Array([9, 9, 9, 9]).buffer;

    it('opens unidentified, and is named only once a map comes, by the bytes it opened', async () => {
      const book = new Uint8Array([1, 2, 3, 4]).buffer;
      const sha256 = await ebookSha256(book);
      const onEbook = jest.fn();
      const host = await mountInPage({
        ebook: jest.fn(async () => book),
        onEbook,
        readalong: { readalongPossible: false },
      });
      await host.say({ type: 'ready' });
      expect(host.types()).toEqual(['open']);
      expect(onEbook).not.toHaveBeenCalled();
      // The bytes went to the reader with the open (a real transfer empties them here).
      new Uint8Array(book).fill(0);
      await host.follow({ readalongMap: map, readalongEbookSha256: sha256 });
      await waitFor(() => expect(onEbook).toHaveBeenCalled());
      expect(onEbook).toHaveBeenCalledWith({ source: 'server', size: 4, sha256 });
      await waitFor(() => expect(host.types()).toContain('readalong'));
      expect(host.posted.mock.calls.map(([m]) => m)).not.toContainEqual({
        type: 'readalong',
        map: null,
      });
      expect(host.ebook).toHaveBeenCalledTimes(1);
      await host.unmount();
    });

    it('is named when a map turns possible, and gets no map of another ebook', async () => {
      const onEbook = jest.fn();
      const host = await mountInPage({ onEbook, readalong: { readalongPossible: false } });
      await host.say({ type: 'ready' });
      await host.follow({ readalongPossible: true });
      await waitFor(() => expect(onEbook).toHaveBeenCalledTimes(1));
      await host.follow({
        readalongPossible: true,
        readalongMap: map,
        readalongEbookSha256: await ebookSha256(other()),
      });
      expect(host.types()).toEqual(['open']);
      await host.unmount();
    });

    it('names the file of the reloaded document, not the one before it', async () => {
      const onEbook = jest.fn();
      let fetched!: (book: ArrayBuffer) => void;
      const ebook = jest
        .fn()
        .mockResolvedValueOnce(new ArrayBuffer(4))
        .mockImplementationOnce(() => new Promise((resolve) => (fetched = resolve)));
      const host = await mountInPage({ ebook, onEbook, readalong: { readalongPossible: false } });
      await host.say({ type: 'ready' });
      // Reloading, its file on the way again, as the map comes.
      await host.say({ type: 'ready' });
      const sha256 = await ebookSha256(other());
      await host.follow({ readalongMap: map, readalongEbookSha256: sha256 });
      expect(onEbook).not.toHaveBeenCalled();
      expect(host.types()).not.toContain('readalong');
      await act(async () => fetched(other()));
      await waitFor(() => expect(host.types()).toContain('readalong'));
      expect(onEbook).toHaveBeenCalledTimes(1);
      expect(onEbook).toHaveBeenCalledWith({ source: 'server', size: 4, sha256 });
      await host.unmount();
    });
  });

  it('drops the identity of a file a reload replaced while it was read', async () => {
    let digested!: () => void;
    const was = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    const digest = jest
      .fn(async () => new ArrayBuffer(32))
      .mockImplementationOnce(
        () => new Promise((resolve) => (digested = () => resolve(new ArrayBuffer(32)))),
      );
    Object.defineProperty(globalThis, 'crypto', {
      value: { subtle: { digest } },
      configurable: true,
    });
    const onEbook = jest.fn();
    let fetched!: (book: ArrayBuffer) => void;
    // The reader reloads only after an open, so the first file opens, then is read again.
    const ebook = jest
      .fn()
      .mockResolvedValueOnce(new ArrayBuffer(4))
      .mockImplementationOnce(() => new Promise((resolve) => (fetched = resolve)));
    const host = await mountInPage({
      ebook,
      onEbook,
      readalong: { readalongPossible: false },
    });
    try {
      await host.say({ type: 'ready' });
      const along = { readalongMap: { sections: [] }, readalongEbookSha256: '00'.repeat(32) };
      await host.follow(along);
      await waitFor(() => expect(digest).toHaveBeenCalledTimes(1));
      await host.say({ type: 'ready' });
      await act(async () => digested());
      expect(onEbook).not.toHaveBeenCalled();
      expect(host.types()).not.toContain('readalong');
      await act(async () => fetched(new ArrayBuffer(4)));
      await waitFor(() => expect(host.types()).toContain('readalong'));
      expect(onEbook).toHaveBeenCalledTimes(1);
    } finally {
      if (was) Object.defineProperty(globalThis, 'crypto', was);
      await host.unmount();
    }
  });

  it('opens the book once when it arrives before the reader is ready', async () => {
    const host = await mountInPage();
    await host.say({ type: 'ready' });
    expect(host.ebook).toHaveBeenCalledTimes(1);
    expect(host.types()).toEqual(['open']);
    await host.unmount();
  });

  it('fetches the book at once, and opens it only once where it opens is known (fe#164)', async () => {
    const host = await mountInPage({ placeKnown: false });
    await host.say({ type: 'ready' });
    expect(host.ebook).toHaveBeenCalledTimes(1);
    expect(host.types()).toEqual([]);
    await host.placeFound();
    expect(host.types()).toEqual(['open']);
    expect(host.posted.mock.calls[0]?.[0]).toMatchObject({ at: { cfi: 'epubcfi(/6/2!/4/2)' } });
    await host.unmount();
  });

  it('fetches the book again when the reader reloads after having it', async () => {
    const host = await mountInPage();
    await host.say({ type: 'ready' });
    await host.say({ type: 'ready' });
    expect(host.ebook).toHaveBeenCalledTimes(2);
    expect(host.types()).toEqual(['open', 'open']);
    await host.unmount();
  });

  it('tells the screen the reader is opening again when it reloads, not at its first ready', async () => {
    const host = await mountInPage();
    await host.say({ type: 'ready' });
    expect(host.onReopen).not.toHaveBeenCalled();
    await host.say({ type: 'ready' });
    expect(host.onReopen).toHaveBeenCalledTimes(1);
    await host.unmount();
  });

  it('hands the screen what the reader frame says, and nothing from elsewhere', async () => {
    const host = await mountInPage();
    await host.say({ type: 'escape' }, window);
    expect(host.onMessage).not.toHaveBeenCalled();
    await host.say({ type: 'escape' });
    expect(host.onMessage).toHaveBeenCalledWith({ type: 'escape' });
    await host.unmount();
  });

  it('reports a reader document that never starts, and not one that did', async () => {
    jest.useFakeTimers();
    try {
      const waiting = () => new Promise<ArrayBuffer>(() => {});
      const silent = await mountInPage({ ebook: jest.fn(waiting) });
      const started = await mountInPage({ ebook: jest.fn(waiting) });
      await started.say({ type: 'ready' });
      await act(async () => {
        jest.advanceTimersByTime(READER_START_MS);
      });
      expect(silent.onLoadError).toHaveBeenCalledWith(expect.any(ReaderStartError));
      expect(started.onLoadError).not.toHaveBeenCalled();
      await silent.unmount();
      await started.unmount();
    } finally {
      jest.useRealTimers();
    }
  });
});

// Read-along (Bridge Phase 3c) in the web host: the map goes whole (structured clone), after
// `ready`, to every document the frame loads; what the reader says goes to the callbacks.
describe('ReaderHost (web) read-along', () => {
  const map = {
    sections: [{ href: 'ch1.xhtml', spans: [{ cfi: 'epubcfi(/6/4!/4/2)', start: 1, end: 2 }] }],
  };

  it('sends the map, the place and follow once ready, and again to a reloaded frame', async () => {
    const onSeek = jest.fn();
    const onFollowing = jest.fn();
    const onReadalongState = jest.fn();
    const host = await mountInPage({
      readalong: {
        readalongMap: map,
        readalongPosition: () => ({ t: 3, rate: 1, playing: false }),
        followNarration: true,
        onSeek,
        onFollowing,
        onReadalongState,
      },
    });
    expect(host.posted).not.toHaveBeenCalled();
    await host.say({ type: 'ready' });
    const sent = () => host.posted.mock.calls.map(([m]) => m);
    expect(sent()).toContainEqual({ type: 'readalong', map });
    expect(sent()).toContainEqual({ type: 'position', t: 3, rate: 1, playing: false });
    expect(host.types().filter((t) => t !== 'open')).toEqual(['readalong', 'position', 'follow']);
    await host.say({ type: 'readalong', state: 'ok', unresolved: 0 });
    await host.say({ type: 'seek', t: 12.5 });
    await host.say({ type: 'following', value: false });
    expect(onReadalongState).toHaveBeenCalledWith({ state: 'ok', unresolved: 0 });
    expect(onSeek).toHaveBeenCalledWith(12.5);
    expect(onFollowing).toHaveBeenCalledWith(false);
    // None of them reach the screen's messages.
    expect(host.onMessage).not.toHaveBeenCalled();
    // A reloaded frame gets the map again; it had stopped following, so no follow.
    host.posted.mockClear();
    await host.say({ type: 'ready' });
    expect(host.types().filter((t) => t !== 'open')).toEqual(['readalong', 'position']);
    await host.unmount();
  });
});
