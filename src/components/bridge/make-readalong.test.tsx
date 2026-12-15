import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, screen, waitFor } from '@testing-library/react-native';
import { useEffect, useState } from 'react';

import type { BridgeJob, BridgeJobRequest, ReadalongEstimate, ServerInfo, User } from '@/api/types';

// "Make read-along" end to end over the real hooks, against a stand-in client: who sees
// it, the confirmation's estimate and its holds, the queued job, its status.
const mockServerInfo = jest.fn<Promise<ServerInfo>, []>();
const mockBridgeJobs = jest.fn<Promise<BridgeJob[]>, [number, string]>();
const mockEstimate = jest.fn<Promise<ReadalongEstimate>, [number, string]>();
const mockQueue = jest.fn<Promise<BridgeJob>, [BridgeJobRequest]>();
jest.mock('@/api/provider', () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('@/testing/api-provider-mock').apiProviderMock({
    c1: {
      serverInfo: () => mockServerInfo(),
      bridgeJobs: (lib: number, path: string) => mockBridgeJobs(lib, path),
      readalongEstimate: (lib: number, path: string) => mockEstimate(lib, path),
      queueBridgeJob: (job: BridgeJobRequest) => mockQueue(job),
      cancelBridgeJob: jest.fn(),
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
jest.mock('expo-router', () => ({ useIsFocused: () => true }));
const mockReconnect = jest.fn();
jest.mock('@/components/layout/reconnect-banner', () => ({
  ...jest.requireActual('@/components/layout/reconnect-banner'),
  reconnectConnection: (c: unknown) => mockReconnect(c),
}));

/* eslint-disable import/first */
import { ApiError } from '@/api/client';
import { READALONG_ALIGN } from '@/lib/bridge-jobs';
import { formatLongDate } from '@/lib/format';
import { useSession } from '@/stores/session';
import {
  ADMIN,
  bridgeJob,
  bridgeServer,
  NARRATION_EBOOK,
  narrationEstimate,
  readalongEstimate,
  TRANSCRIPT_UNTIL,
} from '@/testing/bridge-fixtures';
import { notifyQueriesSynchronously } from '@/testing/query-notify';
import { mountWithPortal } from '@/testing/render-overlay';

import { MakeReadalongOffer } from './make-readalong';
/* eslint-enable import/first */

notifyQueriesSynchronously();

const TARGET = { connectionId: 'c1', libraryId: 1, path: 'London/Call of the Wild' };
const OTHER = { connectionId: 'c1', libraryId: 1, path: 'London/White Fang' };
const SERVER = bridgeServer({
  capabilities: { ...bridgeServer().capabilities, readalong: true },
  bridge: { version: '0.5.0', features: ['sidecars', 'readalong'] },
});

/** A Bridge that also makes read-alongs from the narration (Phase 3d). */
const NARRATION_SERVER = {
  ...SERVER,
  bridge: { version: '0.9.0', features: ['sidecars', 'readalong', 'readalong_narration'] },
};

const estimate = (over: Partial<ReadalongEstimate> = {}): ReadalongEstimate =>
  readalongEstimate({ ebook: { path: 'London/Call of the Wild/call.epub', size: 9 }, ...over });

function signIn(user: User) {
  useSession.setState({
    connections: [{ id: 'c1', name: 'Hearthside', serverUrl: 'https://h', token: 't', user }],
  } as never);
}

/** The offer for the playing book, which `playing` changes (another book starts in place):
 * a book with an ebook of its own unless `offerProps` says otherwise. */
let playing: (target: typeof TARGET) => void = () => {};
let offerProps = { canMake: true, narrationEbook: false };
function Offer() {
  const [target, setTarget] = useState(TARGET);
  useEffect(() => {
    playing = setTarget;
  }, []);
  return <MakeReadalongOffer target={target} {...offerProps} title="The Call of the Wild" />;
}

const queryClients: QueryClient[] = [];
async function mount() {
  const qc = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity },
      mutations: { gcTime: Infinity },
    },
  });
  queryClients.push(qc);
  await mountWithPortal(
    <QueryClientProvider client={qc}>
      <Offer />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  for (const qc of queryClients.splice(0)) qc.clear();
});

beforeEach(() => {
  jest.clearAllMocks();
  offerProps = { canMake: true, narrationEbook: false };
  signIn(ADMIN);
  mockServerInfo.mockResolvedValue(SERVER);
  mockBridgeJobs.mockResolvedValue([]);
  mockEstimate.mockResolvedValue(estimate());
  mockQueue.mockImplementation(async (job) =>
    bridgeJob({ id: 7, kind: job.kind, state: 'queued', library_id: 1, path: job.path }),
  );
});

describe('who sees "Make read-along"', () => {
  it('offers it to an admin whose Bridge makes maps', async () => {
    await mount();
    expect(await screen.findByTestId('readalong-make')).toBeTruthy();
  });

  it('hides it from a non-admin, never asking for their jobs', async () => {
    signIn({ ...ADMIN, role: 'user' });
    await mount();
    await waitFor(() => expect(mockServerInfo).toHaveBeenCalled());
    expect(screen.queryByTestId('readalong-make')).toBeNull();
    expect(mockBridgeJobs).not.toHaveBeenCalled();
  });

  it('hides it where the Bridge does not offer read-along', async () => {
    mockServerInfo.mockResolvedValue(
      bridgeServer({
        capabilities: { ...SERVER.capabilities },
        bridge: { version: '0.4.0', features: ['sidecars'] },
      }),
    );
    await mount();
    await waitFor(() => expect(mockServerInfo).toHaveBeenCalled());
    expect(screen.queryByTestId('readalong-make')).toBeNull();
  });

  it("shows a running job's status in its place", async () => {
    mockBridgeJobs.mockResolvedValue([
      bridgeJob({
        kind: READALONG_ALIGN,
        state: 'running',
        progress: { step: 'readalong_aligning', done: 3, total: 7 },
      }),
    ]);
    await mount();
    expect(await screen.findByText('Making the read-along')).toBeTruthy();
    expect(screen.getByText(/Lining the text up with the narration/)).toBeTruthy();
    expect(screen.queryByTestId('readalong-make')).toBeNull();
  });
});

describe('the confirmation', () => {
  it.each([false, true])(
    'holds confirmation offline and recovers on reconnect (cached estimate: %s)',
    async (cached) => {
      await mount();
      const action = await screen.findByTestId('readalong-make');
      if (cached) {
        await fireEvent.press(action);
        await screen.findByTestId('readalong-estimate');
        await fireEvent.press(screen.getByRole('button', { name: 'Cancel' }));
      }
      try {
        await act(() => onlineManager.setOnline(false));
        await fireEvent.press(screen.getByTestId('readalong-make'));
        expect(
          await screen.findByText("You're offline. Reconnect to queue this job."),
        ).toBeTruthy();
        expect(!!screen.queryByTestId('readalong-estimate')).toBe(cached);
        const confirm = screen.getByTestId('readalong-confirm');
        expect(confirm).toBeDisabled();
        expect(screen.queryByText('Retry')).toBeNull();
        expect(mockQueue).not.toHaveBeenCalled();
        await act(() => onlineManager.setOnline(true));
        await waitFor(() => expect(screen.getByTestId('readalong-confirm')).toBeEnabled());
        expect(mockQueue).not.toHaveBeenCalled();
      } finally {
        await act(() => onlineManager.setOnline(true));
      }
    },
  );

  const open = async () => {
    await mount();
    await fireEvent.press(await screen.findByTestId('readalong-make'));
    await screen.findByTestId('readalong-estimate');
  };

  it('quotes the ebook, the most transcription and no agent, and queues the job', async () => {
    await open();
    expect(screen.getByText('The ebook, call.epub, and the audio')).toBeTruthy();
    expect(screen.getByText(/^Up to /)).toBeTruthy();
    expect(screen.getByText('None: no AI agent is used')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('readalong-confirm'));
    await waitFor(() =>
      expect(mockQueue).toHaveBeenCalledWith({
        kind: READALONG_ALIGN,
        library_id: 1,
        path: TARGET.path,
        params: {},
      }),
    );
    expect(mockToast).toHaveBeenCalledWith({
      title: "Queued. The text appears here when it's done.",
    });
  });

  it.each([
    [{ ebook: null }, 'This book has no ebook to line up with its narration.'],
    [{ writable: false }, /can't write to this library/],
    [
      { open_job: bridgeJob({ kind: 'sidecars.generate', state: 'queued' }) },
      /characters, recaps and description are being generated/,
    ],
    [
      { open_job: bridgeJob({ kind: 'chapters.detect', state: 'running' }) },
      /chapters are still being found/,
    ],
    [
      { open_job: bridgeJob({ kind: READALONG_ALIGN, state: 'queued' }) },
      "This book's read-along is already being made.",
    ],
  ] as const)('holds Make back on %j', async (over, words) => {
    mockEstimate.mockResolvedValue(estimate(over));
    await open();
    expect(screen.getByTestId('readalong-blocked')).toHaveTextContent(words);
    expect(screen.getByTestId('readalong-confirm')).toBeDisabled();
  });

  it('closes when another book plays under it, never queueing that one', async () => {
    await open();
    await act(async () => playing(OTHER));
    expect(screen.queryByTestId('readalong-confirm')).toBeNull();
    // Nor does it open again by itself when the first book is back.
    await act(async () => playing(TARGET));
    expect(screen.queryByTestId('readalong-confirm')).toBeNull();
    expect(mockQueue).not.toHaveBeenCalled();
  });

  it('says a refusal in its own words, keeping the confirmation open', async () => {
    mockQueue.mockRejectedValue(new ApiError(409, 'busy', 'detect_open'));
    await open();
    await fireEvent.press(screen.getByTestId('readalong-confirm'));
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith({
        title: expect.stringMatching(/chapters are still being found/),
      }),
    );
    expect(screen.getByTestId('readalong-confirm')).toBeTruthy();
  });
});

// Phase 3d: a book with no ebook whose library makes its read-along from the narration, and
// the narration ebook made again (the console's `readalongDialogView`).
describe('the confirmation from the narration', () => {
  const open = async () => {
    await mount();
    await fireEvent.press(await screen.findByTestId('readalong-make'));
    await screen.findByTestId('readalong-estimate');
  };

  beforeEach(() => {
    mockServerInfo.mockResolvedValue(NARRATION_SERVER);
    mockEstimate.mockResolvedValue(narrationEstimate());
  });

  it('says the Bridge writes the ebook, using the transcript it kept until when, and queues', async () => {
    await open();
    expect(screen.getByText(/writes an ebook from The Call of the Wild's narration/)).toBeTruthy();
    expect(
      screen.getByText('The audio: the Bridge writes the ebook from its transcript'),
    ).toBeTruthy();
    expect(
      screen.getByText(
        `None: it uses the transcript it kept (until ${formatLongDate(new Date(TRANSCRIPT_UNTIL))})`,
      ),
    ).toBeTruthy();
    expect(screen.queryByTestId('readalong-blocked')).toBeNull();
    await fireEvent.press(screen.getByTestId('readalong-confirm'));
    await waitFor(() =>
      expect(mockQueue).toHaveBeenCalledWith(
        expect.objectContaining({ kind: READALONG_ALIGN, path: TARGET.path, params: {} }),
      ),
    );
  });

  it('says it transcribes again, up to the whole audio, when the Bridge kept none', async () => {
    mockEstimate.mockResolvedValue(
      narrationEstimate({ transcripts: { held: false, until: null } }),
    );
    await open();
    expect(screen.getByText(/^Transcribes again: up to /)).toBeTruthy();
    expect(screen.getByTestId('readalong-confirm')).toBeEnabled();
  });

  it("quotes up to the audio when the Bridge's transcripts aren't known", async () => {
    mockEstimate.mockResolvedValue(narrationEstimate({ transcripts: null }));
    await open();
    expect(screen.getByText(/^Up to /)).toBeTruthy();
    expect(screen.queryByText(/^None: it uses/)).toBeNull();
  });

  it('holds a narration ebook back in its own words once its library is switched off', async () => {
    offerProps = { canMake: true, narrationEbook: true };
    mockEstimate.mockResolvedValue(
      narrationEstimate({ ebook: NARRATION_EBOOK, from_narration: false }),
    );
    await open();
    expect(screen.getByTestId('readalong-blocked')).toHaveTextContent(
      "Read-along from the narration is off for this book's library. An admin can turn it on in the console.",
    );
    expect(screen.getByTestId('readalong-confirm')).toBeDisabled();
  });

  it("says no ebook, not the library's switch, where the Bridge makes none from the narration", async () => {
    mockServerInfo.mockResolvedValue(SERVER);
    offerProps = { canMake: true, narrationEbook: true };
    mockEstimate.mockResolvedValue(
      narrationEstimate({ ebook: NARRATION_EBOOK, from_narration: false }),
    );
    await open();
    expect(screen.getByTestId('readalong-blocked')).toHaveTextContent(
      'This book has no ebook to line up with its narration.',
    );
    expect(screen.getByTestId('readalong-confirm')).toBeDisabled();
  });

  it('makes a narration ebook again while its library is on', async () => {
    offerProps = { canMake: true, narrationEbook: true };
    mockEstimate.mockResolvedValue(narrationEstimate({ ebook: NARRATION_EBOOK }));
    await open();
    expect(
      screen.getByText('The audio: the Bridge writes the ebook from its transcript'),
    ).toBeTruthy();
    await fireEvent.press(screen.getByTestId('readalong-confirm'));
    await waitFor(() => expect(mockQueue).toHaveBeenCalled());
  });

  it("says a narration ebook's no_ebook refusal is its library's switch", async () => {
    offerProps = { canMake: true, narrationEbook: true };
    mockEstimate.mockResolvedValue(narrationEstimate({ ebook: NARRATION_EBOOK }));
    mockQueue.mockRejectedValue(new ApiError(409, 'no ebook', 'no_ebook'));
    await open();
    await fireEvent.press(screen.getByTestId('readalong-confirm'));
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith({
        title: expect.stringMatching(/^Read-along from the narration is off/),
      }),
    );
  });

  it('offers nothing for a book it cannot be made for', async () => {
    offerProps = { canMake: false, narrationEbook: false };
    await mount();
    await waitFor(() => expect(mockBridgeJobs).toHaveBeenCalled());
    expect(screen.queryByTestId('readalong-make')).toBeNull();
  });
});

// A revoked token: `/server` answers anyone, so only the estimate's own read is refused.
// Its Retry could never work: Reconnect closes the confirmation, then opens the sign-in.
describe("the estimate's 401", () => {
  it('offers Reconnect, closing the confirmation first', async () => {
    mockEstimate.mockRejectedValue(new ApiError(401, 'unauthorized'));
    await mount();
    await fireEvent.press(await screen.findByTestId('readalong-make'));
    expect(await screen.findByText('Sign in again to Hearthside')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    await fireEvent.press(screen.getByRole('button', { name: 'Reconnect' }));
    expect(screen.queryByTestId('readalong-confirm')).toBeNull();
    expect(mockReconnect).toHaveBeenCalledWith(expect.objectContaining({ id: 'c1' }));
  });
});
