import type { PlaybackTrack } from '@/playback/types';

const mockResolveClient = jest.fn();
jest.mock('@/api/connection-clients', () => ({
  resolveClient: (cid: string) => mockResolveClient(cid),
}));
const mockCaps = jest.fn();
const mockPodcastLibrary = jest.fn(() => false);
jest.mock('@/api/hooks', () => ({
  fetchCapabilities: () => mockCaps(),
  cachedPodcastLibrary: () => mockPodcastLibrary(),
}));
const mockSource = jest.fn();
jest.mock('@/playback/book-source', () => ({ bookSourceOf: () => mockSource() }));

/* eslint-disable import/first */
import { ApiClient, ApiError } from '@/api/client';
import { useSession } from '@/stores/session';

import { castCovers, CastBlockedError, createCoverCache, prepareCast } from './cast-prepare';
import { castTokens } from './cast-token';
/* eslint-enable import/first */

const BOOK = { connectionId: 'srv.3', libraryId: 2, path: 'A/B' };
const TRACKS: PlaybackTrack[] = [
  { id: '2:A/B/01.m4b', url: 'file:///local/01.m4b', title: 'B', duration: 100 },
];

const realFetch = global.fetch;
const mockFetch = jest.fn();

describe('prepareCast', () => {
  let castToken: jest.Mock;
  afterAll(() => {
    global.fetch = realFetch;
  });
  beforeEach(() => {
    castTokens.clear();
    castCovers.clear();
    mockFetch.mockReset();
    mockFetch.mockResolvedValue({ ok: true, status: 200 });
    global.fetch = mockFetch;
    const client = new ApiClient('http://192.168.1.5:8080', 'SESSION-TOKEN');
    castToken = jest.fn(async () => ({
      token: 'CAST-TOKEN',
      expires_at: '2099-01-01T00:00:00.000Z',
    }));
    (client as unknown as { castToken: jest.Mock }).castToken = castToken;
    mockResolveClient.mockReturnValue(client);
    mockCaps.mockResolvedValue({ cast: true, transcode: true });
    mockSource.mockResolvedValue({ book: { codec: 'aac', direct_playable: true } });
    mockPodcastLibrary.mockReturnValue(false);
    useSession.setState({ proxySets: {} });
  });

  const AWAY = 'https://away.example';
  const PROXIED = { [AWAY]: { origin: AWAY, headers: [{ name: 'X-Proxy', value: 'v' }] } };

  it("builds the receiver's URLs on the connection's address with a cast token, never the session token", async () => {
    const { items } = await prepareCast(TRACKS, BOOK);
    expect(castToken).toHaveBeenCalledWith(2, 'A/B');
    expect(items[0].url).toBe(
      'http://192.168.1.5:8080/api/v1/libraries/2/stream?path=A%2FB%2F01.m4b&token=CAST-TOKEN',
    );
    expect(items[0].cover).toContain('token=CAST-TOKEN');
    expect(JSON.stringify(items)).not.toContain('SESSION-TOKEN');
    expect(JSON.stringify(items)).not.toContain('file://'); // a downloaded book casts from its server
    expect(items[0].contentType).toBe('audio/mp4');
  });

  // fe#597: the Default Media Receiver asks again for a cover it was refused about once a second.
  it('asks the server for the cover once per book, with the cast token, and sends none it lacks', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 404 });
    const first = await prepareCast(TRACKS, BOOK);
    expect(first.items[0].cover).toBeUndefined();
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('token=CAST-TOKEN'),
      expect.objectContaining({ method: 'HEAD' }),
    );
    expect(mockFetch.mock.calls[0][0]).toContain('/libraries/2/cover?path=A%2FB');
    // Kept for the book: a mint, a reload, a recast ask no more.
    expect((await prepareCast(TRACKS, BOOK, { freshToken: true })).items[0].cover).toBeUndefined();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('sends the cover the server has, and asks again once the cover changes', async () => {
    mockSource.mockResolvedValue({
      book: { codec: 'aac', direct_playable: true, cover_version: 'v1' },
    });
    mockFetch.mockResolvedValue({ ok: false, status: 404 });
    expect((await prepareCast(TRACKS, BOOK)).items[0].cover).toBeUndefined();
    mockSource.mockResolvedValue({
      book: { codec: 'aac', direct_playable: true, cover_version: 'v2' },
    });
    mockFetch.mockResolvedValue({ ok: true, status: 200 });
    expect((await prepareCast(TRACKS, BOOK)).items[0].cover).toContain('token=CAST-TOKEN');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('keeps the cover when the probe gets no answer, and asks again next time', async () => {
    mockFetch.mockRejectedValue(new TypeError('Network request failed'));
    expect((await prepareCast(TRACKS, BOOK)).items[0].cover).toContain('token=CAST-TOKEN');
    mockFetch.mockResolvedValue({ ok: false, status: 503 });
    expect((await prepareCast(TRACKS, BOOK)).items[0].cover).toContain('token=CAST-TOKEN');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('mints a new cast token in place of the cached one when asked (fe#158)', async () => {
    castToken
      .mockResolvedValueOnce({ token: 'OLD', expires_at: '2099-01-01T00:00:00.000Z' })
      .mockResolvedValueOnce({ token: 'NEW', expires_at: '2099-01-01T00:00:00.000Z' });
    expect((await prepareCast(TRACKS, BOOK)).items[0].url).toContain('token=OLD');
    expect((await prepareCast(TRACKS, BOOK)).items[0].url).toContain('token=OLD');
    const fresh = await prepareCast(TRACKS, BOOK, { freshToken: true });
    expect(fresh.items[0].url).toContain('token=NEW');
    // The refused token is gone from the cache: the next cast of the book takes the new one.
    expect((await prepareCast(TRACKS, BOOK)).items[0].url).toContain('token=NEW');
    expect(castToken).toHaveBeenCalledTimes(2);
  });

  it('casts from an address the proxy headers are not for (the home address)', async () => {
    useSession.setState({ proxySets: PROXIED });
    const { items } = await prepareCast(TRACKS, BOOK);
    expect(items[0].url).toContain('token=CAST-TOKEN');
    expect(JSON.stringify(items)).not.toContain('X-Proxy');
  });

  it('transcodes a codec the receiver cannot play when the server can', async () => {
    mockSource.mockResolvedValue({ book: { codec: 'alac' } });
    const { items } = await prepareCast(TRACKS, BOOK);
    expect(items[0].url).toContain('transcode=1');
    expect(items[0].contentType).toBe('audio/mpeg');
  });

  it.each([
    ['no-connection', () => mockResolveClient.mockReturnValue(null)],
    ['unsupported', () => mockCaps.mockResolvedValue({ cast: false, transcode: true })],
    ['unsupported', () => mockCaps.mockRejectedValue(new Error('offline'))],
    [
      'local-address',
      () => mockResolveClient.mockReturnValue(new ApiClient('http://localhost:8080', 's')),
    ],
    [
      'codec',
      () => {
        mockCaps.mockResolvedValue({ cast: true, transcode: false });
        mockSource.mockResolvedValue({ book: { codec: 'wmav2' } });
      },
    ],
    // A podcast episode (an episode started while a book is cast): by its item, or by its
    // library before the item is known.
    [
      'episode',
      () => mockSource.mockResolvedValue({ book: { codec: 'mp3', episode: { show_path: 'S' } } }),
    ],
    ['episode', () => mockPodcastLibrary.mockReturnValue(true)],
    // The address in use is behind an auth proxy (fe#167): a set is kept for it.
    [
      'proxy',
      () => {
        useSession.setState({ proxySets: PROXIED });
        mockResolveClient.mockReturnValue(new ApiClient(AWAY, 's'));
      },
    ],
  ])('refuses with %s', async (reason, arrange) => {
    arrange();
    const err = await prepareCast(TRACKS, BOOK).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CastBlockedError);
    expect((err as CastBlockedError).reason).toBe(reason);
    expect(castToken).not.toHaveBeenCalled();
  });

  it("reads a v2.4.0 server's not_a_book refusal of the token as an episode", async () => {
    castToken.mockRejectedValue(new ApiError(403, 'Only a book can be cast.', 'not_a_book'));
    const err = await prepareCast(TRACKS, BOOK).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CastBlockedError);
    expect((err as CastBlockedError).reason).toBe('episode');
  });

  it('passes any other token refusal on as it is', async () => {
    const refused = new ApiError(403, 'no access to this library');
    castToken.mockRejectedValue(refused);
    await expect(prepareCast(TRACKS, BOOK)).rejects.toBe(refused);
  });
});

describe('createCoverCache', () => {
  const BOOK_A = { connectionId: 'srv.3', libraryId: 2, path: 'A' };

  it('shares one probe between asks at the same time', async () => {
    const answer = Promise.withResolvers<boolean | null>();
    const probe = jest.fn(() => answer.promise);
    const covers = createCoverCache(probe);
    const both = Promise.all([covers.has(BOOK_A, 'v', 'u'), covers.has(BOOK_A, 'v', 'u')]);
    answer.resolve(false);
    expect(await both).toEqual([false, false]);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("forgets a removed connection's answers, and never keeps one probed before", async () => {
    const answer = Promise.withResolvers<boolean | null>();
    const probe = jest.fn().mockReturnValueOnce(answer.promise).mockResolvedValue(true);
    const covers = createCoverCache(probe);
    const asked = covers.has(BOOK_A, undefined, 'u');
    covers.clear('srv.3');
    answer.resolve(false);
    expect(await asked).toBe(false); // used for the load that asked
    expect(await covers.has(BOOK_A, undefined, 'u')).toBe(true);
    expect(probe).toHaveBeenCalledTimes(2);
  });
});
