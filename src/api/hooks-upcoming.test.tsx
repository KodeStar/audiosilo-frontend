import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import type { ReactNode } from 'react';

import { ApiError } from '@/api/client';
import type { Capabilities, ServerInfo, UpcomingResponse } from '@/api/types';
import { notifyQueriesSynchronously } from '@/testing/query-notify';
import { upcomingItem } from '@/testing/upcoming-fixtures';

// Upcoming (Track U2) asks only a connection whose server advertises `upcoming` and whose
// user is not a kid (the route refuses a kid with a 403): every other connection has no
// query function, so it is never asked. The provider is mocked to list the connections of
// `mockConnections` (each with its user), in order, each with its own stub client.
type Stub = { serverInfo: jest.Mock; upcoming: jest.Mock };
type MockConnection = {
  id: string;
  name: string;
  user: { member_kind?: 'kid' };
  serverId?: string;
  serverUrl?: string;
};
const mockClients: Record<string, Stub> = {};
let mockConnections: MockConnection[] = [];
jest.mock('@/api/provider', () => ({
  useApis: () => mockConnections.map((c) => ({ connection: c, client: mockClients[c.id] })),
  useCid: (id?: string) => id ?? mockConnections[0]?.id ?? '',
  useOptionalApi: (id?: string) => mockClients[id ?? mockConnections[0]?.id] ?? null,
}));

/* eslint-disable import/first */
import { useUpcomingAll, useUpcomingEligibility } from '@/api/hooks';
import { useSession } from '@/stores/session';
/* eslint-enable import/first */

function serverWith(id: string, caps: Partial<Capabilities>): ServerInfo {
  return {
    name: id,
    server_id: id,
    version: '2.6.0',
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

type Setup = {
  id: string;
  /** `fail`: the server's `/server` read fails (unreachable, or refusing). */
  caps: Partial<Capabilities> | 'pending' | 'fail' | ApiError;
  kid?: boolean;
  answer?: Partial<UpcomingResponse> | 'fail' | ApiError;
};

async function mount<T>(setups: Setup[], useHook: () => T) {
  mockConnections = setups.map((s) => ({
    id: s.id,
    name: `Server ${s.id}`,
    user: s.kid ? { member_kind: 'kid' } : {},
  }));
  for (const s of setups) {
    const stub: Stub = { serverInfo: jest.fn(), upcoming: jest.fn() };
    if (s.caps === 'pending') stub.serverInfo.mockReturnValue(new Promise(() => {}));
    else if (s.caps instanceof ApiError) stub.serverInfo.mockRejectedValue(s.caps);
    else if (s.caps === 'fail') stub.serverInfo.mockRejectedValue(new Error('unreachable'));
    else stub.serverInfo.mockResolvedValue(serverWith(s.id, s.caps));
    if (s.answer === 'fail') stub.upcoming.mockRejectedValue(new Error('down'));
    else if (s.answer instanceof ApiError) stub.upcoming.mockRejectedValue(s.answer);
    else stub.upcoming.mockResolvedValue({ status: 'ok', window_days: 90, items: [], ...s.answer });
    mockClients[s.id] = stub;
  }
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  queryClients.push(qc);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  return renderHook(useHook, { wrapper });
}

afterEach(() => {
  for (const qc of queryClients.splice(0)) qc.clear();
  for (const id of Object.keys(mockClients)) delete mockClients[id];
  mockConnections = [];
});

describe('useUpcomingAll', () => {
  it('keeps a refused /server out of Retry and retries a transient failure beside it', async () => {
    const { result } = await mount(
      [
        { id: 'proxy', caps: new ApiError(403, 'proxy', undefined, undefined, true) },
        { id: 'down', caps: 'fail' },
        { id: 'kid', kid: true, caps: new ApiError(401, 'refused') },
      ],
      useUpcomingAll,
    );
    await waitFor(() => expect(result.current.available).toBe(false));
    expect(result.current.refusals).toEqual([{ connectionId: 'proxy', proxy: true }]);
    expect(result.current.failed).toEqual(['Server down']);
    mockClients.down.serverInfo.mockResolvedValue(serverWith('down', { upcoming: true }));
    await act(async () => result.current.retry());
    await waitFor(() => expect(result.current.statuses).toHaveLength(1));
    expect(mockClients.down.upcoming).toHaveBeenCalledTimes(1);
    expect(mockClients.proxy.serverInfo).toHaveBeenCalledTimes(1);
    expect(mockClients.kid.serverInfo).toHaveBeenCalledTimes(1);
  });

  // fe#461: a revoked token says sign in again, as the shell does, never "didn't answer".
  it("names a list refused for its sign-in, or by a proxy, as a refusal, not a server that didn't answer", async () => {
    const { result } = await mount(
      [
        { id: 'revoked', caps: { upcoming: true }, answer: new ApiError(401, 'invalid token') },
        {
          id: 'proxy',
          caps: { upcoming: true },
          answer: new ApiError(403, 'proxy', undefined, undefined, true),
        },
        { id: 'down', caps: { upcoming: true }, answer: 'fail' },
      ],
      useUpcomingAll,
    );
    await waitFor(() => expect(result.current.failed).toEqual(['Server down']));
    expect(result.current.refusals).toEqual([
      { connectionId: 'revoked', proxy: false },
      { connectionId: 'proxy', proxy: true },
    ]);
  });

  it('merges two servers, each work once, in the order across servers', async () => {
    const { result } = await mount(
      [
        {
          id: 'a',
          caps: { upcoming: true },
          answer: {
            items: [
              upcomingItem({ id: 'shared', kind: 'preorder', release_date: '2027' }),
              upcomingItem({ id: 'a-missing' }),
            ],
          },
        },
        {
          id: 'b',
          caps: { upcoming: true },
          answer: {
            items: [
              upcomingItem({ id: 'b-soon', kind: 'preorder', release_date: '2026-11-12' }),
              upcomingItem({ id: 'shared', kind: 'preorder', release_date: '2027' }),
              upcomingItem({ id: 'b-out', kind: 'released', release_date: '2026-10-01' }),
            ],
          },
        },
      ],
      useUpcomingAll,
    );
    await waitFor(() => expect(result.current.items).toHaveLength(4));
    expect(result.current.items.map((i) => [i.work.id, i.connectionId])).toEqual([
      ['b-soon', 'b'],
      ['shared', 'a'],
      ['b-out', 'b'],
      ['a-missing', 'a'],
    ]);
    expect(result.current.items[0].connectionName).toBe('Server b');
    expect(result.current.available).toBe(true);
    expect(result.current.isLoading).toBe(false);
  });

  it('never asks a server without the flag, nor a kid connection', async () => {
    const { result } = await mount(
      [
        { id: 'old', caps: {} },
        { id: 'off', caps: { upcoming: false } },
        { id: 'kid', caps: { upcoming: true }, kid: true },
        { id: 'on', caps: { upcoming: true }, answer: { items: [upcomingItem({ id: 'w' })] } },
      ],
      useUpcomingAll,
    );
    await waitFor(() => expect(result.current.items).toHaveLength(1));
    expect(mockClients.on.upcoming).toHaveBeenCalledTimes(1);
    expect(mockClients.old.upcoming).not.toHaveBeenCalled();
    expect(mockClients.off.upcoming).not.toHaveBeenCalled();
    expect(mockClients.kid.upcoming).not.toHaveBeenCalled();
    expect(result.current.statuses.map((s) => s.connectionId)).toEqual(['on']);
    expect(result.current.failed).toEqual([]);
  });

  it('is unavailable, asking nothing, when no connection can have it', async () => {
    const { result } = await mount(
      [
        { id: 'old', caps: {} },
        { id: 'kid', caps: { upcoming: true }, kid: true },
      ],
      () => ({ all: useUpcomingAll(), available: useUpcomingEligibility().available }),
    );
    await waitFor(() => expect(result.current.all.available).toBe(false));
    expect(result.current.available).toBe(false);
    expect(result.current.all.items).toEqual([]);
    expect(mockClients.old.upcoming).not.toHaveBeenCalled();
    expect(mockClients.kid.upcoming).not.toHaveBeenCalled();
  });

  it("is not known while a server's flags are loading", async () => {
    const { result } = await mount(
      [{ id: 'a', caps: 'pending' }],
      () => useUpcomingEligibility().available,
    );
    expect(result.current).toBeUndefined();
    expect(mockClients.a.upcoming).not.toHaveBeenCalled();
  });

  // A cold /upcoming link with the one non-kid server unreachable: its flags never arrive,
  // which must settle (a failure the page can retry), not load forever.
  it("settles when a server's flags cannot be read and no other can be asked", async () => {
    const { result } = await mount(
      [
        { id: 'down', caps: 'fail' },
        { id: 'kid', caps: { upcoming: true }, kid: true },
      ],
      () => ({ all: useUpcomingAll(), available: useUpcomingEligibility().available }),
    );
    await waitFor(() => expect(result.current.all.available).toBe(false));
    expect(result.current.available).toBe(false);
    expect(result.current.all.isLoading).toBe(false);
    expect(result.current.all.failed).toEqual(['Server down']);
    expect(mockClients.down.upcoming).not.toHaveBeenCalled();
    // Retry reads its flags again; once they say `upcoming`, its list is asked for.
    mockClients.down.serverInfo.mockResolvedValue(serverWith('down', { upcoming: true }));
    await act(async () => result.current.all.retry());
    await waitFor(() => expect(result.current.all.available).toBe(true));
    await waitFor(() => expect(mockClients.down.upcoming).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.all.failed).toEqual([]));
  });

  // fe#232: two servers named alike are told apart as everywhere else in the app.
  it('names a server by its display name, its address when another shares the name', async () => {
    const { result } = await mount(
      [
        { id: 'a', caps: { upcoming: true }, answer: { items: [upcomingItem({ id: 'w' })] } },
        { id: 'b', caps: 'fail' },
      ],
      useUpcomingAll,
    );
    const saved = [
      { id: 'a', serverId: 'sa', name: 'Home', serverUrl: 'https://one.example' },
      { id: 'b', serverId: 'sb', name: 'Home', serverUrl: 'https://two.example' },
    ];
    for (const c of mockConnections)
      Object.assign(
        c,
        saved.find((s) => s.id === c.id),
      );
    await act(async () => useSession.setState({ connections: saved as never }));
    await waitFor(() => expect(result.current.failed).toEqual(['Home (two.example)']));
    expect(result.current.items[0]?.connectionName).toBe('Home (one.example)');
    expect(result.current.statuses[0]?.connectionName).toBe('Home (one.example)');
    await act(async () => useSession.setState({ connections: [] }));
  });

  // fe#204: Retry is busy while the reads it asked for are on their way.
  it('says it is retrying while a failed list or flags are read again', async () => {
    const { result } = await mount(
      [
        { id: 'down', caps: 'fail' },
        { id: 'x', caps: { upcoming: true }, answer: 'fail' },
      ],
      useUpcomingAll,
    );
    await waitFor(() => expect(result.current.failed).toEqual(['Server down', 'Server x']));
    expect(result.current.retrying).toBe(false);
    let answerFlags: (v: ServerInfo) => void = () => {};
    mockClients.down.serverInfo.mockReturnValue(new Promise((r) => (answerFlags = r)));
    let answerList: (v: unknown) => void = () => {};
    mockClients.x.upcoming.mockReturnValue(new Promise((r) => (answerList = r)));
    await act(async () => result.current.retry());
    expect(result.current.retrying).toBe(true);
    // Still named while they are read again (a fetch with no data clears the error), so
    // the page keeps its Retry, busy, instead of a skeleton.
    expect(result.current.failed).toEqual(['Server down', 'Server x']);
    expect(result.current.isLoading).toBe(false);
    await act(async () => answerList({ status: 'ok', window_days: 90, items: [] }));
    expect(result.current.retrying).toBe(true); // the flags still
    expect(result.current.failed).toEqual(['Server down']);
    await act(async () => answerFlags(serverWith('down', {})));
    await waitFor(() => expect(result.current.retrying).toBe(false));
    expect(result.current.failed).toEqual([]);
  });

  it('names an unreadable server beside one that answers', async () => {
    const { result } = await mount(
      [
        { id: 'on', caps: { upcoming: true }, answer: { items: [upcomingItem({ id: 'w' })] } },
        { id: 'down', caps: 'fail' },
      ],
      useUpcomingAll,
    );
    await waitFor(() => expect(result.current.items).toHaveLength(1));
    await waitFor(() => expect(result.current.failed).toEqual(['Server down']));
    expect(result.current.available).toBe(true);
  });

  it('names unreadable and failed servers in their connection order', async () => {
    const { result } = await mount(
      [
        { id: 'down', caps: 'fail' },
        { id: 'broken', caps: { upcoming: true }, answer: 'fail' },
      ],
      useUpcomingAll,
    );
    await waitFor(() => expect(result.current.failed).toEqual(['Server down', 'Server broken']));
  });

  it('passes each server status through, and a failed server adds nothing but its name', async () => {
    const { result } = await mount(
      [
        { id: 'p', caps: { upcoming: true }, answer: { status: 'pending', items: [] } },
        {
          id: 's',
          caps: { upcoming: true },
          answer: { status: 'stale', items: [upcomingItem({ id: 'old-news' })] },
        },
        { id: 'x', caps: { upcoming: true }, answer: 'fail' },
      ],
      useUpcomingAll,
    );
    await waitFor(() => expect(result.current.statuses).toHaveLength(2));
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.statuses).toEqual([
      { connectionId: 'p', connectionName: 'Server p', status: 'pending' },
      { connectionId: 's', connectionName: 'Server s', status: 'stale' },
    ]);
    expect(result.current.items.map((i) => i.work.id)).toEqual(['old-news']);
    expect(mockClients.x.upcoming).toHaveBeenCalled();
    expect(result.current.failed).toEqual(['Server x']);
    // Retry asks the failed server again, and only it.
    mockClients.x.upcoming.mockResolvedValue({ status: 'ok', window_days: 90, items: [] });
    await act(async () => result.current.retry());
    await waitFor(() => expect(result.current.failed).toEqual([]));
    expect(mockClients.x.upcoming).toHaveBeenCalledTimes(2);
    expect(mockClients.p.upcoming).toHaveBeenCalledTimes(1);
  });
});
