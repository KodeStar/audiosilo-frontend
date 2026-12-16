import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react-native';

import { ApiError } from '@/api/client';
import type {
  Capabilities,
  ReaderToken,
  ReaderTokensResponse,
  ServerAddresses,
  ServerInfo,
  User,
} from '@/api/types';
import { mountWithPortal } from '@/testing/render-overlay';

// The E-readers card (v2.8.0 B3) over the real hooks and a real query client: the
// connection's stub client answers /server and the e-reader token routes.
const kobo: ReaderToken = {
  id: 41,
  name: 'Kobo Clara',
  created_at: '2026-12-21T10:00:00Z',
  last_seen: null,
};
const kindle: ReaderToken = {
  id: 42,
  name: 'Kindle',
  created_at: '2026-12-20T10:00:00Z',
  last_seen: new Date(Date.now() - 2 * 3600_000).toISOString(),
};
const SECRET = 'abcdefghijklmnopqrst';

let mockCaps: Partial<Capabilities>;
let mockReaders: ReaderToken[];
function makeClient() {
  return {
    baseUrl: 'http://192.168.1.5:8080',
    serverInfo: jest.fn(async (): Promise<ServerInfo> => ({
      name: 'Home',
      server_id: 's',
      version: '2.8.0',
      api: 'v1',
      capabilities: {
        admin_ui: true,
        web_player: true,
        transcode: false,
        upload: false,
        websocket: false,
        ...mockCaps,
      },
      auth: { methods: [] },
    })),
    readerTokens: jest.fn(async (): Promise<ReaderTokensResponse> => ({
      username: 'evie',
      kosync_path: '/kosync',
      opds_path: '/opds',
      readers: mockReaders,
    })),
    createReaderToken: jest.fn(async (name: string) => ({
      secret: SECRET,
      username: 'evie',
      kosync_path: '/kosync',
      opds_path: '/opds',
      reader: { ...kobo, id: 43, name },
    })),
    revokeReaderToken: jest.fn(async (id: number) => {
      mockReaders = mockReaders.filter((r) => r.id !== id);
    }),
  };
}
let mockClient: ReturnType<typeof makeClient>;
jest.mock('@/api/provider', () => ({
  queryClient: undefined,
  useApi: () => mockClient,
  useApis: () => [],
  useCid: (id?: string) => id ?? 's.1',
  useOptionalApi: () => mockClient,
}));
jest.mock('@/api/reachability', () => ({ noteFailure: jest.fn() }));
jest.mock('@/playback/progress-sync', () => ({
  bookPlace: jest.fn(async () => null),
  saveProgress: jest.fn(async () => {}),
  getDeviceId: jest.fn(async () => 'dev-1'),
}));

/* eslint-disable import/first */
import { type Connection, useSession } from '@/stores/session';

import { EreadersCard } from './ereaders-card';
/* eslint-enable import/first */

const evie = (over: Partial<User> = {}): User => ({
  id: 12,
  username: 'evie',
  role: 'user',
  disabled: false,
  has_password: true,
  has_recovery: false,
  ...over,
});

let qc: QueryClient;
async function mount(user: User = evie(), addresses?: ServerAddresses) {
  useSession.setState({
    connections: [
      {
        id: 's.1',
        serverId: 's',
        name: 'Home',
        serverUrl: 'http://192.168.1.5:8080',
        token: 't',
        user,
        addresses,
      } as unknown as Connection,
    ],
  });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await mountWithPortal(
    <QueryClientProvider client={qc}>
      <EreadersCard connectionId="s.1" />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(mockClient.serverInfo).toHaveBeenCalled());
}

/** Name an e-reader in the Connect dialog and connect it. */
async function connect(name: string) {
  await fireEvent.press(await screen.findByTestId('ereaders-connect'));
  await fireEvent.changeText(screen.getByTestId('ereaders-name'), name);
  await fireEvent.press(screen.getByTestId('ereaders-connect-confirm'));
}

beforeEach(() => {
  mockCaps = { kosync: true, opds: true };
  mockReaders = [kobo, kindle];
  mockClient = makeClient();
});

afterEach(() => {
  qc?.clear();
  useSession.setState({ connections: [] });
});

describe('EreadersCard', () => {
  // Whether the card shows (kosync, no demo account) is the Account page's
  // (`ereadersShown`, account-section.test.tsx); the list still asks only a kosync server.
  it('never asks a server without kosync for the list', async () => {
    mockCaps = { api_keys: true };
    await mount();
    await waitFor(() => expect(qc.getQueryData(['server', 's.1'])).toBeDefined());
    expect(mockClient.readerTokens).not.toHaveBeenCalled();
  });

  it("lists a kid's tokens with when each was made and last synced", async () => {
    await mount(evie({ member_kind: 'kid' }));
    expect(await screen.findByText('Kobo Clara')).toBeTruthy();
    expect(screen.getByText('E-readers')).toBeTruthy();
    expect(screen.getByText(/^Made .* · Not used yet$/)).toBeTruthy();
    expect(screen.getByText(/^Made .* · Last synced 2 hours ago$/)).toBeTruthy();
  });

  it('says when there are none yet', async () => {
    mockReaders = [];
    await mount();
    expect(await screen.findByTestId('ereaders-empty')).toBeTruthy();
    expect(screen.getByText('No e-readers connected yet.')).toBeTruthy();
  });

  it('shows what KOReader is set up with once, on the away address', async () => {
    await mount(evie(), { home: 'http://192.168.1.5:8080', away: 'https://books.example' });
    await connect('  Kobo Clara  ');
    expect(mockClient.createReaderToken).toHaveBeenCalledWith('Kobo Clara');
    const made = await screen.findByTestId('ereader-made');
    expect(within(made).getByText('Connect Kobo Clara')).toBeTruthy();
    expect(screen.getByTestId('ereader-made-username')).toHaveTextContent('evie');
    expect(screen.getByTestId('ereader-made-token')).toHaveTextContent(SECRET);
    expect(screen.getByTestId('ereader-made-sync')).toHaveTextContent(
      'https://books.example/kosync',
    );
    expect(screen.getByTestId('ereader-made-opds')).toHaveTextContent('https://books.example/opds');
    expect(within(made).getByText('Shown once')).toBeTruthy();
    // KOReader's own labels (2026.07.1), in English in every language.
    expect(
      within(made).getByText(
        /Choose Register \/ Login, enter the username and the token, then choose Login\./,
      ),
    ).toBeTruthy();
    expect(within(made).getByText(/turn on Automatically keep documents in sync\./)).toBeTruthy();

    // Dismissed, the secret is gone: nothing on screen holds it.
    await fireEvent.press(screen.getByTestId('ereader-made-done'));
    await waitFor(() => expect(screen.queryByTestId('ereader-made')).toBeNull());
    expect(screen.queryByText(SECRET)).toBeNull();
  });

  it('uses the address this device reaches the server at without an away address', async () => {
    await mount(evie(), { home: 'http://192.168.1.5:8080' });
    await connect('Kobo Clara');
    expect(await screen.findByTestId('ereader-made-sync')).toHaveTextContent(
      'http://192.168.1.5:8080/kosync',
    );
  });

  it('shows no catalog address on a server without opds', async () => {
    mockCaps = { kosync: true };
    await mount();
    await connect('Kobo Clara');
    expect(await screen.findByTestId('ereader-made-sync')).toBeTruthy();
    expect(screen.queryByTestId('ereader-made-opds')).toBeNull();
  });

  it('says the limit in its own words when the server refuses an 11th', async () => {
    mockClient.createReaderToken.mockRejectedValueOnce(
      new ApiError(409, 'you have the most e-reader tokens', 'reader_limit'),
    );
    await mount();
    await connect('Kindle 2');
    expect(await screen.findByText('You have 10 e-readers connected. End one first.')).toBeTruthy();
    expect(screen.queryByTestId('ereader-made')).toBeNull();
  });

  it("says another refusal plainly, never the server's words", async () => {
    mockClient.createReaderToken.mockRejectedValueOnce(new ApiError(500, 'database is locked'));
    await mount();
    await connect('Kindle 2');
    expect(await screen.findByText("Couldn't connect an e-reader. Try again.")).toBeTruthy();
    expect(screen.queryByText('database is locked')).toBeNull();
  });

  it('refuses a name over 100 characters before asking', async () => {
    await mount();
    await fireEvent.press(await screen.findByTestId('ereaders-connect'));
    await fireEvent.changeText(screen.getByTestId('ereaders-name'), 'x'.repeat(101));
    expect(screen.getByText('Use at most 100 characters.')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('ereaders-connect-confirm'));
    expect(mockClient.createReaderToken).not.toHaveBeenCalled();
  });

  it('ends one after a confirmation, and its row goes', async () => {
    await mount();
    await fireEvent.press(await screen.findByRole('button', { name: 'End Kobo Clara' }));
    expect(screen.getByText('End Kobo Clara?')).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'End' }));
    expect(mockClient.revokeReaderToken).toHaveBeenCalledWith(41);
    await waitFor(() => expect(screen.queryByText('Kobo Clara')).toBeNull());
    expect(screen.getByText('Kindle')).toBeTruthy();
  });

  it('says a list it could not read, with Retry', async () => {
    mockClient.readerTokens.mockRejectedValueOnce(new ApiError(500, 'database is locked'));
    await mount();
    const failed = await screen.findByTestId('ereaders-error');
    expect(within(failed).getByText("Couldn't load your e-readers.")).toBeTruthy();
    await fireEvent.press(within(failed).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Kobo Clara')).toBeTruthy();
  });

  it('forgets a refusal when the Connect dialog opens again', async () => {
    mockClient.createReaderToken.mockRejectedValueOnce(
      new ApiError(409, 'you have the most e-reader tokens', 'reader_limit'),
    );
    await mount();
    await connect('Kindle 2');
    expect(await screen.findByText('You have 10 e-readers connected. End one first.')).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Cancel' }));
    await fireEvent.press(screen.getByTestId('ereaders-connect'));
    await waitFor(() =>
      expect(screen.queryByText('You have 10 e-readers connected. End one first.')).toBeNull(),
    );
  });

  it("says the first end's failure when a second End follows before it is answered", async () => {
    let fail: (e: unknown) => void = () => {};
    mockClient.revokeReaderToken.mockImplementationOnce(
      () => new Promise<void>((_, reject) => (fail = reject)),
    );
    await mount();
    await fireEvent.press(await screen.findByRole('button', { name: 'End Kobo Clara' }));
    await fireEvent.press(screen.getByRole('button', { name: 'End' }));
    await fireEvent.press(screen.getByRole('button', { name: 'End Kindle' }));
    await fireEvent.press(screen.getByRole('button', { name: 'End' }));
    await act(async () => fail(new ApiError(500, 'boom')));
    expect(await screen.findByText("Couldn't end Kobo Clara. It still syncs.")).toBeTruthy();
    await waitFor(() => expect(mockClient.revokeReaderToken).toHaveBeenCalledWith(42));
  });

  it('says an end that failed: the token still syncs', async () => {
    mockClient.revokeReaderToken.mockRejectedValueOnce(new ApiError(500, 'boom'));
    await mount();
    await fireEvent.press(await screen.findByRole('button', { name: 'End Kobo Clara' }));
    await fireEvent.press(screen.getByRole('button', { name: 'End' }));
    expect(await screen.findByText("Couldn't end Kobo Clara. It still syncs.")).toBeTruthy();
    expect(screen.getByText('Kobo Clara')).toBeTruthy();
  });
});
