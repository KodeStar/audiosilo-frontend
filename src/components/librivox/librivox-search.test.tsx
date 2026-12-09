import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, screen, within } from '@testing-library/react-native';
import { View } from 'react-native';
import { create } from 'zustand';

import { ApiError } from '@/api/client';
import type { BridgeJob, Library, LibrivoxHit, LibrivoxWork } from '@/api/types';
import { librivoxHit, librivoxJob, librivoxRecording } from '@/testing/librivox-fixtures';
import { mountWithPortal } from '@/testing/render-overlay';

jest.mock('@/components/player/mini-player', () => ({ useMiniPlayerInset: () => 0 }));
// Whether the page is focused (false: left under another tab).
const mockFocused = create(() => ({ focused: true }));
jest.mock('expo-router', () => ({ useIsFocused: () => mockFocused((s) => s.focused) }));
jest.mock('@/api/provider', () => ({ useOptionalApi: () => null }));
const mockToast = jest.fn();
jest.mock('@/components/ui/toast', () => ({ toast: (o: unknown) => mockToast(o) }));
const mockOpenBook = jest.fn();
jest.mock('@/lib/open', () => ({
  useOpen: () => ({ openBook: (...a: unknown[]) => mockOpenBook(...a) }),
}));
const mockOpenUrl = jest.fn();
jest.mock('@/lib/support', () => ({ openExternalUrl: (u: string) => mockOpenUrl(u) }));

type ReadState<T> = {
  data?: T;
  dataUpdatedAt?: number;
  isError?: boolean;
  error?: unknown;
  isPending?: boolean;
  isPaused?: boolean;
};
// Undefined while the libraries load.
let mockLibraries: Library[] | undefined = [];
// The libraries read again (a cached list kept meanwhile).
let mockLibrariesFetching = false;
// The libraries' read failed (with `mockLibraries` undefined: none kept).
let mockLibrariesError = false;
const mockLibrariesRefetch = jest.fn();
let mockSearch: ReadState<{ results: LibrivoxHit[] }> = {};
const mockAsked: string[] = [];
const mockSearchRefetch = jest.fn();
let mockWork: ReadState<LibrivoxWork> = {};
const mockWorkAsked: (string | null)[] = [];
let mockJobs: Record<number, ReadState<BridgeJob>> = {};
// The `active` each job was read with (the row never polls: the watcher does).
const mockJobActive = new Map<number, boolean[]>();
// The `shown` each job was last read with (false: the row's page hidden).
const mockJobShown = new Map<number, boolean>();
// Moved on to have each job's row read `mockJobs` again (a poll's or a refetch's answer).
const mockJobsRead = create(() => ({ n: 0 }));
const mockAdd = jest.fn();
const mockCancel = jest.fn();
const mockInvalidateLists = jest.fn();
jest.mock('@/api/hooks', () => {
  const { CapabilityError } = jest.requireActual('@/api/hooks');
  return {
    CapabilityError,
    qk: { librivoxWorks: (cid: string) => ['librivoxWork', cid] },
    useLibrariesOf: () => ({
      data: mockLibraries,
      isFetching: mockLibrariesFetching,
      isError: mockLibrariesError,
      refetch: mockLibrariesRefetch,
    }),
    useLibrivoxSearch: (q: string) => {
      mockAsked.push(q);
      return q
        ? {
            isPending: false,
            isFetching: false,
            isError: false,
            refetch: mockSearchRefetch,
            ...mockSearch,
          }
        : { isPending: true, isFetching: false, isError: false, refetch: mockSearchRefetch };
    },
    useLibrivoxWork: (id: string | null) => {
      mockWorkAsked.push(id);
      return { refetch: jest.fn(), isError: false, ...mockWork };
    },
    useLibrivoxJob: (id: number | undefined, active: boolean, _cid?: string, shown = true) => {
      mockJobsRead((s) => s.n);
      if (id === undefined) return {};
      mockJobActive.set(id, [...new Set([...(mockJobActive.get(id) ?? []), active])]);
      mockJobShown.set(id, shown);
      return mockJobs[id] ?? { isPending: true };
    },
    useAddLibrivox: () => ({ mutateAsync: mockAdd, isPending: false }),
    useCancelBridgeJob: () => ({ mutate: mockCancel, isPending: false }),
    invalidateLibraryLists: (...a: unknown[]) => mockInvalidateLists(...a),
  };
});

/* eslint-disable import/first */
import { useLibrivoxWatches } from './fetch-watcher';
import { LibrivoxSearch } from './librivox-search';
/* eslint-enable import/first */

const library = (id: number, name: string, kind?: string): Library => ({
  id,
  name,
  kind,
  default_view: 'computed',
  sort_order: id,
});

const work = (over: Partial<LibrivoxWork['recordings'][number]> = {}): LibrivoxWork => ({
  work: {
    id: 'johnny-crows-garden',
    title: "Johnny Crow's Garden",
    authors: [{ id: 'b', name: 'L. Leslie Brooke' }],
    language: 'en',
  },
  recordings: [librivoxRecording(over)],
});

async function mount(libraryId = 3, bridgeAway = false) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  await mountWithPortal(
    <QueryClientProvider client={qc}>
      <LibrivoxSearch
        connectionId="c1"
        libraryId={libraryId}
        header={<View testID="header" />}
        bridgeAway={bridgeAway}
      />
    </QueryClientProvider>,
  );
  return qc;
}

async function search(text: string) {
  await fireEvent.changeText(screen.getByTestId('librivox-search-input'), text);
  await fireEvent.press(screen.getByTestId('librivox-search-submit'));
}

/** Press the recording's Add, then Add in the confirm it opens (server#667). */
async function addAndConfirm() {
  await fireEvent.press(await screen.findByTestId('librivox-add'));
  await fireEvent.press(screen.getByText('Add'));
}

/** Search, then open the first result's recordings. */
async function openWork() {
  await search('crow');
  await fireEvent.press(screen.getByTestId('librivox-hit'));
}

beforeEach(() => {
  mockLibraries = [library(3, 'Books')];
  mockLibrariesFetching = false;
  mockLibrariesError = false;
  mockSearch = { data: { results: [librivoxHit()] } };
  mockAsked.length = 0;
  mockWorkAsked.length = 0;
  mockSearchRefetch.mockReset();
  mockWork = { data: work() };
  mockJobs = {};
  mockJobActive.clear();
  mockJobShown.clear();
  mockFocused.setState({ focused: true });
  useLibrivoxWatches.setState({ watches: [] });
  mockAdd.mockReset();
  mockCancel.mockReset();
  mockToast.mockReset();
  mockOpenBook.mockReset();
  mockOpenUrl.mockReset();
  mockInvalidateLists.mockReset();
});

describe('LibrivoxSearch', () => {
  it('searches only when submitted, and lists the works found', async () => {
    await mount();
    await fireEvent.changeText(screen.getByTestId('librivox-search-input'), 'crow');
    expect(mockAsked.at(-1)).toBe('');
    await fireEvent.press(screen.getByTestId('librivox-search-submit'));
    expect(mockAsked.at(-1)).toBe('crow');
    expect(screen.getByText("Johnny Crow's Garden")).toBeTruthy();
    // server#676: the language by name, and no bare date.
    expect(screen.getByText('L. Leslie Brooke · English')).toBeTruthy();
    expect(screen.queryByText(/2006/)).toBeNull();
    expect(screen.getByTestId('header')).toBeTruthy();
  });

  it("lists the works in the app's language first, each group in the server's order", async () => {
    const hit = (id: string, language: string) => ({
      ...librivoxHit(),
      work_id: id,
      title: id,
      language,
    });
    mockSearch = {
      data: {
        results: [hit('de-1', 'de'), hit('en-1', 'en'), hit('fr-1', 'fr'), hit('en-2', 'en')],
      },
    };
    await mount();
    await search('crow');
    expect(
      screen
        .getAllByTestId('librivox-hit')
        .map((h) => within(h).getAllByText(/-\d/)[0].props.children),
    ).toEqual(['en-1', 'en-2', 'de-1', 'fr-1']);
  });

  it('says when nothing matches', async () => {
    mockSearch = { data: { results: [] } };
    await mount();
    await search('zzz');
    expect(screen.getByText('Nothing found')).toBeTruthy();
  });

  it('words a failed search and asks again on Search again', async () => {
    mockSearch = { isError: true, error: new ApiError(404, 'off', 'metadata_off') };
    await mount();
    await search('crow');
    expect(screen.getByText('Community metadata is off on this server.')).toBeTruthy();
    await fireEvent.press(screen.getByText('Search again'));
    expect(mockSearchRefetch).toHaveBeenCalled();
  });

  it('keeps the results, and the work open under them, when reading the search again fails', async () => {
    mockSearch = { data: { results: [librivoxHit()] }, isError: true, error: new Error('down') };
    await mount();
    await openWork();
    expect(screen.queryByTestId('librivox-search-error')).toBeNull();
    expect(screen.getByTestId('librivox-hit')).toBeTruthy();
    expect(screen.getByTestId('librivox-recording')).toBeTruthy();
  });

  it('says it is offline, not a spinner, while a search waits for the network', async () => {
    mockSearch = { isPending: true, isPaused: true };
    await mount();
    await search('crow');
    expect(screen.getByText("You're offline")).toBeTruthy();
    expect(screen.queryByLabelText('Searching LibriVox')).toBeNull();
  });

  it("says it is offline, not a spinner, while a work's recordings wait for the network", async () => {
    mockWork = { isPending: true, isPaused: true };
    await mount();
    await openWork();
    expect(screen.getByText("You're offline")).toBeTruthy();
    expect(screen.queryByLabelText('Loading recordings')).toBeNull();
  });

  it("opens a work's recordings under it, with the reader, facts and LibriVox page", async () => {
    await mount();
    await openWork();
    expect(mockWorkAsked).toContain('johnny-crows-garden');
    expect(screen.getByText('Read by Kara Shallenberg')).toBeTruthy();
    expect(screen.getByText(/3 sections · Project 192/)).toBeTruthy();
    await fireEvent.press(screen.getByText('LibriVox page'));
    expect(mockOpenUrl).toHaveBeenCalledWith(
      'https://librivox.org/johnny-crows-garden-by-l-leslie-brooke/',
    );
  });

  it('adds to the one books library, then follows the queued job', async () => {
    mockAdd.mockResolvedValue({ job: librivoxJob({ state: 'queued' }) });
    mockJobs = {
      41: { data: librivoxJob({ progress: { step: 'download', done: 2, total: 3 } }) },
    };
    await mount();
    await openWork();
    await fireEvent.press(await screen.findByText('Add to Books'));
    // server#667: nothing is queued until the confirm, which names the library and the size.
    expect(mockAdd).not.toHaveBeenCalled();
    expect(screen.getByText('Add this recording to Books?')).toBeTruthy();
    expect(
      screen.getByText(
        // The matcher folds the line break into a space.
        '12m · 3 sections The Bridge downloads it from archive.org into a new book folder in Books.',
      ),
    ).toBeTruthy();
    await fireEvent.press(screen.getByText('Add'));
    expect(mockAdd).toHaveBeenCalledTimes(1);
    expect(mockAdd).toHaveBeenCalledWith({ libraryId: 3, librivoxId: 192 });
    expect(await screen.findByText('Adding')).toBeTruthy();
    expect(screen.getByText('Downloading · 2 of 3')).toBeTruthy();
    expect(screen.queryByTestId('librivox-add')).toBeNull();
    await fireEvent.press(screen.getByTestId('librivox-cancel'));
    expect(mockCancel).toHaveBeenCalledWith(expect.objectContaining({ id: 41 }), expect.anything());
  });

  it('queues nothing when the confirm is cancelled', async () => {
    await mount();
    await openWork();
    await fireEvent.press(await screen.findByTestId('librivox-add'));
    await fireEvent.press(screen.getByText('Cancel'));
    expect(screen.queryByText('Add this recording to Books?')).toBeNull();
    expect(mockAdd).not.toHaveBeenCalled();
  });

  it("toasts a refused Add in the app's words", async () => {
    mockAdd.mockRejectedValue(new ApiError(409, 'English', 'in_library'));
    await mount();
    await openWork();
    await addAndConfirm();
    expect(mockToast).toHaveBeenCalledWith({ title: 'That recording is already in a library.' });
  });

  it('shows a recording on this server as in your library, with Open', async () => {
    mockWork = { data: work({ in_library: [{ library_id: 3, path: 'Brooke/Johnny' }] }) };
    await mount();
    await openWork();
    expect(screen.getByText('In your library')).toBeTruthy();
    expect(screen.queryByTestId('librivox-add')).toBeNull();
    await fireEvent.press(screen.getByText('Open'));
    expect(mockOpenBook).toHaveBeenCalledWith('c1', 3, 'Brooke/Johnny');
  });

  it("follows the work's open job, and says why a failed one stopped, with Add again", async () => {
    mockWork = { data: work({ job: { id: 41, state: 'running' } }) };
    mockJobs = {
      41: { data: librivoxJob({ state: 'failed', result: { code: 'exists' }, error: 'exists' }) },
    };
    await mount();
    await openWork();
    expect(screen.getByText("Couldn't add it")).toBeTruthy();
    expect(screen.getByText('A book is already at that place in the library.')).toBeTruthy();
    expect(await screen.findByText('Add to Books')).toBeTruthy();
    expect(screen.queryByTestId('librivox-cancel')).toBeNull();
  });

  it('stays on the job it queued while the work still names the one before', async () => {
    // The work asked again has not answered (or that ask failed): it still names job 40.
    mockWork = { data: work({ job: { id: 40, state: 'running' } }) };
    mockJobs = {
      40: { data: librivoxJob({ id: 40, state: 'failed', result: { code: 'exists' } }) },
      41: { data: librivoxJob({ id: 41, state: 'queued' }) },
    };
    mockAdd.mockResolvedValue({ job: librivoxJob({ id: 41, state: 'queued' }) });
    await mount();
    await openWork();
    expect(screen.getByText("Couldn't add it")).toBeTruthy();
    await addAndConfirm();
    expect(await screen.findByText('Adding')).toBeTruthy();
    expect(screen.queryByText("Couldn't add it")).toBeNull();
    expect(screen.queryByTestId('librivox-add')).toBeNull();
  });

  it('says a parked fetch needs attention, in its own words', async () => {
    mockWork = { data: work({ job: { id: 41, state: 'needs_attention' } }) };
    mockJobs = {
      41: {
        data: librivoxJob({ state: 'needs_attention', progress: { park: { code: 'disk_full' } } }),
      },
    };
    await mount();
    await openWork();
    expect(screen.getByText('Needs attention')).toBeTruthy();
    expect(screen.getByText("The library's disk is full.")).toBeTruthy();
    expect(screen.queryByTestId('librivox-add')).toBeNull();
  });

  it('hands each fetch it follows to the watcher that outlives the page (fe#293)', async () => {
    mockWork = { data: work({ job: { id: 40, state: 'running' } }) };
    mockJobs = { 40: { data: librivoxJob({ id: 40, state: 'running' }) } };
    await mount();
    await openWork();
    expect(useLibrivoxWatches.getState().watches).toEqual([
      { cid: 'c1', id: 40, at: expect.any(Number) },
    ]);
  });

  it('watches the job an Add queued, and reads it without polling of its own', async () => {
    mockAdd.mockResolvedValue({ job: librivoxJob({ id: 41, state: 'queued' }) });
    mockJobs = { 41: { data: librivoxJob({ id: 41, state: 'queued' }) } };
    await mount();
    await openWork();
    await addAndConfirm();
    expect(await screen.findByText('Adding')).toBeTruthy();
    expect(useLibrivoxWatches.getState().watches).toEqual([
      { cid: 'c1', id: 41, at: expect.any(Number) },
    ]);
    // The watcher is the one poller: the row asks with `active` false.
    expect(mockJobActive.get(41)).toEqual([false]);
  });

  it("reads a fetch only while the page is focused, so a hidden page doesn't keep the watcher's on-screen pace", async () => {
    mockWork = { data: work({ job: { id: 40, state: 'running' } }) };
    mockJobs = { 40: { data: librivoxJob({ id: 40, state: 'running' }) } };
    await mount();
    await openWork();
    expect(mockJobShown.get(40)).toBe(true);
    // Left under another tab.
    await act(async () => mockFocused.setState({ focused: false }));
    expect(mockJobShown.get(40)).toBe(false);
    await act(async () => mockFocused.setState({ focused: true }));
    expect(mockJobShown.get(40)).toBe(true);
  });

  it('hands an open fetch back to the watcher when it is read again (signed in again)', async () => {
    mockWork = { data: work({ job: { id: 41, state: 'running' } }) };
    mockJobs = { 41: { data: librivoxJob({ id: 41, state: 'running' }), dataUpdatedAt: 1 } };
    await mount();
    await openWork();
    // The watcher dropped it: its read was refused (the token revoked mid-download).
    await act(async () => useLibrivoxWatches.setState({ watches: [] }));
    expect(useLibrivoxWatches.getState().watches).toEqual([]);
    // Signed in again, the job is read again and is still open.
    mockJobs = { 41: { data: librivoxJob({ id: 41, state: 'running' }), dataUpdatedAt: 2 } };
    await act(async () => mockJobsRead.setState({ n: 1 }));
    expect(useLibrivoxWatches.getState().watches).toEqual([
      { cid: 'c1', id: 41, at: expect.any(Number) },
    ]);
  });

  // The server's own 403 for the job's read (the admin's role taken away mid-fetch): the
  // watcher drops it, so the row shows no "Adding" nothing polls, and offers Add again.
  it('offers Add again, never "Adding", once the server refuses the fetch\'s read', async () => {
    mockWork = { data: work({ job: { id: 41, state: 'running' } }) };
    mockJobs = { 41: { data: librivoxJob({ id: 41, state: 'running' }), dataUpdatedAt: 1 } };
    await mount();
    await openWork();
    expect(screen.getByText('Adding')).toBeTruthy();
    mockJobs = {
      41: {
        data: librivoxJob({ id: 41, state: 'running' }),
        dataUpdatedAt: 1,
        isError: true,
        error: new ApiError(403, 'admin only'),
      },
    };
    await act(async () => {
      useLibrivoxWatches.setState({ watches: [] });
      mockJobsRead.setState((s) => ({ n: s.n + 1 }));
    });
    expect(await screen.findByTestId('librivox-add')).toBeTruthy();
    expect(screen.queryByText('Adding')).toBeNull();
    expect(screen.queryByTestId('librivox-fetch-status')).toBeNull();
    expect(useLibrivoxWatches.getState().watches).toEqual([]);
  });

  it("keeps showing the fetch through a proxy's 403 (a read that failed)", async () => {
    mockWork = { data: work({ job: { id: 41, state: 'running' } }) };
    mockJobs = {
      41: {
        data: librivoxJob({ id: 41, state: 'running' }),
        dataUpdatedAt: 1,
        isError: true,
        error: new ApiError(403, 'Forbidden', undefined, undefined, true),
      },
    };
    await mount();
    await openWork();
    expect(screen.getByText('Adding')).toBeTruthy();
    expect(screen.queryByTestId('librivox-add')).toBeNull();
  });

  it('watches the job an Add queued when the page was left before the answer', async () => {
    let answer: (a: { job: BridgeJob }) => void = () => {};
    mockAdd.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await mount();
    await openWork();
    await addAndConfirm();
    await screen.unmount();
    expect(useLibrivoxWatches.getState().watches).toEqual([]);
    await act(async () => answer({ job: librivoxJob({ id: 41, state: 'queued' }) }));
    expect(useLibrivoxWatches.getState().watches).toEqual([
      { cid: 'c1', id: 41, at: expect.any(Number) },
    ]);
  });

  it('has nothing to do once a fetch is done: the watcher reads the Library again', async () => {
    mockWork = { data: work({ job: { id: 41, state: 'running' } }) };
    mockJobs = { 41: { data: librivoxJob({ state: 'done', library_id: 3 }) } };
    const qc = await mount();
    const invalidate = jest.spyOn(qc, 'invalidateQueries');
    await openWork();
    expect(screen.getByText('Added')).toBeTruthy();
    expect(screen.queryByTestId('librivox-add')).toBeNull();
    expect(mockInvalidateLists).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    // Its end was the watcher's when it came: a work that still names it hands nothing back.
    expect(useLibrivoxWatches.getState().watches).toEqual([]);
  });

  it('puts Cancel under the status, where Add sits', async () => {
    mockWork = { data: work({ job: { id: 41, state: 'running' } }) };
    mockJobs = { 41: { data: librivoxJob({ progress: { step: 'download', done: 1, total: 3 } }) } };
    await mount();
    await openWork();
    // The status's last part, under the title, the line and the bar: not the title's row.
    const parts = screen.getByTestId('librivox-fetch-status').children;
    const last = parts[parts.length - 1];
    expect(typeof last).not.toBe('string');
    expect(within(last as never).getByTestId('librivox-cancel')).toBeTruthy();
    expect(within(parts[0] as never).queryByTestId('librivox-cancel')).toBeNull();
    expect(within(parts[0] as never).getByText('Adding')).toBeTruthy();
  });

  it('holds Add back while the Bridge is away, and sends nothing', async () => {
    await mount(3, true);
    await openWork();
    const add = await screen.findByTestId('librivox-add');
    await fireEvent.press(add);
    expect(mockAdd).not.toHaveBeenCalled();
  });

  it('holds Cancel back too while the Bridge is away (a cancel is never sent)', async () => {
    mockWork = { data: work({ job: { id: 41, state: 'running' } }) };
    mockJobs = { 41: { data: librivoxJob({ id: 41, state: 'running' }) } };
    await mount(3, true);
    await openWork();
    const cancel = screen.getByTestId('librivox-cancel');
    expect(cancel.props.accessibilityState).toEqual(expect.objectContaining({ disabled: true }));
    await fireEvent.press(cancel);
    expect(mockCancel).not.toHaveBeenCalled();
  });

  it('picks among the books libraries only, the one the page opened from first', async () => {
    mockLibraries = [library(3, 'Books'), library(4, 'Fiction'), library(5, 'Shows', 'podcasts')];
    await mount(4);
    await openWork();
    expect(await screen.findByText('Add to Fiction')).toBeTruthy();
    expect(screen.getByTestId('librivox-library')).toBeTruthy();
  });

  it('refuses a library the server does not have, never adding to its first one', async () => {
    // A link without ?connection= names a library on the default server, which has none 9.
    mockLibraries = [library(3, 'Books'), library(4, 'Fiction')];
    await mount(9);
    expect(screen.getByTestId('librivox-library-missing')).toBeTruthy();
    expect(screen.getByText("This link doesn't point to anything here.")).toBeTruthy();
    expect(screen.queryByTestId('librivox-search-input')).toBeNull();
    expect(screen.queryByTestId('librivox-library')).toBeNull();
    expect(screen.queryByTestId('header')).toBeNull();
  });

  it('refuses nothing while a cached list without the library is read again', async () => {
    mockLibraries = [library(3, 'Books')];
    mockLibrariesFetching = true;
    await mount(9);
    expect(screen.queryByTestId('librivox-library-missing')).toBeNull();
    await openWork();
    const add = screen.getByTestId('librivox-add');
    expect(add.props.accessibilityState).toEqual(expect.objectContaining({ disabled: true }));
  });

  it('refuses a podcast library, and a server with no books library', async () => {
    mockLibraries = [library(5, 'Shows', 'podcasts')];
    await mount(5);
    expect(screen.getByTestId('librivox-library-missing')).toBeTruthy();
    expect(screen.queryByTestId('librivox-search-input')).toBeNull();
  });

  it('adds to the named library when the server has it', async () => {
    mockLibraries = [library(3, 'Books'), library(9, 'Classics')];
    await mount(9);
    expect(screen.queryByTestId('librivox-library-missing')).toBeNull();
    await openWork();
    expect(await screen.findByText('Add to Classics')).toBeTruthy();
  });

  it('refuses nothing while the libraries load, and holds Add back', async () => {
    mockLibraries = undefined;
    await mount(9);
    expect(screen.queryByTestId('librivox-library-missing')).toBeNull();
    await openWork();
    const add = screen.getByTestId('librivox-add');
    expect(add.props.accessibilityState).toEqual(expect.objectContaining({ disabled: true }));
  });

  // fe#299: no "Add to " naming nothing when the libraries failed with none kept.
  it('says the libraries could not be read, with a Retry and no Add, when they failed', async () => {
    mockLibraries = undefined;
    mockLibrariesError = true;
    await mount(9);
    expect(
      screen.getByText(
        "Your libraries couldn't be read, so there's nowhere to add a recording yet.",
      ),
    ).toBeTruthy();
    await fireEvent.press(within(screen.getByTestId('librivox-library-error')).getByText('Retry'));
    expect(mockLibrariesRefetch).toHaveBeenCalled();
    await openWork();
    expect(screen.queryByTestId('librivox-add')).toBeNull();
  });

  it('says the work has no recording yet', async () => {
    mockWork = { data: { ...work(), recordings: [] } };
    await mount();
    await openWork();
    expect(screen.getByText('This book has no LibriVox recording yet.')).toBeTruthy();
  });
});
