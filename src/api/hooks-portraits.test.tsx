import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react-native';
import type { ReactNode } from 'react';

import type {
  Capabilities,
  PersonPortraitsResponse,
  PersonProfile,
  PortraitRole,
  ServerInfo,
} from '@/api/types';
import { notifyQueriesSynchronously } from '@/testing/query-notify';

// usePersonPortraits: one read of `/people/portraits` per connection, asked only of a server
// that advertises `person_portraits`, handed back by role and name, and not asked again by every
// reader that mounts after a failed read. usePersonProfile: one name in one role, asked only of a
// server that advertises `person_descriptions`.
function makeClient() {
  return {
    serverInfo: jest.fn<Promise<ServerInfo>, []>(),
    personPortraits: jest.fn<Promise<PersonPortraitsResponse>, [AbortSignal?]>(async () => ({
      people: [
        {
          name: 'Jim Butcher',
          role: 'author',
          person_id: 'jim-butcher',
          portraits: { flat: '1a2b3c4d' },
        },
        {
          name: 'Kate Reading',
          role: 'narrator',
          person_id: 'kate-reading',
          portraits: { painted: '5e6f7a8b' },
        },
        { name: 'Zoe Doe', role: 'author', person_id: 'zoe-writes', portraits: { flat: 'aa' } },
        { name: 'Zoe Doe', role: 'narrator', person_id: 'zoe-reads', portraits: { flat: 'bb' } },
      ],
    })),
    personProfile: jest.fn<
      Promise<PersonProfile | null>,
      [role: PortraitRole, name: string, signal?: AbortSignal]
    >(async (role, name) => ({
      person_id: 'zoe',
      name,
      role,
      description: `${name}, as ${role}.`,
    })),
  };
}
const mockClients: Record<string, ReturnType<typeof makeClient>> = {};
jest.mock('@/api/provider', () => ({
  useApi: (id?: string) => mockClients[id ?? 'c1'],
  useApis: () => [],
  useCid: (id?: string) => id ?? 'c1',
  useOptionalApi: (id?: string) => mockClients[id ?? 'c1'] ?? null,
}));
jest.mock('@/api/reachability', () => ({ noteFailure: jest.fn() }));
jest.mock('@/playback/progress-sync', () => ({
  bookPlace: jest.fn(async () => null),
  saveProgress: jest.fn(async () => {}),
  getDeviceId: jest.fn(async () => 'dev-1'),
}));

/* eslint-disable import/first */
import { useCapability, usePersonPortraits, usePersonProfile } from '@/api/hooks';
/* eslint-enable import/first */

notifyQueriesSynchronously();

const queryClients: QueryClient[] = [];

function server(caps: Partial<Capabilities>): ServerInfo {
  return {
    name: 'S',
    server_id: 's1',
    version: '1.0.0',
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

async function mount<T>(
  caps: Partial<Capabilities>,
  useHooks: () => T,
  setup?: (client: ReturnType<typeof makeClient>) => void,
) {
  mockClients.c1 = makeClient();
  mockClients.c1.serverInfo.mockResolvedValue(server(caps));
  setup?.(mockClients.c1);
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  queryClients.push(qc);
  return renderHook(useHooks, { wrapper: sameCache() });
}

/** A wrapper on the last `mount`'s cache: a reader that mounts later. */
function sameCache() {
  const qc = queryClients[queryClients.length - 1];
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
  };
}

afterEach(() => {
  for (const qc of queryClients.splice(0)) qc.clear();
  jest.clearAllMocks();
});

describe('usePersonPortraits', () => {
  it('hands back the people with a portrait by role and name', async () => {
    const { result } = await mount({ person_portraits: true }, () => usePersonPortraits());
    await waitFor(() => expect(result.current).toBeDefined());
    expect(result.current?.author.get('Jim Butcher')?.portraits).toEqual({ flat: '1a2b3c4d' });
    expect(result.current?.narrator.get('Kate Reading')?.person_id).toBe('kate-reading');
    expect(result.current?.author.get('Nobody')).toBeUndefined();
  });

  it('keeps each role to itself: a name in both, or in only one', async () => {
    const { result } = await mount({ person_portraits: true }, () => usePersonPortraits());
    await waitFor(() => expect(result.current).toBeDefined());
    expect(result.current?.author.get('Zoe Doe')?.person_id).toBe('zoe-writes');
    expect(result.current?.narrator.get('Zoe Doe')?.person_id).toBe('zoe-reads');
    expect(result.current?.narrator.get('Jim Butcher')).toBeUndefined();
    expect(result.current?.author.get('Kate Reading')).toBeUndefined();
  });

  it('leaves out an entry in a role it does not know', async () => {
    const { result } = await mount(
      { person_portraits: true },
      () => usePersonPortraits(),
      (c) =>
        c.personPortraits.mockResolvedValue({
          people: [
            // A role a later server might add.
            { name: 'Ann Editor', role: 'editor' as 'author', person_id: 'ann', portraits: {} },
            // Roles that name an object's own built-ins, not a role.
            { name: 'Ann Editor', role: 'constructor' as 'author', person_id: 'c', portraits: {} },
            { name: 'Ann Editor', role: '__proto__' as 'author', person_id: 'p', portraits: {} },
            { name: 'Ann Editor', role: 'toString' as 'author', person_id: 't', portraits: {} },
          ],
        }),
    );
    await waitFor(() => expect(result.current).toBeDefined());
    expect(result.current?.author.get('Ann Editor')).toBeUndefined();
    expect(result.current?.narrator.get('Ann Editor')).toBeUndefined();
  });

  it('asks once for every portrait on screen, and builds one lookup', async () => {
    const { result } = await mount({ person_portraits: true }, () => [
      usePersonPortraits(),
      usePersonPortraits(),
      usePersonPortraits(),
    ]);
    await waitFor(() => expect(result.current.every(Boolean)).toBe(true));
    expect(mockClients.c1.personPortraits).toHaveBeenCalledTimes(1);
    // One lookup by role and name, shared by every reader.
    expect(result.current[1]).toBe(result.current[0]);
    expect(result.current[2]).toBe(result.current[0]);
  });

  it.each([
    ['absent', {}],
    ['false (metadata off)', { metadata: false, person_portraits: false }],
  ])('asks nothing of a server whose flag is %s', async (_label, caps) => {
    const { result } = await mount(caps, () => ({
      known: useCapability('person_portraits'),
      people: usePersonPortraits(),
    }));
    await waitFor(() => expect(result.current.known).toBe(false));
    expect(result.current.people).toBeUndefined();
    expect(mockClients.c1.personPortraits).not.toHaveBeenCalled();
  });

  it('does not ask a failed read again for each portrait that mounts after it', async () => {
    const first = await mount(
      { person_portraits: true },
      () => ({ known: useCapability('person_portraits'), people: usePersonPortraits() }),
      (c) => c.personPortraits.mockRejectedValue(new Error('boom')),
    );
    const client = mockClients.c1;
    await waitFor(() => expect(first.result.current.known).toBe(true));
    await waitFor(() => expect(client.personPortraits).toHaveBeenCalledTimes(1));
    // A later reader of the same cache (a grid's next cell, a palette row).
    const later = await renderHook(() => usePersonPortraits(), { wrapper: sameCache() });
    expect(later.result.current).toBeUndefined();
    expect(client.personPortraits).toHaveBeenCalledTimes(1);
  });
});

describe('usePersonProfile', () => {
  it('asks for the name in its role, each kept apart', async () => {
    const { result } = await mount({ person_descriptions: true }, () => [
      usePersonProfile('author', 'Zoe Doe'),
      usePersonProfile('narrator', 'Zoe Doe'),
    ]);
    await waitFor(() => expect(result.current.every(Boolean)).toBe(true));
    expect(result.current.map((p) => p?.description)).toEqual([
      'Zoe Doe, as author.',
      'Zoe Doe, as narrator.',
    ]);
    expect(mockClients.c1.personProfile).toHaveBeenCalledTimes(2);
  });

  it("asks each connection's own server, by that server's flag", async () => {
    const { result } = await mount(
      { person_descriptions: true },
      () => ({
        c1: usePersonProfile('author', 'Zoe Doe', 'c1'),
        c2: usePersonProfile('author', 'Zoe Doe', 'c2'),
        c3: usePersonProfile('author', 'Zoe Doe', 'c3'),
        c3Known: useCapability('person_descriptions', 'c3'),
      }),
      () => {
        mockClients.c2 = makeClient();
        mockClients.c2.serverInfo.mockResolvedValue(server({ person_descriptions: true }));
        mockClients.c2.personProfile.mockResolvedValue({
          person_id: 'zoe',
          name: 'Zoe Doe',
          role: 'author',
          description: 'As the second server has it.',
        });
        // An older server beside them.
        mockClients.c3 = makeClient();
        mockClients.c3.serverInfo.mockResolvedValue(server({}));
      },
    );
    await waitFor(() => expect(result.current.c1).toBeDefined());
    await waitFor(() => expect(result.current.c2).toBeDefined());
    await waitFor(() => expect(result.current.c3Known).toBe(false));
    expect(result.current.c1?.description).toBe('Zoe Doe, as author.');
    expect(result.current.c2?.description).toBe('As the second server has it.');
    expect(result.current.c3).toBeUndefined();
    expect(mockClients.c1.personProfile).toHaveBeenCalledTimes(1);
    expect(mockClients.c2.personProfile).toHaveBeenCalledTimes(1);
    expect(mockClients.c3.personProfile).not.toHaveBeenCalled();
  });

  it.each([
    ['absent', { person_portraits: true }],
    ['false (metadata off)', { metadata: false, person_descriptions: false }],
  ])('asks nothing of a server whose flag is %s', async (_label, caps) => {
    const { result } = await mount(caps, () => ({
      known: useCapability('person_descriptions'),
      profile: usePersonProfile('author', 'Zoe Doe'),
    }));
    await waitFor(() => expect(result.current.known).toBe(false));
    expect(result.current.profile).toBeUndefined();
    expect(mockClients.c1.personProfile).not.toHaveBeenCalled();
  });

  it('keeps "nothing on them" as an answer: null, not asked again by the next visit', async () => {
    const { result } = await mount(
      { person_descriptions: true },
      () => usePersonProfile('author', 'Zoe Doe'),
      (c) => c.personProfile.mockResolvedValue(null),
    );
    await waitFor(() => expect(result.current).toBeNull());
    const later = await renderHook(() => usePersonProfile('author', 'Zoe Doe'), {
      wrapper: sameCache(),
    });
    expect(later.result.current).toBeNull();
    expect(mockClients.c1.personProfile).toHaveBeenCalledTimes(1);
  });
});
