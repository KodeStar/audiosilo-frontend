import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react-native';
import type { ReactNode } from 'react';

import type { Capabilities, PersonPortraitsResponse, ServerInfo } from '@/api/types';
import { notifyQueriesSynchronously } from '@/testing/query-notify';

// usePersonPortraits: one read of `/people/portraits` per connection, asked only of a server
// that advertises `person_portraits` and only while the caller is `ready` (the initials-only
// choice is not), handed back by name.
function makeClient() {
  return {
    serverInfo: jest.fn<Promise<ServerInfo>, []>(),
    personPortraits: jest.fn<Promise<PersonPortraitsResponse>, [AbortSignal?]>(async () => ({
      people: [
        { name: 'Jim Butcher', person_id: 'jim-butcher', portraits: { flat: '1a2b3c4d' } },
        { name: 'Kate Reading', person_id: 'kate-reading', portraits: { painted: '5e6f7a8b' } },
      ],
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
import { useCapability, usePersonPortraits } from '@/api/hooks';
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

async function mount<T>(caps: Partial<Capabilities>, useHooks: () => T) {
  mockClients.c1 = makeClient();
  mockClients.c1.serverInfo.mockResolvedValue(server(caps));
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  queryClients.push(qc);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  return renderHook(useHooks, { wrapper });
}

afterEach(() => {
  for (const qc of queryClients.splice(0)) qc.clear();
  jest.clearAllMocks();
});

describe('usePersonPortraits', () => {
  it('hands back the people with a portrait by name', async () => {
    const { result } = await mount({ person_portraits: true }, () => usePersonPortraits());
    await waitFor(() => expect(result.current).toBeDefined());
    expect(result.current?.get('Jim Butcher')?.portraits).toEqual({ flat: '1a2b3c4d' });
    expect(result.current?.get('Kate Reading')?.person_id).toBe('kate-reading');
    expect(result.current?.get('Nobody')).toBeUndefined();
  });

  it('asks once for every portrait on screen, and builds one lookup', async () => {
    const { result } = await mount({ person_portraits: true }, () => [
      usePersonPortraits(),
      usePersonPortraits(),
      usePersonPortraits(),
    ]);
    await waitFor(() => expect(result.current.every(Boolean)).toBe(true));
    expect(mockClients.c1.personPortraits).toHaveBeenCalledTimes(1);
    // One lookup by name, shared by every reader.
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

  it('asks nothing while not ready (initials only)', async () => {
    const { result } = await mount({ person_portraits: true }, () => ({
      known: useCapability('person_portraits'),
      people: usePersonPortraits(undefined, false),
    }));
    await waitFor(() => expect(result.current.known).toBe(true));
    expect(result.current.people).toBeUndefined();
    expect(mockClients.c1.personPortraits).not.toHaveBeenCalled();
  });
});
