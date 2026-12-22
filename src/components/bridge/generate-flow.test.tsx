import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react-native';
import { AppState, Dimensions, ScrollView, Text } from 'react-native';

import type {
  BridgeEstimate,
  BridgeJob,
  BridgeJobRequest,
  BridgeSeriesBook,
  ServerInfo,
  User,
} from '@/api/types';

// "Generate characters and recaps" end to end over the real hooks, against a stand-in
// client: who sees it, the confirmation's estimate, the order books are queued in, and the
// job's status (Cancel, Try again, a park). The provider resolves 'c1' to the stand-in.
const mockServerInfo = jest.fn<Promise<ServerInfo>, []>();
const mockBridgeJobs = jest.fn<Promise<BridgeJob[]>, [number, string]>();
const mockEstimate = jest.fn<Promise<BridgeEstimate>, [number, string, string]>();
const mockQueue = jest.fn<Promise<BridgeJob>, [BridgeJobRequest]>();
const mockCancel = jest.fn<Promise<BridgeJob>, [number]>();
jest.mock('@/api/provider', () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('@/testing/api-provider-mock').apiProviderMock({
    c1: {
      serverInfo: () => mockServerInfo(),
      bridgeJobs: (lib: number, path: string) => mockBridgeJobs(lib, path),
      bridgeEstimate: (lib: number, path: string, kind: string) => mockEstimate(lib, path, kind),
      queueBridgeJob: (job: BridgeJobRequest) => mockQueue(job),
      cancelBridgeJob: (id: number) => mockCancel(id),
    },
  }),
);
jest.mock('@/api/reachability', () => ({ noteFailure: jest.fn() }));
jest.mock('@/playback/progress-sync', () => ({
  bookPlace: jest.fn(async () => null),
  saveProgress: jest.fn(async () => {}),
  getDeviceId: jest.fn(async () => 'dev-1'),
}));
const mockToast = jest.fn();
jest.mock('@/components/ui/toast', () => ({ toast: (t: unknown) => mockToast(t) }));
// The status polls while its screen is focused; these mount it with no navigator.
jest.mock('expo-router', () => ({ useIsFocused: () => true }));

const mockReconnect = jest.fn();
jest.mock('@/components/layout/reconnect-banner', () => ({
  ...jest.requireActual('@/components/layout/reconnect-banner'),
  reconnectConnection: (c: unknown) => mockReconnect(c),
}));

/* eslint-disable import/first */
import { ApiError } from '@/api/client';
import { qk } from '@/api/hooks';
import { BRIDGE_POLL_MS } from '@/lib/bridge-jobs';
import { useSession } from '@/stores/session';
import { ADMIN, bridgeEstimate, bridgeJob, bridgeServer } from '@/testing/bridge-fixtures';
import { setFontScale } from '@/testing/font-scale';
import { notifyQueriesSynchronously } from '@/testing/query-notify';
import { mountWithPortal } from '@/testing/render-overlay';

import type { GenerateContent } from './bridge-model';
import { GenerateCovered } from './generate-covered';
import { GenerateOffer } from './generate-offer';
import { GenerateStatus } from './generate-status';
import { type GenerateModel, useGenerate } from './use-generate';
/* eslint-enable import/first */

notifyQueriesSynchronously();

const TARGET = { connectionId: 'c1', libraryId: 1, path: 'Saga/Book 3' };
// Each earlier book's own figures (1h 30m of transcription, $10), as the server sends them.
const EARLIER = [
  {
    library_id: 1,
    path: 'Saga/Book 1',
    title: 'The First',
    series_index: '1',
    asr_hours: 1.5,
    agent_cost_usd: 10,
  },
  {
    library_id: 1,
    path: 'Saga/Book 2',
    title: 'The Second',
    series_index: '2',
    asr_hours: 1.5,
    agent_cost_usd: 10,
  },
];

function signIn(user: User) {
  useSession.setState({
    connections: [{ id: 'c1', name: 'Hearthside', serverUrl: 'https://h', token: 't', user }],
  } as never);
}

const queryClients: QueryClient[] = [];

async function mount(content?: GenerateContent) {
  // No cache timers left behind: every entry is cleared after each test instead.
  const qc = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity },
      mutations: { gcTime: Infinity },
    },
  });
  queryClients.push(qc);
  await mountWithPortal(
    <QueryClientProvider client={qc}>
      <GenerateOffer target={TARGET} content={content} metaKnown title="The Third" />
    </QueryClientProvider>,
  );
  return qc;
}

afterEach(() => {
  for (const qc of queryClients.splice(0)) qc.clear();
});

let nextId = 10;
beforeEach(() => {
  jest.clearAllMocks();
  signIn(ADMIN);
  mockServerInfo.mockResolvedValue(bridgeServer());
  mockBridgeJobs.mockResolvedValue([]);
  mockEstimate.mockResolvedValue(bridgeEstimate({ path: TARGET.path, earlier: EARLIER }));
  mockQueue.mockImplementation(async (job) =>
    bridgeJob({ id: nextId++, state: 'queued', library_id: job.library_id, path: job.path }),
  );
});

describe('who sees "Generate characters, recaps and a description"', () => {
  it('offers it to an admin for a book with no characters or recaps', async () => {
    await mount();
    expect(await screen.findByTestId('generate-action')).toBeTruthy();
    expect(mockBridgeJobs).toHaveBeenCalledWith(1, 'Saga/Book 3');
  });

  it('hides it from a non-admin, and never asks for their jobs', async () => {
    signIn({ ...ADMIN, role: 'user' });
    await mount();
    await waitFor(() => expect(mockServerInfo).toHaveBeenCalled());
    expect(screen.queryByTestId('generate-action')).toBeNull();
    expect(mockBridgeJobs).not.toHaveBeenCalled();
  });

  it('hides it on an older server without the bridge flag', async () => {
    const old = bridgeServer();
    mockServerInfo.mockResolvedValue({
      ...old,
      capabilities: { ...old.capabilities, bridge: undefined },
      bridge: undefined,
    });
    await mount();
    await waitFor(() => expect(mockServerInfo).toHaveBeenCalled());
    expect(screen.queryByTestId('generate-action')).toBeNull();
    expect(mockBridgeJobs).not.toHaveBeenCalled();
  });

  // Bridge Phase 1e: Generate is offered while the community lacks either half.
  it('offers it for a book the community has only recaps for', async () => {
    await mount({ recaps: [{}] });
    expect(await screen.findByTestId('generate-action')).toBeTruthy();
    expect(screen.queryByTestId('generate-covered')).toBeNull();
  });

  // The companion never shows the covered line (an empty panel means the community lacks
  // that half); the book page does.
  it('offers nothing for a book the community has both for', async () => {
    const qc = await mount({ characters: [{}], recaps: [{}] });
    // Once the jobs have answered (until then nothing is offered anyway).
    await waitFor(() =>
      expect(qc.getQueryState(qk.bridgeJobs('c1', 1, TARGET.path))?.status).toBe('success'),
    );
    expect(screen.queryByTestId('generate-action')).toBeNull();
    expect(screen.queryByTestId('generate-covered')).toBeNull();
  });
});

describe('the covered line', () => {
  it('opens the characters from its link', async () => {
    const onOpen = jest.fn();
    await mountWithPortal(<GenerateCovered onOpen={onOpen} />);
    await fireEvent.press(screen.getByTestId('generate-covered-open'));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});

/** The book page's part of it (`book-page.tsx`): the offer's label, the job's status, and
 * the covered line in the status's place. */
function BookPageGenerate({ content }: { content: GenerateContent }) {
  const model = useGenerate({ target: TARGET, content, metaKnown: true });
  return (
    <>
      {model.offer ? <Text testID={`offer-${model.offer}`}>{model.offer}</Text> : null}
      <GenerateStatus model={model} />
      {model.covered ? <GenerateCovered onOpen={jest.fn()} /> : null}
    </>
  );
}

async function mountPage(content: GenerateContent) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  queryClients.push(qc);
  await mountWithPortal(
    <QueryClientProvider client={qc}>
      <BookPageGenerate content={content} />
    </QueryClientProvider>,
  );
  return qc;
}

// server#218: the book page's label and line, against the console's.
describe("the book page's label and covered line", () => {
  const covered = { characters: [{}], recaps: [{}] };

  it('shows the covered line, not an old failure with Try again, once the community has both', async () => {
    mockBridgeJobs.mockResolvedValue([
      bridgeJob({ state: 'failed', path: TARGET.path, error: 'agent output failed validation' }),
    ]);
    await mountPage(covered);
    expect(await screen.findByTestId('generate-covered')).toBeTruthy();
    expect(screen.queryByTestId('generate-status')).toBeNull();
    expect(screen.queryByTestId('generate-retry')).toBeNull();
  });

  it('still shows the failure, with Try again, while the community lacks either', async () => {
    mockBridgeJobs.mockResolvedValue([
      bridgeJob({ state: 'failed', path: TARGET.path, error: 'agent output failed validation' }),
    ]);
    await mountPage({ characters: [{}] });
    expect(await screen.findByTestId('generate-retry')).toBeTruthy();
    expect(screen.queryByTestId('generate-covered')).toBeNull();
  });

  it('shows an open job over the covered line (it can be cancelled)', async () => {
    mockBridgeJobs.mockResolvedValue([bridgeJob({ state: 'running', path: TARGET.path })]);
    await mountPage(covered);
    expect(await screen.findByTestId('generate-cancel')).toBeTruthy();
    expect(screen.queryByTestId('generate-covered')).toBeNull();
  });

  it.each([
    // [case, content, label]: Regenerate only while generated content shows.
    [
      'generated recaps shown',
      { characters: [{}], recaps: [{}], generated: { recaps: true } },
      'regenerate',
    ],
    // A file the community masks never reaches /meta, so nothing is marked.
    ['masked generated characters', { characters: [{}] }, 'generate'],
    // A generated summary alone is no recaps.
    [
      'a generated summary alone',
      { recaps: [], generated: { recaps: true, recap_summary: true } },
      'generate',
    ],
  ] as const)('labels the action from what shows: %s', async (_label, content, offer) => {
    await mountPage(content);
    expect(await screen.findByTestId(`offer-${offer}`)).toBeTruthy();
  });
});

describe('the confirmation', () => {
  it.each([false, true])(
    'holds confirmation offline and recovers on reconnect (cached estimate: %s)',
    async (cached) => {
      await mount();
      const action = await screen.findByTestId('generate-action');
      if (cached) {
        await fireEvent.press(action);
        await screen.findByTestId('generate-estimate');
        await fireEvent.press(screen.getByRole('button', { name: 'Cancel' }));
      }
      try {
        await act(() => onlineManager.setOnline(false));
        await fireEvent.press(screen.getByTestId('generate-action'));
        expect(
          await screen.findByText("You're offline. Reconnect to queue this job."),
        ).toBeTruthy();
        expect(!!screen.queryByTestId('generate-estimate')).toBe(cached);
        const confirm = screen.getByTestId('generate-confirm');
        expect(confirm).toBeDisabled();
        expect(screen.queryByText('Retry')).toBeNull();
        expect(mockQueue).not.toHaveBeenCalled();
        await act(() => onlineManager.setOnline(true));
        await waitFor(() => expect(screen.getByTestId('generate-confirm')).toBeEnabled());
        expect(mockQueue).not.toHaveBeenCalled();
      } finally {
        await act(() => onlineManager.setOnline(true));
      }
    },
  );

  it('shows the estimate, then queues the earlier books first, in order, then this one', async () => {
    await mount();
    await fireEvent.press(await screen.findByTestId('generate-action'));
    expect(await screen.findByTestId('generate-estimate')).toBeTruthy();
    expect(mockEstimate).toHaveBeenCalledWith(1, 'Saga/Book 3', 'sidecars.generate');
    expect(screen.getByText('The audio, transcribed first')).toBeTruthy();
    // The figures quote all three runs the button queues (2h 30m and $16 for this book,
    // 1h 30m and $10 for each earlier one).
    expect(screen.getByText('About 5h 30m for 3 books')).toBeTruthy();
    expect(screen.getByText('About $36.00 for 3 books')).toBeTruthy();
    expect(screen.getByText('On this server')).toBeTruthy();
    expect(screen.getByText('Also generate for 2 earlier books first')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('generate-confirm'));
    await waitFor(() => expect(mockQueue).toHaveBeenCalledTimes(3));
    expect(mockQueue.mock.calls.map(([j]) => j)).toEqual(
      ['Saga/Book 1', 'Saga/Book 2', 'Saga/Book 3'].map((path) => ({
        kind: 'sidecars.generate',
        library_id: 1,
        path,
        params: { source: 'auto', contribute: 'local' },
      })),
    );
    expect(mockToast).toHaveBeenLastCalledWith({ title: 'Queued 3 books, earliest first.' });
  });

  // This book is queued last: a refusal part-way leaves it out, so the confirmation stays
  // open to press again (the books already queued answer with their open job).
  it('says why it stopped part-way, and keeps the confirmation open to press again', async () => {
    mockQueue.mockImplementation(async (job) => {
      if (job.path === 'Saga/Book 2') throw new ApiError(500, 'could not queue');
      return bridgeJob({
        id: nextId++,
        state: 'queued',
        library_id: job.library_id,
        path: job.path,
      });
    });
    await mount();
    await fireEvent.press(await screen.findByTestId('generate-action'));
    expect(await screen.findByTestId('generate-estimate')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('generate-confirm'));
    await waitFor(() =>
      expect(mockToast).toHaveBeenLastCalledWith({
        title: "Queued 1 of 3 books. The rest couldn't be queued.",
        description: "This book isn't queued yet. Press Generate again to queue the rest.",
      }),
    );
    expect(mockQueue.mock.calls.map(([j]) => j.path)).toEqual(['Saga/Book 1', 'Saga/Book 2']);
    expect(screen.getByTestId('generate-estimate')).toBeTruthy();
  });

  it('queues only this book with the earlier-books switch off, quoting it alone', async () => {
    await mount();
    await fireEvent.press(await screen.findByTestId('generate-action'));
    await fireEvent(await screen.findByTestId('generate-earlier'), 'checkedChange', false);
    expect(screen.getByText('About 2h 30m')).toBeTruthy();
    expect(screen.getByText('About $16.00')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('generate-confirm'));
    await waitFor(() => expect(mockQueue).toHaveBeenCalledTimes(1));
    expect(mockQueue.mock.calls[0][0].path).toBe('Saga/Book 3');
  });

  it('says what it reads for an ebook, and that no estimate exists yet', async () => {
    mockEstimate.mockResolvedValue(
      bridgeEstimate({
        source: 'ebook',
        ebook: 'Saga/Book 3/The Third.epub',
        asr_hours: 0,
        agent_cost_usd: null,
        subscription: true,
      }),
    );
    await mount();
    await fireEvent.press(await screen.findByTestId('generate-action'));
    expect(await screen.findByText('The ebook, The Third.epub')).toBeTruthy();
    expect(screen.getByText('No transcription needed')).toBeTruthy();
    expect(screen.getByText('No estimate yet')).toBeTruthy();
    expect(screen.getByText(/runs on a subscription/)).toBeTruthy();
    expect(screen.queryByTestId('generate-earlier')).toBeNull();
  });

  it('holds Generate back, saying why, when the Bridge cannot write the library', async () => {
    mockEstimate.mockResolvedValue(bridgeEstimate({ writable: false }));
    await mount();
    await fireEvent.press(await screen.findByTestId('generate-action'));
    expect(await screen.findByTestId('generate-blocked')).toBeTruthy();
    expect(screen.getByText(/can't write to this library/)).toBeTruthy();
    await fireEvent.press(screen.getByTestId('generate-confirm'));
    expect(mockQueue).not.toHaveBeenCalled();
  });

  it("holds it back when the Bridge's agent isn't ready", async () => {
    mockEstimate.mockResolvedValue(bridgeEstimate({ agent_ready: false }));
    await mount();
    await fireEvent.press(await screen.findByTestId('generate-action'));
    expect(await screen.findByText(/AI agent isn't ready/)).toBeTruthy();
  });

  // Bridge Phase 1d: while a chapters.detect job is queued or working for the book the
  // server refuses a generate job (409 detect_open), and the estimate names it as open_job.
  it("holds it back while the book's chapters are still being found", async () => {
    mockEstimate.mockResolvedValue(
      bridgeEstimate({ open_job: bridgeJob({ kind: 'chapters.detect', state: 'running' }) }),
    );
    await mount();
    await fireEvent.press(await screen.findByTestId('generate-action'));
    expect(await screen.findByTestId('generate-blocked')).toBeTruthy();
    expect(screen.getByText(/chapters are still being found/)).toBeTruthy();
    await fireEvent.press(screen.getByTestId('generate-confirm'));
    expect(mockQueue).not.toHaveBeenCalled();
  });

  // A detection queued after the estimate was read: the server's refusal says why.
  it('says why when the server refuses it for a detection still open', async () => {
    mockEstimate.mockResolvedValue(bridgeEstimate({ path: TARGET.path }));
    mockQueue.mockRejectedValue(new ApiError(409, 'refused', 'detect_open'));
    await mount();
    await fireEvent.press(await screen.findByTestId('generate-action'));
    expect(await screen.findByTestId('generate-estimate')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('generate-confirm'));
    await waitFor(() =>
      expect(mockToast).toHaveBeenLastCalledWith({
        title:
          "The book's chapters are still being found. Generate once that has finished: it reuses the transcription.",
      }),
    );
  });

  // Bridge Phase 2b: while the console shares the book's characters and recaps (a
  // sidecars.contribute job queued or working) the server refuses a generate job (409
  // contribute_open), and the estimate names it as open_job.
  it("holds it back while the book's characters and recaps are being shared", async () => {
    mockEstimate.mockResolvedValue(
      bridgeEstimate({ open_job: bridgeJob({ kind: 'sidecars.contribute', state: 'running' }) }),
    );
    await mount();
    await fireEvent.press(await screen.findByTestId('generate-action'));
    expect(await screen.findByTestId('generate-blocked')).toBeTruthy();
    expect(screen.getByText(/being shared with the community/)).toBeTruthy();
    await fireEvent.press(screen.getByTestId('generate-confirm'));
    expect(mockQueue).not.toHaveBeenCalled();
  });

  // A share queued after the estimate was read: the server's refusal says why, and the
  // estimate is read again, so the confirmation holds Generate back with the reason.
  it('says why when the server refuses it for a share still open', async () => {
    const share = bridgeJob({ kind: 'sidecars.contribute', state: 'running' });
    mockEstimate
      .mockResolvedValueOnce(bridgeEstimate({ path: TARGET.path }))
      .mockResolvedValue(bridgeEstimate({ path: TARGET.path, open_job: share }));
    mockQueue.mockRejectedValue(new ApiError(409, 'refused', 'contribute_open'));
    await mount();
    await fireEvent.press(await screen.findByTestId('generate-action'));
    expect(await screen.findByTestId('generate-estimate')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('generate-confirm'));
    await waitFor(() =>
      expect(mockToast).toHaveBeenLastCalledWith({
        title:
          "This book's characters and recaps are being shared with the community. Generate once that has finished.",
      }),
    );
    expect(await screen.findByTestId('generate-blocked')).toBeTruthy();
    expect(screen.getByTestId('generate-confirm')).toBeDisabled();
  });

  // A share ends in seconds: while one holds Generate back the confirmation reads the
  // estimate again (every 10 s while it runs), and the hold lifts once it has ended.
  it('reads the estimate again while a share holds it back, and lifts the hold', async () => {
    // The app in the foreground (the poll stops in the background).
    const was = Object.getOwnPropertyDescriptor(AppState, 'currentState');
    Object.defineProperty(AppState, 'currentState', { get: () => 'active', configurable: true });
    try {
      const share = bridgeJob({ kind: 'sidecars.contribute', state: 'running' });
      mockEstimate.mockResolvedValue(bridgeEstimate({ path: TARGET.path, open_job: share }));
      const qc = await mount();
      await fireEvent.press(await screen.findByTestId('generate-action'));
      expect(await screen.findByTestId('generate-blocked')).toBeTruthy();
      const key = qk.bridgeEstimate('c1', TARGET.libraryId, TARGET.path);
      const query = qc.getQueryCache().find<BridgeEstimate>({ queryKey: key });
      const every = query?.observers[0]?.options.refetchInterval;
      const interval = () => (typeof every === 'function' && query ? every(query) : every);
      expect(interval()).toBe(BRIDGE_POLL_MS);

      // The share has ended: the next read holds nothing back, and stops the poll.
      mockEstimate.mockResolvedValue(bridgeEstimate({ path: TARGET.path }));
      await act(() => qc.refetchQueries({ queryKey: key }));
      await waitFor(() => expect(screen.queryByTestId('generate-blocked')).toBeNull());
      expect(screen.getByTestId('generate-confirm')).toBeEnabled();
      expect(interval()).toBe(false);
    } finally {
      if (was) Object.defineProperty(AppState, 'currentState', was);
    }
  });

  // An earlier book, queued first, refused for an open job of its own: those words name the
  // book refused, and this one isn't it, so the plain failure is said instead.
  it.each([
    ['Saga/Book 1', 'contribute_open', { title: "Couldn't queue it. Nothing was started." }],
    [
      'Saga/Book 2',
      'detect_open',
      {
        title: "Queued 1 of 3 books. The rest couldn't be queued.",
        description: "This book isn't queued yet. Press Generate again to queue the rest.",
      },
    ],
  ])("never words %s's %s refusal as this book's", async (refusedPath, code, said) => {
    mockQueue.mockImplementation(async (job) => {
      if (job.path === refusedPath) throw new ApiError(409, 'refused', code);
      return bridgeJob({
        id: nextId++,
        state: 'queued',
        library_id: job.library_id,
        path: job.path,
      });
    });
    await mount();
    await fireEvent.press(await screen.findByTestId('generate-action'));
    expect(await screen.findByTestId('generate-estimate')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('generate-confirm'));
    await waitFor(() => expect(mockToast).toHaveBeenLastCalledWith(said));
  });

  // A Bridge that sent no figures: its agent_ready is only a default, its transcription
  // time unknown (never "none" for the audio), and the server would queue the job.
  it('holds nothing back, and claims nothing, when the Bridge sent no figures', async () => {
    mockEstimate.mockResolvedValue(
      bridgeEstimate({ figures: false, agent_ready: false, asr_hours: 0, agent_cost_usd: null }),
    );
    await mount();
    await fireEvent.press(await screen.findByTestId('generate-action'));
    expect(await screen.findByTestId('generate-estimate')).toBeTruthy();
    expect(screen.queryByText(/AI agent isn't ready/)).toBeNull();
    expect(screen.queryByText('No transcription needed')).toBeNull();
    expect(screen.getAllByText('No estimate yet')).toHaveLength(2);
    await fireEvent.press(screen.getByTestId('generate-confirm'));
    await waitFor(() => expect(mockQueue).toHaveBeenCalledTimes(1));
  });

  it('offers Retry when the estimate could not be read', async () => {
    mockEstimate.mockRejectedValueOnce(new Error('offline'));
    await mount();
    await fireEvent.press(await screen.findByTestId('generate-action'));
    expect(await screen.findByText(/Couldn't get an estimate/)).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('generate-estimate')).toBeTruthy();
    expect(mockEstimate).toHaveBeenCalledTimes(2);
  });
});

// server#638: a server with the series list shows each book's state, offers the choice and
// says in one sentence what the run builds on; the earlier-books switch is the fallback for
// a server without it (the tests above).
describe('the series in the confirmation', () => {
  const book = (index: string, over: Partial<BridgeSeriesBook> = {}): BridgeSeriesBook => ({
    library_id: 1,
    path: `Saga/Book ${index}`,
    title: `Book ${index}`,
    series_index: index,
    asr_hours: 1.5,
    agent_cost_usd: 10,
    state: 'missing',
    ...over,
  });
  const SERIES: BridgeSeriesBook[] = [
    book('1', { state: 'done', recaps_from: 'generated' }),
    book('1.5', { state: 'busy' }),
    book('2'),
    book('3', { current: true }),
    book('4'),
    book('5', { state: 'queued', job_id: 7 }),
  ];
  const withSeries = (over: Partial<BridgeEstimate> = {}) =>
    bridgeEstimate({
      path: TARGET.path,
      // What an older client reads: never shown beside the list.
      earlier: EARLIER,
      can_carryover: false,
      series: { name: 'Saga', more_before: false, more_after: true, books: SERIES },
      ...over,
    });
  const open = async () => {
    await mount();
    await fireEvent.press(await screen.findByTestId('generate-action'));
    return screen.findByTestId('generate-series');
  };
  const queuedPaths = () => mockQueue.mock.calls.map(([j]) => j.path);

  beforeEach(() => {
    mockEstimate.mockResolvedValue(withSeries());
  });

  it('lists the series with each state, up to here by default, and queues the missing earlier book first', async () => {
    await open();
    expect(screen.getByText('Series: Saga')).toBeTruthy();
    expect(screen.getByText('Done')).toBeTruthy();
    expect(screen.getByText('Busy with another job')).toBeTruthy();
    expect(screen.getByText('Queued')).toBeTruthy();
    expect(screen.getAllByText('Not yet')).toHaveLength(3);
    expect(screen.getByText('Later books not shown')).toBeTruthy();
    expect(screen.queryByText('Earlier books not shown')).toBeNull();
    // The old switch never shows beside the list.
    expect(screen.queryByTestId('generate-earlier')).toBeNull();
    expect(screen.getByRole('radio', { name: /^Up to here/, checked: true })).toBeTruthy();
    expect(screen.getByRole('radio', { name: /^The whole series/, checked: false })).toBeTruthy();
    expect(screen.getByRole('radio', { name: /^Just this book/, checked: false })).toBeTruthy();
    expect(screen.getByTestId('generate-series-sentence')).toHaveTextContent(
      'Book 2 goes first; book 3 waits for it and builds on it.',
    );
    // Book 1.5 is busy: skipped, said apart, never queued.
    expect(screen.getByTestId('generate-series-skipped')).toHaveTextContent(
      '1 book busy with another job is skipped this time.',
    );
    expect(screen.getByText('About 4h for 2 books')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('generate-confirm'));
    await waitFor(() => expect(mockQueue).toHaveBeenCalledTimes(2));
    expect(queuedPaths()).toEqual(['Saga/Book 2', 'Saga/Book 3']);
    expect(mockToast).toHaveBeenLastCalledWith({ title: 'Queued 2 books, earliest first.' });
  });

  it('queues the whole series in reading order, never a busy or queued book', async () => {
    await open();
    await fireEvent.press(screen.getByTestId('generate-series-whole'));
    expect(screen.getByRole('radio', { name: /^The whole series/, checked: true })).toBeTruthy();
    expect(screen.getByText('About 5h 30m for 3 books')).toBeTruthy();
    expect(screen.getByTestId('generate-confirm')).toHaveTextContent('Generate 3 books');
    await fireEvent.press(screen.getByTestId('generate-confirm'));
    await waitFor(() => expect(mockQueue).toHaveBeenCalledTimes(3));
    expect(queuedPaths()).toEqual(['Saga/Book 2', 'Saga/Book 3', 'Saga/Book 4']);
  });

  it('queues this book alone, saying it starts without the missing one', async () => {
    await open();
    await fireEvent.press(screen.getByTestId('generate-series-just'));
    expect(screen.getByTestId('generate-series-sentence')).toHaveTextContent(
      "Book 3 starts without book 2, so its recaps won't know what happened there.",
    );
    expect(screen.queryByTestId('generate-series-skipped')).toBeNull();
    expect(screen.getByText('About 2h 30m')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('generate-confirm'));
    await waitFor(() => expect(mockQueue).toHaveBeenCalledTimes(1));
    expect(queuedPaths()).toEqual(['Saga/Book 3']);
  });

  it('offers no choice when only this book can be queued, and says what it waits for', async () => {
    mockEstimate.mockResolvedValue(
      withSeries({
        series: {
          name: 'Saga',
          more_before: false,
          more_after: false,
          books: [
            book('1', { state: 'busy' }),
            book('2', { state: 'generating', job_id: 6 }),
            book('3', { current: true }),
            book('4', { state: 'unknown' }),
          ],
        },
      }),
    );
    await open();
    expect(screen.queryAllByRole('radio')).toHaveLength(0);
    expect(screen.getByText("Couldn't check")).toBeTruthy();
    expect(screen.getByTestId('generate-series-sentence')).toHaveTextContent(
      'Book 3 will wait for book 2 and build on it.',
    );
    await fireEvent.press(screen.getByTestId('generate-confirm'));
    await waitFor(() => expect(mockQueue).toHaveBeenCalledTimes(1));
    expect(queuedPaths()).toEqual(['Saga/Book 3']);
  });

  it('says the book starts fresh after community-only recaps, unless the Bridge builds on them', async () => {
    const books = [
      book('2', { state: 'done', recaps_from: 'community' }),
      book('3', { current: true }),
    ];
    const series = { name: 'Saga', more_before: false, more_after: false, books };
    mockEstimate.mockResolvedValue(withSeries({ series }));
    await open();
    expect(screen.getByText('Done (community)')).toBeTruthy();
    expect(screen.getByTestId('generate-series-sentence')).toHaveTextContent(
      "Book 3 starts fresh: book 2's recaps are the community's, and the Bridge has no notes of it to build on.",
    );
    await fireEvent.press(screen.getByRole('button', { name: 'Cancel' }));
    mockEstimate.mockResolvedValue(withSeries({ series, can_carryover: true }));
    await fireEvent.press(screen.getByTestId('generate-action'));
    await waitFor(() =>
      expect(screen.getByTestId('generate-series-sentence')).toHaveTextContent(
        'Book 3 builds on book 2.',
      ),
    );
  });

  it('warns that a run replaces a recaps.json holding only a summary (server#616)', async () => {
    const none = { characters: false, recaps: false, description: false };
    mockEstimate.mockResolvedValue(
      withSeries({ has: { community: none, local: none, files: { ...none, recaps: true } } }),
    );
    await open();
    expect(screen.getByTestId('generate-replaces')).toHaveTextContent(
      "This replaces the book's recaps.json, which holds a summary only.",
    );
  });

  it('warns that a run replaces what it generated before, from an older server too', async () => {
    const none = { characters: false, recaps: false };
    mockEstimate.mockResolvedValue(
      bridgeEstimate({ has: { community: none, local: { characters: true, recaps: false } } }),
    );
    await mount();
    await fireEvent.press(await screen.findByTestId('generate-action'));
    expect(await screen.findByTestId('generate-replaces')).toHaveTextContent(
      'This replaces the characters and recaps generated before.',
    );
    expect(screen.queryByTestId('generate-series')).toBeNull();
  });

  it('says no more than the estimate for a book in no numbered series', async () => {
    mockEstimate.mockResolvedValue(withSeries({ series: null, earlier: [] }));
    await mount();
    await fireEvent.press(await screen.findByTestId('generate-action'));
    expect(await screen.findByTestId('generate-estimate')).toBeTruthy();
    expect(screen.queryByTestId('generate-series')).toBeNull();
    expect(screen.queryByTestId('generate-earlier')).toBeNull();
    expect(screen.queryByTestId('generate-replaces')).toBeNull();
  });

  // A refused queue reads the list again: a choice it no longer offers (book 4 was queued
  // from elsewhere meanwhile) gives way to the default.
  it('falls back to the default when the list read again no longer offers the choice', async () => {
    mockQueue.mockRejectedValue(new ApiError(500, 'could not queue'));
    await open();
    await fireEvent.press(screen.getByTestId('generate-series-whole'));
    mockEstimate.mockResolvedValue(
      withSeries({
        series: {
          name: 'Saga',
          more_before: false,
          more_after: false,
          books: [book('2'), book('3', { current: true }), book('4', { state: 'queued' })],
        },
      }),
    );
    await fireEvent.press(screen.getByTestId('generate-confirm'));
    await waitFor(() => expect(screen.queryByTestId('generate-series-whole')).toBeNull());
    expect(screen.getByRole('radio', { name: /^Up to here/, checked: true })).toBeTruthy();
    expect(screen.getByTestId('generate-confirm')).toHaveTextContent('Generate 2 books');
  });

  describe('at each text size', () => {
    afterEach(async () => {
      await setFontScale(1);
    });

    // Beside the place and the state, the title had a few letters' width ("Thre/e").
    it('stacks each row: place and title together, the state below', async () => {
      await setFontScale(2);
      await open();
      const row = screen.getByTestId('generate-series-current');
      expect(within(row).getByText('3 Book 3 · this book')).toBeTruthy();
      expect(within(row).getByText('Not yet')).toBeTruthy();
      expect(row.props.className).not.toMatch(/\bflex-row\b/);
    });

    it('lays each row out in one line at the usual size', async () => {
      await open();
      const row = screen.getByTestId('generate-series-current');
      expect(within(row).queryByText('3 Book 3 · this book')).toBeNull();
      expect(row.props.className).toMatch(/\bflex-row\b/);
      expect(within(row).getByText('3')).toBeTruthy();
      expect(within(row).getByText('Book 3 · this book')).toBeTruthy();
    });

    // At a 32 px browser font the header alone filled the dialog and the estimate's
    // scroller shrank to nothing.
    it('scrolls the header with the estimate, which keeps a floor of the window', async () => {
      await setFontScale(2);
      await open();
      const scroller = screen.getByTestId('generate-body');
      expect(
        within(scroller).getByText('Generate characters, recaps and a description'),
      ).toBeTruthy();
      expect(within(scroller).getByTestId('generate-series')).toBeTruthy();
      const { height } = Dimensions.get('window');
      await fireEvent(scroller, 'contentSizeChange', 390, 5000);
      expect(scroller).toHaveStyle({ minHeight: Math.round(height * 0.3) });
      // Never taller than what it holds.
      await fireEvent(scroller, 'contentSizeChange', 390, 120);
      expect(scroller).toHaveStyle({ minHeight: 120 });
    });

    // A rem cap grew with a 32 px browser font to the body's whole height, so the book
    // list was a scroller as tall as the one around it; the scroller starts below the
    // close button, which the header no longer keeps clear once it scrolls away.
    it('keeps the book list below the body floor and the body below the close button', async () => {
      await setFontScale(2);
      await open();
      const { height } = Dimensions.get('window');
      expect(screen.getByTestId('generate-series-list')).toHaveStyle({
        maxHeight: Math.round(height * 0.2),
      });
      expect(screen.getByTestId('generate-body').props.className).toMatch(/\bmt-7\b/);
    });

    // Lining up the row's bottom with the list's cut off the place and the title's start
    // of a row taller than the list (a long title, stacked).
    it('opens the list on the top of a book row taller than the list', async () => {
      await setFontScale(2);
      await open();
      const scrollTo = jest.mocked(ScrollView.prototype.scrollTo);
      scrollTo.mockClear();
      const layout = (height: number, y = 0) => ({
        nativeEvent: { layout: { x: 0, y, width: 300, height } },
      });
      await fireEvent(screen.getByTestId('generate-series-list'), 'layout', layout(120));
      await fireEvent(screen.getByTestId('generate-series-current'), 'layout', layout(200, 150));
      expect(scrollTo).toHaveBeenCalledWith({ y: 150, animated: false });
    });

    it('keeps the header above the scroller at the usual size, the floor too', async () => {
      await open();
      const scroller = screen.getByTestId('generate-body');
      expect(
        within(scroller).queryByText('Generate characters, recaps and a description'),
      ).toBeNull();
      await fireEvent(scroller, 'contentSizeChange', 390, 5000);
      expect(scroller).toHaveStyle({
        minHeight: Math.round(Dimensions.get('window').height * 0.3),
      });
    });
  });

  // The whole series refused at a later book: this book is queued, so its status takes
  // the confirmation's place, and the rest are queued from a later book.
  it('closes once this book is queued when a later book is refused, saying so', async () => {
    mockQueue.mockImplementation(async (job) => {
      if (job.path === 'Saga/Book 4') throw new ApiError(500, 'could not queue');
      return bridgeJob({ id: nextId++, state: 'queued', library_id: 1, path: job.path });
    });
    await open();
    await fireEvent.press(screen.getByTestId('generate-series-whole'));
    await fireEvent.press(screen.getByTestId('generate-confirm'));
    await waitFor(() =>
      expect(mockToast).toHaveBeenLastCalledWith({
        title: "Queued 2 of 3 books. The rest couldn't be queued.",
        description:
          "This book is queued, the books after it aren't. Generate from a later book to queue them.",
      }),
    );
    await waitFor(() => expect(screen.queryByTestId('generate-estimate')).toBeNull());
  });
});

describe('the status while a job runs', () => {
  it('shows the stage, the counts and the time left, and cancels', async () => {
    const running = bridgeJob({
      id: 7,
      path: TARGET.path,
      progress: { step: 'asr', done: 12, total: 40, eta_seconds: 5400 },
    });
    mockBridgeJobs.mockResolvedValue([running]);
    mockCancel.mockResolvedValue({ ...running, cancel_requested: true });
    await mount();
    expect(await screen.findByText('Transcribing · 12 of 40 · about 1h 30m left')).toBeTruthy();
    expect(screen.queryByTestId('generate-action')).toBeNull();
    await fireEvent.press(screen.getByTestId('generate-cancel'));
    await waitFor(() => expect(mockCancel).toHaveBeenCalledWith(7));
    expect(await screen.findByText('Stopping')).toBeTruthy();
  });

  it('says why a parked job stopped, and to open the console', async () => {
    mockBridgeJobs.mockResolvedValue([
      bridgeJob({
        state: 'needs_attention',
        error: 'budget exceeded',
        progress: { step: 'synthesizing', park: { code: 'budget_exceeded' } },
      }),
    ]);
    await mount();
    expect(await screen.findByText('Generating is paused')).toBeTruthy();
    expect(screen.getByText('The Bridge reached its spending limit.')).toBeTruthy();
    expect(screen.getByText('Open the console to fix it.')).toBeTruthy();
  });

  // Bridge Phase 1d: a book with no chapter markers gets its chapters from the narration.
  it('words the chapter detection stage', async () => {
    mockBridgeJobs.mockResolvedValue([bridgeJob({ progress: { stage: 'chapter_detecting' } })]);
    await mount();
    expect(await screen.findByText('Finding the chapters in the narration')).toBeTruthy();
  });

  // No chapter headings were heard with confidence: a person decides what to do.
  it('says the Bridge could not find the chapters, and to open the console', async () => {
    mockBridgeJobs.mockResolvedValue([
      bridgeJob({
        state: 'needs_attention',
        progress: { stage: 'chapter_detecting', park: { code: 'chapters_not_detected' } },
      }),
    ]);
    await mount();
    expect(await screen.findByText('Generating is paused')).toBeTruthy();
    expect(
      screen.getByText("The Bridge couldn't find the chapters in the narration."),
    ).toBeTruthy();
    expect(screen.getByText('Open the console to fix it.')).toBeTruthy();
  });

  // A code this player doesn't know yet: the Bridge's own hint says why, not a generic line.
  it("shows the Bridge's own hint for a park code it doesn't know", async () => {
    mockBridgeJobs.mockResolvedValue([
      bridgeJob({
        state: 'needs_attention',
        progress: {
          step: 'asr',
          park: { code: 'disk_full', hint: 'The library disk is full. Free some space.' },
        },
      }),
    ]);
    await mount();
    expect(await screen.findByText('Generating is paused')).toBeTruthy();
    expect(screen.getByText('The library disk is full. Free some space.')).toBeTruthy();
  });

  // The Bridge takes a book waiting for a worker on once one connects: nothing to fix.
  it('says a job waiting for a worker carries on by itself', async () => {
    mockBridgeJobs.mockResolvedValue([
      bridgeJob({
        state: 'needs_attention',
        progress: { step: 'asr', park: { code: 'asr_worker_waiting' } },
      }),
    ]);
    await mount();
    expect(await screen.findByText('Waiting for a transcription worker to connect.')).toBeTruthy();
    expect(screen.getByText('It carries on by itself.')).toBeTruthy();
    expect(screen.queryByText('Open the console to fix it.')).toBeNull();
  });

  // The server counts a short outage of the agent container as a park that resumes by
  // itself (transientParks): with no time to name, it says so, not "open the console".
  it('says a job waiting for the agent carries on by itself', async () => {
    mockBridgeJobs.mockResolvedValue([
      bridgeJob({
        state: 'needs_attention',
        progress: { step: 'synthesizing', park: { code: 'agent_unavailable' } },
      }),
    ]);
    await mount();
    expect(await screen.findByText("The AI agent isn't available.")).toBeTruthy();
    expect(screen.getByText('It carries on by itself.')).toBeTruthy();
    expect(screen.queryByText('Open the console to fix it.')).toBeNull();
  });

  // A refused credential reads the same but waits for a person to replace it.
  it('sends a refused agent credential to the console', async () => {
    mockBridgeJobs.mockResolvedValue([
      bridgeJob({
        state: 'needs_attention',
        progress: { step: 'synthesizing', park: { code: 'agent_credential_refused' } },
      }),
    ]);
    await mount();
    expect(await screen.findByText("The AI agent isn't available.")).toBeTruthy();
    expect(screen.getByText('Open the console to fix it.')).toBeTruthy();
    expect(screen.queryByText('It carries on by itself.')).toBeNull();
  });

  // The Bridge couldn't ask the server whether the book is still to be shared: it asks
  // again by itself and carries on once the server answers, so nothing to fix.
  it('says a job waiting to confirm its share carries on by itself', async () => {
    mockBridgeJobs.mockResolvedValue([
      bridgeJob({
        state: 'needs_attention',
        progress: {
          step: 'contributing',
          park: { code: 'share_unconfirmed', hint: 'the server could not be reached' },
        },
      }),
    ]);
    await mount();
    expect(
      await screen.findByText(
        'Waiting to confirm this book is still to be shared. Nothing more is shared until then.',
      ),
    ).toBeTruthy();
    expect(screen.getByText('It carries on by itself.')).toBeTruthy();
  });

  // A spent monthly budget resumes when the month turns: a bare time would read as today.
  it('names the day a park resumes by itself when that is not today', async () => {
    const later = new Date(Date.now() + 3 * 24 * 3600_000);
    mockBridgeJobs.mockResolvedValue([
      bridgeJob({
        state: 'needs_attention',
        progress: { park: { code: 'budget_exceeded', retry_at: later.toISOString() } },
      }),
    ]);
    await mount();
    expect(await screen.findByText(/^It tries again by itself on .+ at .+\.$/)).toBeTruthy();
    expect(screen.queryByText(/^It tries again by itself at /)).toBeNull();
  });

  // The book page renders the status for everyone; once the person may not generate
  // (the Bridge went offline: the flag is off) a cached job could neither move nor be
  // cancelled from here, so it isn't shown.
  it('shows no cached job to someone who may not generate here', async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    queryClients.push(qc);
    qc.setQueryData(qk.bridgeJobs('c1', 1, TARGET.path), [bridgeJob({ path: TARGET.path })]);
    const model: GenerateModel = {
      target: TARGET,
      allowed: false,
      offer: null,
      covered: false,
      confirming: false,
      setConfirming: jest.fn(),
      queue: jest.fn(async () => false),
      queueing: false,
      cancel: jest.fn(),
      cancelling: false,
      retry: jest.fn(),
    };
    await mountWithPortal(
      <QueryClientProvider client={qc}>
        <GenerateStatus model={model} />
      </QueryClientProvider>,
    );
    expect(screen.queryByTestId('generate-status')).toBeNull();
    expect(mockBridgeJobs).not.toHaveBeenCalled();
  });

  it('cancels a job that already ended without saying to try again', async () => {
    const running = bridgeJob({ id: 7, path: TARGET.path });
    mockBridgeJobs.mockResolvedValueOnce([running]);
    mockBridgeJobs.mockResolvedValue([{ ...running, state: 'done' }]);
    mockCancel.mockRejectedValue(new ApiError(409, 'the job has already finished', 'finished'));
    await mount();
    await fireEvent.press(await screen.findByTestId('generate-cancel'));
    await waitFor(() => expect(mockCancel).toHaveBeenCalledWith(7));
    await waitFor(() => expect(screen.queryByTestId('generate-status')).toBeNull());
    expect(mockToast).not.toHaveBeenCalled();
  });

  it('shows a failure with its error, and Try again queues this book again', async () => {
    mockBridgeJobs.mockResolvedValue([
      bridgeJob({ state: 'failed', path: TARGET.path, error: 'agent output failed validation' }),
    ]);
    await mount();
    expect(await screen.findByText('Generating failed')).toBeTruthy();
    expect(screen.getByText('agent output failed validation')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('generate-retry'));
    await waitFor(() => expect(mockQueue).toHaveBeenCalledTimes(1));
    expect(mockQueue.mock.calls[0][0]).toMatchObject({ path: 'Saga/Book 3' });
  });
});

// A revoked token: `/server` answers anyone, so only the estimate's own read is refused.
// Its Retry could never work: Reconnect closes the confirmation, then opens the sign-in.
describe("the estimate's 401", () => {
  it('offers Reconnect, closing the confirmation first', async () => {
    mockEstimate.mockRejectedValue(new ApiError(401, 'unauthorized'));
    await mount();
    await fireEvent.press(await screen.findByTestId('generate-action'));
    expect(await screen.findByText('Sign in again to Hearthside')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    await fireEvent.press(screen.getByRole('button', { name: 'Reconnect' }));
    expect(screen.queryByTestId('generate-confirm')).toBeNull();
    expect(mockReconnect).toHaveBeenCalledWith(expect.objectContaining({ id: 'c1' }));
  });
});
