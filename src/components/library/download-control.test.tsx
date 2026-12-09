import { act, fireEvent, screen } from '@testing-library/react-native';

import { mountWithPortal } from '@/testing/render-overlay';

const mockRemove = jest.fn();
let mockControlsOverride: Record<string, unknown> = {};
// One download as the control's hooks read it: the state and actions
// (`useDownloadControls`), the progress numbers (`useDownloadProgress`, the entry).
const mockDownload = () => ({
  connectionId: 'c',
  supported: true,
  checked: true,
  needsTranscode: false,
  status: 'downloaded',
  failure: undefined,
  progress: 1,
  bytes: 52_428_800,
  totalBytes: 52_428_800,
  start: jest.fn(),
  cancel: jest.fn(),
  ...mockControlsOverride,
});
// How often the control itself rendered (once per `useDownloadControls` call), and a
// progress value a test moves the way the store's ticks do (`mockTick`).
let mockControlRenders = 0;
const mockTick: { value: number | undefined; listeners: Set<() => void> } = {
  value: undefined,
  listeners: new Set(),
};
jest.mock('@/downloads/use-download-controls', () => ({
  useDownloadControls: () => {
    mockControlRenders++;
    return mockDownload();
  },
}));
// The confirm reads the room it frees from the registry and removes through the store;
// the progress line reads the registry entry.
let mockElsewhere = false;
jest.mock('@/downloads/store', () => ({
  useDownloadEntry: () => mockDownload(),
  useDownloadBytes: () => {
    const { entryBytes } = jest.requireActual<typeof import('@/downloads/downloads-view')>(
      '@/downloads/downloads-view',
    );
    const d = mockDownload();
    return d ? entryBytes(d as Parameters<typeof entryBytes>[0]) : 0;
  },
  useDownloadElsewhere: () => mockElsewhere,
  useDownloadProgress: () => {
    const { useSyncExternalStore } = jest.requireActual<typeof import('react')>('react');
    const ticked = useSyncExternalStore(
      (l: () => void) => {
        mockTick.listeners.add(l);
        return () => mockTick.listeners.delete(l);
      },
      () => mockTick.value,
    );
    const d = mockDownload();
    return ticked === undefined ? d : { ...d, progress: ticked };
  },
  // An episode its server is still fetching: the percent there (null: unknown), else
  // undefined (`serverFetch`, fe#166).
  useDownloadServerFetch: () => {
    const d = mockDownload() as { serverFetch?: { percent: number | null } };
    return d.serverFetch ? d.serverFetch.percent : undefined;
  },
  useDownloads: { getState: () => ({ remove: mockRemove }) },
}));

/* eslint-disable import/first */
import type { Book } from '@/api/types';
import { noteSwRegistrationFailed } from '@/lib/sw-registration';

import { DownloadControl, DownloadProgress } from './download-control';
/* eslint-enable import/first */

const book = { title: 'Blood Rites' } as Book;

beforeEach(() => {
  mockRemove.mockReset();
  mockControlsOverride = {};
  mockControlRenders = 0;
  mockTick.value = undefined;
});

describe('DownloadControl', () => {
  // fe#166 (D1): a podcast episode downloads like a book.
  it('offers the download for a podcast episode', async () => {
    const start = jest.fn();
    mockControlsOverride = { status: undefined, progress: 0, start };
    const episode = { ...book, episode: { show_path: 'Show', downloaded: true } } as Book;
    await mountWithPortal(<DownloadControl libraryId={1} path="b" book={episode} />);
    await fireEvent.press(screen.getByRole('button', { name: 'Download for offline' }));
    expect(start).toHaveBeenCalledTimes(1);
  });

  // fe#166 (D2): an episode not on its server yet waits there first, and says so.
  it('says an episode is being got on its server, and cancels from it', async () => {
    const cancel = jest.fn();
    mockControlsOverride = {
      status: 'queued',
      progress: 0,
      serverFetch: { percent: 40 },
      cancel,
    };
    const episode = { ...book, episode: { show_path: 'Show', downloaded: false } } as Book;
    await mountWithPortal(<DownloadControl libraryId={1} path="b" book={episode} />);
    expect(screen.getByText('Getting it on your server · Cancel')).toBeTruthy();
    await fireEvent.press(
      screen.getByRole('button', { name: 'Getting it on your server · Cancel, Cancel download' }),
    );
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  // Removed from the menu its "Downloaded" button opens (with the size on this device).
  const pressRemove = async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Downloaded' }));
    expect(screen.getByText('50 MB on this device')).toBeTruthy();
    await fireEvent.press(screen.getByText('Remove download'));
  };

  it('asks before deleting a download, with its size', async () => {
    await mountWithPortal(<DownloadControl libraryId={1} path="b" book={book} />);
    await pressRemove();
    expect(mockRemove).not.toHaveBeenCalled();
    expect(screen.getByText('Remove this download?')).toBeTruthy();
    expect(screen.getByText(/Blood Rites will need a connection.*It frees 50 MB\./)).toBeTruthy();

    await fireEvent.press(screen.getByRole('button', { name: 'Cancel' }));
    expect(mockRemove).not.toHaveBeenCalled();

    await pressRemove();
    await fireEvent.press(screen.getByRole('button', { name: 'Remove' }));
    expect(mockRemove).toHaveBeenCalledTimes(1);
    expect(mockRemove).toHaveBeenCalledWith('c', 1, 'b');
  });

  // fe#197: the menu read the total the book listed, the confirm what the download holds.
  it("gives the menu and the confirm the same size when the download's bytes differ from its total", async () => {
    mockControlsOverride = { bytes: 62_914_560, totalBytes: 52_428_800 };
    await mountWithPortal(<DownloadControl libraryId={1} path="b" book={book} />);
    await fireEvent.press(screen.getByRole('button', { name: 'Downloaded' }));
    expect(screen.getByText('60 MB on this device')).toBeTruthy();
    await fireEvent.press(screen.getByText('Remove download'));
    expect(screen.getByText(/It frees 60 MB\./)).toBeTruthy();
  });

  it('shows the percent on the full control, and cancels from it', async () => {
    const cancel = jest.fn();
    mockControlsOverride = { status: 'downloading', progress: 0.52, cancel };
    await mountWithPortal(<DownloadControl libraryId={1} path="b" book={book} />);
    expect(screen.getByText('52% · Cancel')).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: '52% · Cancel, Cancel download' }));
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  // fe#196: a running download's ticks redraw the ring and its words, not the control
  // (its hooks, its menu and its confirm).
  it('redraws only the progress button as the download ticks', async () => {
    mockControlsOverride = { status: 'downloading', progress: 0.04 };
    await mountWithPortal(<DownloadControl libraryId={1} path="b" book={book} />);
    expect(screen.getByText('4% · Cancel')).toBeTruthy();
    const renders = mockControlRenders;
    for (const value of [0.3, 0.61, 0.95]) {
      await act(async () => {
        mockTick.value = value;
        mockTick.listeners.forEach((l) => l());
      });
    }
    expect(screen.getByText('95% · Cancel')).toBeTruthy();
    expect(mockControlRenders).toBe(renders);
  });

  // At 400 "100% · Cancel" pushed the hero's "..." onto a row of its own: a short
  // (stacked) row says only Cancel (the ring and the progress line carry the percent),
  // and the words give way rather than wrap.
  it('says only Cancel in a short row, the percent kept for screen readers', async () => {
    mockControlsOverride = { status: 'downloading', progress: 1 };
    await mountWithPortal(<DownloadControl libraryId={1} path="b" book={book} short />);
    expect(screen.queryByText('100% · Cancel')).toBeNull();
    const label = screen.getByText('Cancel');
    expect(label.props.numberOfLines).toBe(1);
    const button = screen.getByRole('button', { name: '100% · Cancel, Cancel download' });
    expect(String(button.props.className)).toMatch(/\bshrink\b/);
    expect(String(button.props.className)).not.toMatch(/shrink-0/);
  });

  it('keeps Downloaded and Download to one line that can give way', async () => {
    await mountWithPortal(<DownloadControl libraryId={1} path="b" book={book} short />);
    expect(screen.getByText('Downloaded').props.numberOfLines).toBe(1);
    mockControlsOverride = { status: undefined };
    await mountWithPortal(<DownloadControl libraryId={1} path="b" book={book} short />);
    expect(screen.getByText('Download').props.numberOfLines).toBe(1);
  });

  it('offers the download for offline, and a retry after a failure', async () => {
    const start = jest.fn();
    mockControlsOverride = { status: undefined, start };
    await mountWithPortal(<DownloadControl libraryId={1} path="b" book={book} />);
    await fireEvent.press(screen.getByRole('button', { name: 'Download for offline' }));
    expect(start).toHaveBeenCalledTimes(1);
    mockControlsOverride = {
      status: 'error',
      failure: { kind: 'interrupted', kept: 0 },
      start,
    };
    await mountWithPortal(<DownloadControl libraryId={1} path="b" book={book} />);
    expect(screen.getByRole('button', { name: 'Retry download' })).toBeTruthy();
    // Worded as the Downloads page words it, never the stored English.
    expect(
      screen.getByText('The app closed before it finished. Retry starts it again.'),
    ).toBeTruthy();
    expect(screen.queryByText('Interrupted')).toBeNull();
  });

  it('says why when this browser plays the book transcoded', async () => {
    mockControlsOverride = { supported: false, needsTranscode: true, status: undefined };
    await mountWithPortal(<DownloadControl libraryId={1} path="b" book={book} />);
    await fireEvent.press(screen.getByRole('button', { name: "Can't download in this browser" }));
    expect(screen.getByText(/This browser plays this book converted by the server/)).toBeTruthy();
  });

  // Edge QA: at 390 a plain-http origin's "Downloads unavailable" read "Downloads un...".
  it('wraps the unavailable words onto two lines in a short row, nothing else', async () => {
    mockControlsOverride = { supported: false, status: undefined, progress: 0 };
    await mountWithPortal(<DownloadControl libraryId={1} path="b" book={book} short />);
    expect(screen.getByText('Downloads unavailable').props.numberOfLines).toBe(2);
    await mountWithPortal(<DownloadControl libraryId={1} path="b" book={book} />);
    expect(screen.getByText('Downloads unavailable').props.numberOfLines).toBe(1);
    mockControlsOverride = { status: 'downloaded', progress: 1 };
    await mountWithPortal(<DownloadControl libraryId={1} path="b" book={book} short />);
    expect(screen.getByText('Downloaded').props.numberOfLines).toBe(1);
    mockControlsOverride = { status: undefined, progress: 0 };
    await mountWithPortal(<DownloadControl libraryId={1} path="b" book={book} short />);
    expect(screen.getByText('Download').props.numberOfLines).toBe(1);
  });

  // fe#600: the offer showed, then turned into "Downloads unavailable" with no reason.
  it('shows a blank placeholder, never the offer, until the offline check has settled', async () => {
    mockControlsOverride = { checked: false, status: undefined, progress: 0 };
    await mountWithPortal(<DownloadControl libraryId={1} path="b" book={book} />);
    expect(
      screen.getByTestId('download-control-pending', { includeHiddenElements: true }),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Download for offline' })).toBeNull();
    expect(screen.queryByText('Download for offline')).toBeNull();
  });

  it('says why downloads are off in a browser that refused the worker', async () => {
    const g = globalThis as Record<string, unknown>;
    const had = 'caches' in g;
    g.caches = {};
    noteSwRegistrationFailed();
    try {
      mockControlsOverride = { supported: false, status: undefined, progress: 0 };
      await mountWithPortal(<DownloadControl libraryId={1} path="b" book={book} />);
      expect(screen.queryByText(/private window/)).toBeNull();
      await fireEvent.press(screen.getByRole('button', { name: 'Downloads unavailable' }));
      expect(screen.getByText("Downloads aren't available here")).toBeTruthy();
      expect(
        screen.getByText(/This browser can't keep downloads, for example in a private window/),
      ).toBeTruthy();
    } finally {
      if (!had) delete g.caches;
    }
  });
});

describe('DownloadProgress', () => {
  it('says the percent and the bytes over an ink bar while downloading, nothing after', async () => {
    mockControlsOverride = { status: 'downloading', progress: 0.01, bytes: 524_288 };
    await mountWithPortal(<DownloadProgress libraryId={1} path="b" />);
    expect(screen.getByText(/^Downloading 1% · .+ \/ 50 MB$/)).toBeTruthy();
    // Ink, not pink (the hero's pink is the book's progress), and a started bar shows.
    expect(JSON.stringify(screen.toJSON())).toMatch(/bg-foreground\/60"[^}]*"width":"4%"/);
    mockControlsOverride = {};
    await mountWithPortal(<DownloadProgress libraryId={1} path="b" />);
    expect(screen.queryByText(/^Downloading/)).toBeNull();
  });

  it('says so when another tab of the browser is running it', async () => {
    mockControlsOverride = { status: 'downloading', progress: 0.01, bytes: 524_288 };
    mockElsewhere = true;
    try {
      await mountWithPortal(<DownloadProgress libraryId={1} path="b" />);
      expect(screen.getByText(/^Downloading 1% · .+ \/ 50 MB · In another tab$/)).toBeTruthy();
    } finally {
      mockElsewhere = false;
    }
  });

  it("says how far an episode's server has got it while it waits there", async () => {
    mockControlsOverride = { status: 'queued', progress: 0, serverFetch: { percent: 40 } };
    await mountWithPortal(<DownloadProgress libraryId={1} path="b" />);
    expect(screen.getByText(/^Getting it on your server 40%/)).toBeTruthy();
    mockControlsOverride = { status: 'queued', progress: 0, serverFetch: { percent: null } };
    await mountWithPortal(<DownloadProgress libraryId={1} path="b" />);
    expect(screen.getByText(/^Getting it on your server/)).toBeTruthy();
    expect(screen.queryByText(/%/)).toBeNull();
  });
});
