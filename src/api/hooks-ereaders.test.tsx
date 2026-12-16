import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import type { ReactNode } from 'react';

import { ApiError } from '@/api/client';
import type {
  Capabilities,
  HouseholdMembers,
  ReaderToken,
  ReaderTokensResponse,
  ServerInfo,
} from '@/api/types';
import { householdMember } from '@/testing/household-fixtures';
import { notifyQueriesSynchronously } from '@/testing/query-notify';

// The e-reader token hooks (v2.8.0 B3) ask only a server that advertises `kosync`: an
// older server is never called, and a write to it rejects with a CapabilityError
// (CROSS-REPO §15). The provider is mocked to resolve each connection id to its own stub
// client (no id = 's.1').
const kobo: ReaderToken = {
  id: 41,
  name: 'Kobo Clara',
  created_at: '2026-12-21T10:00:00Z',
  last_seen: null,
};
const kindle: ReaderToken = { ...kobo, id: 42, name: 'Kindle' };
const mine: ReaderTokensResponse = {
  username: 'ann',
  kosync_path: '/kosync',
  opds_path: '/opds',
  readers: [kobo, kindle],
};
const members: HouseholdMembers = { allowed: true, max: 6, members: [householdMember()] };

function makeClient() {
  return {
    serverInfo: jest.fn(),
    readerTokens: jest.fn(async () => mine),
    createReaderToken: jest.fn(async (name: string) => ({
      secret: 'abcdefghijklmnopqrst',
      username: 'ann',
      kosync_path: '/kosync',
      opds_path: '/opds',
      reader: { ...kobo, name },
    })),
    revokeReaderToken: jest.fn(async () => undefined),
    memberReaderTokens: jest.fn(async () => [kobo]),
    revokeMemberReaderToken: jest.fn(async () => undefined),
  };
}
type StubClient = ReturnType<typeof makeClient>;
const mockClients: Record<string, StubClient> = {};
jest.mock('@/api/provider', () => ({
  queryClient: undefined,
  useApi: (id?: string) => mockClients[id ?? 's.1'],
  useApis: () => [],
  useCid: (id?: string) => id ?? 's.1',
  useOptionalApi: (id?: string) => mockClients[id ?? 's.1'] ?? null,
}));
jest.mock('@/api/reachability', () => ({ noteFailure: jest.fn() }));
jest.mock('@/playback/progress-sync', () => ({
  bookPlace: jest.fn(async () => null),
  saveProgress: jest.fn(async () => {}),
  getDeviceId: jest.fn(async () => 'dev-1'),
}));

/* eslint-disable import/first */
import {
  CapabilityError,
  qk,
  useCapability,
  useCreateReaderToken,
  useMemberReaderTokens,
  useReaderTokens,
  useRevokeMemberReaderToken,
  useRevokeReaderToken,
} from '@/api/hooks';
import { type Connection, useSession } from '@/stores/session';
/* eslint-enable import/first */

function serverWith(caps: Partial<Capabilities>): ServerInfo {
  return {
    name: 'S',
    server_id: 's',
    version: '2.8.0',
    api: 'v1',
    capabilities: {
      admin_ui: true,
      web_player: true,
      transcode: false,
      upload: false,
      websocket: false,
      ...caps,
    },
    auth: { methods: [] },
  };
}

notifyQueriesSynchronously();

const queryClients: QueryClient[] = [];

async function mount<T>(caps: Partial<Capabilities>, useHooks: () => T) {
  mockClients['s.1'] = makeClient();
  mockClients['s.1'].serverInfo.mockResolvedValue(serverWith(caps));
  const qc = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity },
      mutations: { gcTime: Infinity },
    },
  });
  queryClients.push(qc);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  return { ...(await renderHook(useHooks, { wrapper })), qc };
}

const connection = (id: string, serverId: string, userId = 1): Connection =>
  ({
    id,
    serverId,
    serverUrl: 'https://h',
    name: 'S',
    user: { id: userId },
  }) as unknown as Connection;

afterEach(() => {
  for (const qc of queryClients.splice(0)) qc.clear();
  for (const id of Object.keys(mockClients)) delete mockClients[id];
  useSession.setState({ connections: [] });
  jest.clearAllMocks();
});

async function run(m: { mutateAsync: (vars: never) => Promise<unknown> }, vars: unknown) {
  let error: unknown;
  await act(async () => {
    await m.mutateAsync(vars as never).catch((e: unknown) => (error = e));
  });
  return { error };
}

const stale = (qc: QueryClient, key: readonly unknown[]) =>
  qc.getQueryState(key)?.isInvalidated === true;

describe('e-reader token queries', () => {
  it('ask nothing, even on refetch, of a server without kosync', async () => {
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { result } = await mount({ api_keys: true }, () => ({
        mine: useReaderTokens(),
        member: useMemberReaderTokens(12),
        known: useCapability('kosync'),
      }));
      await waitFor(() => expect(result.current.known).toBe(false));
      const [a, b] = await act(async () =>
        Promise.all([result.current.mine.refetch(), result.current.member.refetch()]),
      );
      expect(a.isError && b.isError).toBe(true);
      expect(mockClients['s.1'].readerTokens).not.toHaveBeenCalled();
      expect(mockClients['s.1'].memberReaderTokens).not.toHaveBeenCalled();
    } finally {
      quiet.mockRestore();
    }
  });

  it('ask a server with kosync, on connection-scoped keys', async () => {
    const { result, qc } = await mount({ kosync: true }, () => ({
      mine: useReaderTokens(),
      member: useMemberReaderTokens(12),
    }));
    await waitFor(() => {
      expect(result.current.mine.isSuccess).toBe(true);
      expect(result.current.member.isSuccess).toBe(true);
    });
    expect(mockClients['s.1'].memberReaderTokens).toHaveBeenCalledWith(12, expect.anything());
    expect(qc.getQueryData(qk.readerTokens('s.1'))).toEqual(mine);
    expect(qc.getQueryData(qk.memberReaderTokens('s.1', 12))).toEqual([kobo]);
  });
});

describe('e-reader token writes', () => {
  const cases = [
    {
      name: 'useCreateReaderToken',
      useHook: useCreateReaderToken,
      vars: 'Kobo',
      method: 'createReaderToken',
    },
    {
      name: 'useRevokeReaderToken',
      useHook: useRevokeReaderToken,
      vars: 41,
      method: 'revokeReaderToken',
    },
    {
      name: 'useRevokeMemberReaderToken',
      useHook: useRevokeMemberReaderToken,
      vars: { id: 12, tokenId: 41 },
      method: 'revokeMemberReaderToken',
    },
  ] as const;

  it.each(cases)(
    '$name rejects with a CapabilityError, sending nothing, without kosync',
    async ({ useHook, vars, method }) => {
      const { result } = await mount({ api_keys: true }, () => ({
        m: useHook() as { mutateAsync: (vars: never) => Promise<unknown> },
        known: useCapability('kosync'),
      }));
      await waitFor(() => expect(result.current.known).toBe(false));
      const { error } = await run(result.current.m, vars);
      expect(error).toBeInstanceOf(CapabilityError);
      expect(error).toMatchObject({ capability: 'kosync', unknown: false });
      expect(mockClients['s.1'][method]).not.toHaveBeenCalled();
    },
  );

  /** Mount `useHook` on a server with kosync, with every token list cached: this
   * connection's (person 1, the owner) and another one's on the same server (member 12
   * signed in here) and on another server, each with its cards of persons 1 and 12. */
  async function mountCached<T>(useHook: () => T) {
    useSession.setState({
      connections: [connection('s.1', 's'), connection('s.12', 's', 12), connection('t.1', 't')],
    });
    const mounted = await mount({ kosync: true }, () => ({
      m: useHook() as { mutateAsync: (vars: never) => Promise<unknown> },
      known: useCapability('kosync'),
    }));
    await waitFor(() => expect(mounted.result.current.known).toBe(true));
    const { qc } = mounted;
    for (const id of ['s.1', 's.12', 't.1']) {
      qc.setQueryData(qk.readerTokens(id), mine);
      qc.setQueryData(qk.memberReaderTokens(id, 1), [kobo]);
      qc.setQueryData(qk.memberReaderTokens(id, 12), [kobo, kindle]);
    }
    qc.setQueryData(qk.householdMembers('s.1'), members);
    return mounted;
  }

  it('making one reads the token lists again on every connection here to that server', async () => {
    const { result, qc } = await mountCached(useCreateReaderToken);
    await run(result.current.m, 'Kobo Clara');
    expect(mockClients['s.1'].createReaderToken).toHaveBeenCalledWith('Kobo Clara');
    for (const id of ['s.1', 's.12']) {
      expect(stale(qc, qk.readerTokens(id))).toBe(true);
      // The writer's (person 1's) card, not another member's.
      expect(stale(qc, qk.memberReaderTokens(id, 1))).toBe(true);
      expect(stale(qc, qk.memberReaderTokens(id, 12))).toBe(false);
    }
    // Another server's lists are not this write's.
    expect(stale(qc, qk.readerTokens('t.1'))).toBe(false);
    expect(stale(qc, qk.memberReaderTokens('t.1', 1))).toBe(false);
  });

  it("drops the made token's answer (its secret) once nothing watches the write", async () => {
    const { result, qc } = await mountCached(useCreateReaderToken);
    await run(result.current.m, 'Kobo Clara');
    const holdsSecret = () =>
      qc
        .getMutationCache()
        .getAll()
        .some((m) => (m.state.data as { secret?: string } | undefined)?.secret !== undefined);
    expect(holdsSecret()).toBe(true);
    await act(async () => (result.current.m as unknown as { reset: () => void }).reset());
    await waitFor(() => expect(holdsSecret()).toBe(false));
  });

  it('a refused make (409 reader_limit) still reads the lists again', async () => {
    const { result, qc } = await mountCached(useCreateReaderToken);
    mockClients['s.1'].createReaderToken.mockRejectedValueOnce(
      new ApiError(409, 'limit', 'reader_limit'),
    );
    const { error } = await run(result.current.m, 'Kindle');
    expect(error).toMatchObject({ status: 409, code: 'reader_limit' });
    expect(stale(qc, qk.readerTokens('s.1'))).toBe(true);
  });

  it('ending one takes it off the list at once, and reads the lists again', async () => {
    const { result, qc } = await mountCached(useRevokeReaderToken);
    await run(result.current.m, 41);
    expect(mockClients['s.1'].revokeReaderToken).toHaveBeenCalledWith(41);
    const cached = qc.getQueryData<ReaderTokensResponse>(qk.readerTokens('s.1'));
    expect(cached?.readers.map((r) => r.id)).toEqual([42]);
    expect(stale(qc, qk.readerTokens('s.1'))).toBe(true);
    // The owner's card of the writer, on the owner's connection here.
    expect(stale(qc, qk.memberReaderTokens('s.12', 1))).toBe(true);
  });

  it("ending a member's takes it off their list at once; the members list stays", async () => {
    const { result, qc } = await mountCached(useRevokeMemberReaderToken);
    await run(result.current.m, { id: 12, tokenId: 41 });
    expect(mockClients['s.1'].revokeMemberReaderToken).toHaveBeenCalledWith(12, 41);
    expect(qc.getQueryData<ReaderToken[]>(qk.memberReaderTokens('s.1', 12))).toEqual([kindle]);
    // The member's own Account page here lists it too; another member's card stays.
    expect(stale(qc, qk.readerTokens('s.12'))).toBe(true);
    expect(stale(qc, qk.memberReaderTokens('s.1', 1))).toBe(false);
    expect(stale(qc, qk.householdMembers('s.1'))).toBe(false);
  });

  it("a refused end of a member's (404) reads their list and the members list again", async () => {
    const { result, qc } = await mountCached(useRevokeMemberReaderToken);
    mockClients['s.1'].revokeMemberReaderToken.mockRejectedValueOnce(
      new ApiError(404, 'member not found'),
    );
    const { error } = await run(result.current.m, { id: 12, tokenId: 41 });
    expect(error).toMatchObject({ status: 404 });
    expect(qc.getQueryData<ReaderToken[]>(qk.memberReaderTokens('s.1', 12))).toEqual([
      kobo,
      kindle,
    ]);
    expect(stale(qc, qk.memberReaderTokens('s.1', 12))).toBe(true);
    expect(stale(qc, qk.householdMembers('s.1'))).toBe(true);
  });
});
