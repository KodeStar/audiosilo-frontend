import { act, render, screen } from '@testing-library/react-native';

// A host stand-in for expo-image, so the test can read the source, fire its error and
// count its mounts (each a new request for the URL).
let mockMounts = 0;
jest.mock('expo-image', () => {
  const { useEffect } = jest.requireActual('react');
  const { View } = jest.requireActual('react-native');
  return {
    Image: (props: object) => {
      useEffect(() => {
        mockMounts++;
      }, []);
      return <View {...props} />;
    },
  };
});
const proxied = (rel: string | null): string | null =>
  rel ? `https://s/api/v1/podcasts/discovery/artwork?id=abc&token=m` : null;
const mockArtworkUrl = jest.fn(proxied);
let mockProxyHeaders: Record<string, string> | undefined;
// Asking the URL again after a failed load (fe#126): no answer unless a test says.
const mockProbe = jest.fn((_url: string, _signal?: AbortSignal): Promise<string> =>
  Promise.reject(new TypeError('Failed to fetch')),
);
const mockApi = {
  discoveryArtworkUrl: (rel: string | null) => mockArtworkUrl(rel),
  proxyHeadersFor: () => mockProxyHeaders,
  probeDiscoveryArtwork: (url: string, signal?: AbortSignal) => mockProbe(url, signal),
};
jest.mock('@/api/provider', () => ({ useOptionalApi: () => mockApi }));

/* eslint-disable import/first */
import { ApiError } from '@/api/client';

import { DiscoveryArtwork } from './discovery-artwork';
import { ARTWORK_RETRY_DELAYS_MS } from './artwork-retry';
/* eslint-enable import/first */

const REL = '/api/v1/podcasts/discovery/artwork?id=abc';

// The frame is hidden from screen readers (decoration), so the query includes it.
const image = () =>
  screen.queryByTestId('discovery-artwork-image', { includeHiddenElements: true });

async function fail() {
  await act(async () => image()!.props.onError());
}

beforeEach(() => {
  jest.useFakeTimers();
  mockArtworkUrl.mockClear().mockImplementation(proxied);
  mockProxyHeaders = undefined;
  mockMounts = 0;
  mockProbe.mockClear().mockImplementation(() => Promise.reject(new TypeError('Failed to fetch')));
});
afterEach(() => {
  jest.useRealTimers();
});

describe('DiscoveryArtwork', () => {
  it("loads the server's proxy URL with the media token", async () => {
    await render(<DiscoveryArtwork connectionId="c1" artworkUrl={REL} size={56} />);
    expect(mockArtworkUrl).toHaveBeenCalledWith(REL);
    expect(image()!.props.source).toEqual({
      uri: 'https://s/api/v1/podcasts/discovery/artwork?id=abc&token=m',
    });
  });

  it("sends the connection's proxy headers with it (a server behind an auth proxy)", async () => {
    mockProxyHeaders = { 'X-Proxy': 'secret' };
    await render(<DiscoveryArtwork connectionId="c1" artworkUrl={REL} size={56} />);
    expect(image()!.props.source).toEqual({
      uri: 'https://s/api/v1/podcasts/discovery/artwork?id=abc&token=m',
      headers: { 'X-Proxy': 'secret' },
    });
  });

  it('shows the placeholder when there is no artwork', async () => {
    await render(<DiscoveryArtwork connectionId="c1" artworkUrl={null} size={56} />);
    expect(image()).toBeNull();
  });

  it('mounts the image again on the retry schedule after a failed load, then gives up', async () => {
    await render(<DiscoveryArtwork connectionId="c1" artworkUrl={REL} size={56} />);
    expect(mockMounts).toBe(1);
    for (const delay of ARTWORK_RETRY_DELAYS_MS) {
      await fail();
      expect(image()).toBeNull();
      await act(async () => jest.advanceTimersByTime(delay - 1));
      expect(image()).toBeNull();
      await act(async () => jest.advanceTimersByTime(1));
      expect(image()).not.toBeNull();
    }
    // Each try was a new mount, so the same URL was asked for again.
    expect(mockMounts).toBe(ARTWORK_RETRY_DELAYS_MS.length + 1);
    await fail();
    await act(async () => jest.advanceTimersByTime(10 * 60_000));
    expect(image()).toBeNull();
  });

  it('starts over for another URL once it gave up on one', async () => {
    mockArtworkUrl.mockImplementation((rel) => (rel ? `https://s${rel}&token=m` : null));
    const view = await render(<DiscoveryArtwork connectionId="c1" artworkUrl={REL} size={56} />);
    for (const delay of ARTWORK_RETRY_DELAYS_MS) {
      await fail();
      await act(async () => jest.advanceTimersByTime(delay));
    }
    await fail();
    expect(image()).toBeNull();
    const other = '/api/v1/podcasts/discovery/artwork?id=def';
    await view.rerender(<DiscoveryArtwork connectionId="c1" artworkUrl={other} size={56} />);
    expect(image()!.props.source).toEqual({ uri: `https://s${other}&token=m` });
  });

  it('asks the URL once after a failed load and shows what that answer brought (fe#466)', async () => {
    const jpeg = 'data:image/jpeg;base64,/9j/AA==';
    mockProbe.mockImplementation(() => Promise.resolve(jpeg));
    mockProxyHeaders = { 'X-Proxy': 'secret' };
    const view = await render(<DiscoveryArtwork connectionId="c1" artworkUrl={REL} size={56} />);
    await fail();
    expect(mockProbe).toHaveBeenCalledTimes(1);
    expect(mockProbe).toHaveBeenCalledWith(
      'https://s/api/v1/podcasts/discovery/artwork?id=abc&token=m',
      expect.any(AbortSignal),
    );
    await act(async () => jest.advanceTimersByTime(0));
    // Mounted again with the probe's bytes: the URL is not asked a second time.
    expect(image()!.props.source).toEqual({ uri: jpeg });
    expect(mockMounts).toBe(2);
    // Another URL asks its own.
    mockArtworkUrl.mockImplementation((rel) => (rel ? `https://s${rel}&token=m` : null));
    const other = '/api/v1/podcasts/discovery/artwork?id=def';
    await view.rerender(<DiscoveryArtwork connectionId="c1" artworkUrl={other} size={56} />);
    expect(image()!.props.source).toEqual({
      uri: `https://s${other}&token=m`,
      headers: { 'X-Proxy': 'secret' },
    });
  });

  it("waits the server's Retry-After when the probe is turned away with one", async () => {
    mockProbe.mockImplementation(() =>
      Promise.reject(new ApiError(429, 'busy', 'provider_rate_limited', 7)),
    );
    await render(<DiscoveryArtwork connectionId="c1" artworkUrl={REL} size={56} />);
    await fail();
    await act(async () => jest.advanceTimersByTime(6_999));
    expect(image()).toBeNull();
    await act(async () => jest.advanceTimersByTime(1));
    expect(image()).not.toBeNull();
  });

  it('keeps the placeholder for artwork that is gone', async () => {
    mockProbe.mockImplementation(() =>
      Promise.reject(new ApiError(404, 'gone', 'artwork_not_found')),
    );
    await render(<DiscoveryArtwork connectionId="c1" artworkUrl={REL} size={56} />);
    await fail();
    await act(async () => jest.advanceTimersByTime(10 * 60_000));
    expect(image()).toBeNull();
    expect(mockMounts).toBe(1);
  });

  it('stops its timer when it goes away', async () => {
    const view = await render(<DiscoveryArtwork connectionId="c1" artworkUrl={REL} size={56} />);
    await fail();
    const cleared = jest.spyOn(global, 'clearTimeout');
    await view.unmount();
    expect(cleared).toHaveBeenCalled();
    cleared.mockRestore();
    // Nothing mounts or warns once the delay would have passed.
    await act(async () => jest.advanceTimersByTime(ARTWORK_RETRY_DELAYS_MS[0]));
    expect(mockMounts).toBe(1);
  });
});
