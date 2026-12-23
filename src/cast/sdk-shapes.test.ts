import { fromSdkStatus, mediaInfoOf, nativeLoadRequest } from './sdk-shapes';
import type { CastItem, CastQueueLoad } from './types';

const BOOK = { connectionId: 'srv.3', libraryId: 2, path: 'A/B' };
const item = (index: number, extra: Partial<CastItem> = {}): CastItem => ({
  index,
  url: `https://h/s?path=${index}&token=CAST`,
  contentType: 'audio/mp4',
  title: 'Book',
  transcoded: false,
  ...extra,
});

/** Every key at every depth, with its value: the native bridges read `hasKey` and then the
 * value, so none may be undefined. */
function undefinedKeys(value: unknown, path = ''): string[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => undefinedKeys(v, `${path}[${i}]`));
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([k, v]) =>
      v === undefined ? [`${path}.${k}`] : undefinedKeys(v, `${path}.${k}`),
    );
  }
  return [];
}

describe('nativeLoadRequest', () => {
  const load: CastQueueLoad = {
    items: [item(0, { duration: 600, cover: 'https://h/c?token=CAST', artist: 'A' }), item(1)],
    startIndex: 1,
    startTime: 42.5,
    rate: 1.25,
    autoplay: true,
    book: BOOK,
    title: 'Series',
  };

  it('loads the book as an audiobook queue at the place and speed', () => {
    const req = nativeLoadRequest(load) as {
      autoplay: boolean;
      playbackRate: number;
      startTime: number;
      queueData: {
        startIndex: number;
        startTime: number;
        type: string;
        items: { mediaInfo: Record<string, unknown>; customData: unknown }[];
        containerMetadata: Record<string, unknown>;
      };
    };
    expect(req.autoplay).toBe(true);
    expect(req.playbackRate).toBe(1.25);
    expect(req.queueData.startIndex).toBe(1);
    expect(req.queueData.startTime).toBe(42.5);
    // In the request too (`currentTime`), as the web sender's: a queue sent paused started at 0.
    expect(req.startTime).toBe(42.5);
    expect(req.queueData.type).toBe('audioBook');
    expect(req.queueData.items).toHaveLength(2);
    expect(req.queueData.items[1].customData).toEqual({ index: 1, ...BOOK });
    // This install's mark, on every item and its media, when the load carries one.
    const marked = nativeLoadRequest({ ...load, sender: 'me' }) as typeof req;
    for (const it of marked.queueData.items) {
      expect(it.customData).toMatchObject({ sender: 'me' });
      expect(it.mediaInfo.customData).toMatchObject({ sender: 'me' });
    }
    expect(req.queueData.containerMetadata).toEqual({
      containerType: 'audioBook',
      title: 'Series',
      containerDuration: 600,
      containerImages: [{ url: 'https://h/c?token=CAST' }],
    });
  });

  it('never sends an undefined key (the Android bridge would crash reading it)', () => {
    expect(undefinedKeys(nativeLoadRequest(load))).toEqual([]);
    expect(undefinedKeys(nativeLoadRequest({ ...load, title: '', items: [item(0)] }))).toEqual([]);
  });

  it('describes each file as a buffered stream with music metadata', () => {
    expect(mediaInfoOf(item(0, { duration: 10, artist: 'A', album: 'S' }), BOOK)).toEqual({
      contentId: 'https://h/s?path=0&token=CAST',
      contentUrl: 'https://h/s?path=0&token=CAST',
      contentType: 'audio/mp4',
      streamType: 'buffered',
      streamDuration: 10,
      customData: { index: 0, ...BOOK },
      metadata: { type: 'musicTrack', title: 'Book', artist: 'A', albumTitle: 'S' },
    });
  });
});

describe('fromSdkStatus', () => {
  it('reads the native shape (lower case) and our custom data', () => {
    const s = fromSdkStatus({
      playerState: 'playing',
      idleReason: null,
      currentItemId: 7,
      playbackRate: 1.5,
      streamPosition: 12.5,
      queueItems: [{ itemId: 6, mediaInfo: { contentId: 'u0' } }, { itemId: 7 }],
      mediaInfo: { contentId: 'u1', customData: { index: 1, ...BOOK, sender: 'me' } },
    });
    expect(s).toEqual({
      playerState: 'playing',
      idleReason: null,
      contentId: 'u1',
      customIndex: 1,
      currentItemId: 7,
      queueItemIds: [6, 7],
      queueContentIds: ['u0', null],
      position: 12.5,
      rate: 1.5,
      book: BOOK,
      sender: 'me',
    });
    // Media an older build (or another app) sent carries no mark.
    expect(fromSdkStatus({ playerState: 'paused', mediaInfo: { customData: BOOK } })?.sender).toBe(
      null,
    );
  });

  it('reads the web shape (upper case) and tolerates what is missing', () => {
    const s = fromSdkStatus({ playerState: 'IDLE', idleReason: 'FINISHED', mediaInfo: null });
    expect(s).toMatchObject({ playerState: 'idle', idleReason: 'finished', book: null, rate: 1 });
    expect(Number.isNaN(s?.position)).toBe(true);
    expect(fromSdkStatus(null)).toBeNull();
    expect(fromSdkStatus({ playerState: 'weird' })?.playerState).toBe('idle');
  });

  it('reads a missing state with a loading item as loading on either SDK', () => {
    expect(
      fromSdkStatus({ playerState: null, currentItemId: 2, loadingItemId: 3, idleReason: 'error' }),
    ).toMatchObject({ playerState: 'loading', idleReason: null, loadingItemId: 3 });
    expect(fromSdkStatus({ playerState: null, loadingItemId: 0 })?.playerState).toBe('idle');
  });

  it('reads the idle reason only on an idle status (Android keeps the last one on every status)', () => {
    // An extended LOADING (no state through the bridge), then playing: the `cancelled` of a stop
    // long ago is no word on either.
    expect(fromSdkStatus({ playerState: null, idleReason: 'cancelled' })).toMatchObject({
      playerState: 'idle',
      idleReason: null,
    });
    expect(fromSdkStatus({ playerState: 'playing', idleReason: 'error' })?.idleReason).toBeNull();
    expect(fromSdkStatus({ playerState: 'loading', idleReason: 'error' })?.idleReason).toBeNull();
    expect(fromSdkStatus({ playerState: 'idle', idleReason: 'error' })?.idleReason).toBe('error');
  });

  it("ignores custom data that isn't ours", () => {
    const s = fromSdkStatus({ playerState: 'paused', mediaInfo: { customData: { foo: 1 } } });
    expect(s?.book).toBeNull();
    expect(s?.customIndex).toBeNull();
  });
});
