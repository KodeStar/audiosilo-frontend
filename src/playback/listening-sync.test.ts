import { AppState, type AppStateStatus } from 'react-native';

import { beginNetworkCheck, endNetworkCheck } from '@/api/address-route';

// Sync v2's triggers (`listening-sync.ts`): when each outbox is sent and the playing span cut.

const mockFlushAll = jest.fn(async () => {});
const mockFlushOutbox = jest.fn(async (..._a: unknown[]) => {});
jest.mock('./listening-outbox', () => ({
  flushAllOutboxes: () => mockFlushAll(),
  flushOutbox: (...a: unknown[]) => mockFlushOutbox(...a),
}));
const mockCut = jest.fn((..._a: unknown[]) => {});
jest.mock('./store', () => ({ cutListeningSpanNow: (...a: unknown[]) => mockCut(...a) }));
let mockSignedInAgain: ((cid: string) => void) | null = null;
jest.mock('@/api/connection-clients', () => ({
  whenSessionReady: (fn: () => void) => {
    fn();
    return () => {};
  },
  onSignedInAgain: (cb: (cid: string) => void) => {
    mockSignedInAgain = cb;
    return () => {
      mockSignedInAgain = null;
    };
  },
}));
jest.mock('@/api/provider', () => {
  const { QueryClient } = jest.requireActual('@tanstack/react-query');
  return { queryClient: new QueryClient() };
});
let mockReconnect: ((cid: string) => void) | null = null;
jest.mock('@/api/reachability', () => ({
  onReconnect: (cb: (cid: string) => void) => {
    mockReconnect = cb;
    return () => {
      mockReconnect = null;
    };
  },
}));

/* eslint-disable import/first */
import { queryClient } from '@/api/provider';

import { startListeningSync } from './listening-sync';
/* eslint-enable import/first */

let appState: ((s: AppStateStatus) => void) | null = null;
let release: () => void = () => {};

async function settle(turns = 8) {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

beforeEach(() => {
  jest.clearAllMocks();
  Object.defineProperty(AppState, 'currentState', { get: () => 'active', configurable: true });
  jest.spyOn(AppState, 'addEventListener').mockImplementation(((
    _type: string,
    handler: (s: AppStateStatus) => void,
  ) => {
    appState = handler;
    return { remove: () => {} };
  }) as unknown as typeof AppState.addEventListener);
  release = startListeningSync();
});

afterEach(() => {
  release();
  endNetworkCheck();
  queryClient.clear();
  jest.restoreAllMocks();
});

it('sends every outbox at launch, and the server coming back cuts its span and sends', async () => {
  expect(mockFlushAll).toHaveBeenCalledTimes(1);
  mockReconnect?.('c1');
  expect(mockCut).toHaveBeenCalledWith('c1');
  expect(mockFlushOutbox).toHaveBeenCalledWith('c1');
});

// fe#602: a session that ended during an outage kept its events waiting; signing in again
// sends them at once, not at the next reload or foreground.
it("sends a connection's outbox as soon as it is signed in again", () => {
  mockFlushOutbox.mockClear();
  mockSignedInAgain?.('c1');
  expect(mockFlushOutbox).toHaveBeenCalledWith('c1');
  expect(mockFlushOutbox).toHaveBeenCalledTimes(1);
  release();
  release = () => {};
  expect(mockSignedInAgain).toBeNull();
});

it("cuts the span on leaving; on coming back, sends only after the address runner's network check", async () => {
  mockFlushAll.mockClear();
  appState?.('background');
  expect(mockCut).toHaveBeenCalledTimes(1);
  // The device may be on another network now: a home address checked on the old one goes
  // first, so the token never reaches whatever holds that address here.
  beginNetworkCheck();
  appState?.('active');
  await settle();
  expect(mockFlushAll).not.toHaveBeenCalled();
  endNetworkCheck();
  await settle();
  expect(mockFlushAll).toHaveBeenCalledTimes(1);
});

// fe#737: a web tab left open through a server's update kept what the old one refused waiting.
it('sends every outbox when a server answers with another version, and only then', async () => {
  const answer = async (version: string) => {
    queryClient.setQueryData(['server', 'c1'], { version, capabilities: {} });
    // The cache tells its listeners in a task of its own.
    await new Promise((resolve) => setTimeout(resolve, 0));
    await settle();
  };
  release();
  queryClient.setQueryData(['server', 'c1'], { version: '2.7.1' });
  release = startListeningSync();
  mockFlushAll.mockClear();
  await answer('2.7.1');
  expect(mockFlushAll).not.toHaveBeenCalled();
  await answer('2.8.0');
  await answer('2.8.0');
  expect(mockFlushAll).toHaveBeenCalledTimes(1);
  release();
  release = () => {};
  await answer('2.9.0');
  expect(mockFlushAll).toHaveBeenCalledTimes(1);
});
