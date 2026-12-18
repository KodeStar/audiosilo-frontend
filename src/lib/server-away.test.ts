import { renderHook } from '@testing-library/react-native';

import { ApiError, TimeoutError } from '@/api/client';
import { useReachability } from '@/api/reachability';
import { ServerReadError } from '@/api/server-read-error';

let mockDeviceOnline = true;
jest.mock('./device-online', () => ({
  ...jest.requireActual('./device-online'),
  useDeviceOnline: () => mockDeviceOnline,
}));

/* eslint-disable import/first */
import { useServerAway } from './server-away';
/* eslint-enable import/first */

// fe#603: a page reloaded while its server is down said "Could not load" with a Retry.
describe('useServerAway', () => {
  afterEach(() => {
    mockDeviceOnline = true;
    useReachability.setState({ online: {} });
  });
  const away = (error: unknown, cid = 'a') =>
    renderHook(() => useServerAway(cid, error)).then(({ result }) => result.current);

  it.each([
    ['no answer', new TypeError('Failed to fetch')],
    ['a timeout', new TimeoutError(10_000)],
    ["a gateway's 502", new ApiError(502, 'Bad Gateway')],
    ['the start gate', new ApiError(503, 'the server is starting', 'server_starting')],
    ['no answer under a /server read', new ServerReadError(new TypeError('Failed to fetch'))],
  ])('is away for %s once its server is marked down', async (_, error) => {
    useReachability.setState({ online: { a: false } });
    expect(await away(error)).toBe(true);
    // Another server's state says nothing of this one.
    expect(await away(error, 'b')).toBe(false);
  });

  it('is not away before its server is marked down: that read keeps its Retry', async () => {
    expect(await away(new TypeError('Failed to fetch'))).toBe(false);
  });

  it.each([
    ['a refusal', new ApiError(401, 'unauthorized')],
    ['not in the library', new ApiError(404, 'not found')],
    ["the server's own failure", new ApiError(500, 'boom')],
  ])('is never away for %s, the server answered', async (_, error) => {
    useReachability.setState({ online: { a: false } });
    expect(await away(error)).toBe(false);
  });

  it('is never away with no network on the device (that is offline) nor with nothing failed', async () => {
    useReachability.setState({ online: { a: false } });
    expect(await away(null)).toBe(false);
    mockDeviceOnline = false;
    expect(await away(new TypeError('Failed to fetch'))).toBe(false);
  });
});
