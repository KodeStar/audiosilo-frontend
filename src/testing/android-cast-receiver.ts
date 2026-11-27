import { fromSdkStatus, type SdkStatus } from '@/cast/sdk-shapes';
import type { CastMediaStatus, CastQueueLoad, CastRemote } from '@/cast/types';

/** A fake receiver's handles: its remote (jest mocks), the queues it was sent, and a way to
 * push a status and a progress tick to the cast engine, and to let time pass. */
type FakeReceiver = {
  remote: CastRemote;
  loads: CastQueueLoad[];
  status(status: CastMediaStatus | null): void;
  progress?(): void;
  tick(ms: number): void;
};

/**
 * A Default Media Receiver as the Android SDK reports it to the cast engine
 * (react-native-google-cast 4.9.1 over play-services-cast, as decompiled for fe-cast-2's first
 * fix round): each receiver message merged into the last status, its idle reason kept from the
 * last idle that had one, its extended LOADING read as no state, its media kept until a message
 * carries one. Item ids count up across queues, as the receiver's do. The message shapes are the
 * logged ones (FE-CAST-3 `ccraw-full.jsonl`). A status read answers the merged status.
 */
export function androidReceiver(rx: FakeReceiver) {
  let sdk: SdkStatus = {};
  let nextItem = 1;
  let ids: number[] = [];
  // A load answered only with its queue's first status (`land`), as the SDK answers one, once
  // `holdAnswer` asked for it; else at once.
  let holdNext = false;
  let answer: (() => void) | null = null;
  jest.mocked(rx.remote.load).mockImplementation(async (req: CastQueueLoad) => {
    rx.loads.push(req);
    ids = req.items.map(() => nextItem++);
    if (!holdNext) return;
    holdNext = false;
    await new Promise<void>((resolve) => {
      answer = resolve;
    });
  });
  jest.mocked(rx.remote.readStatus).mockImplementation(async () => fromSdkStatus(sdk));
  const send = (msg: {
    state: 'IDLE' | 'BUFFERING' | 'PLAYING' | 'PAUSED';
    reason?: string;
    item: number;
    loading?: number;
    time: number;
    /** The file the status names (null: no media); kept from the last when absent. */
    media?: number | null;
    extLoading?: boolean;
  }) => {
    const urls = rx.loads.at(-1)!.items.map((i) => i.url);
    sdk = {
      ...sdk,
      playerState: msg.extLoading ? null : msg.state.toLowerCase(),
      idleReason: msg.state === 'IDLE' && msg.reason ? msg.reason : sdk.idleReason,
      currentItemId: msg.item,
      loadingItemId: msg.loading ?? null,
      streamPosition: msg.time,
      mediaInfo:
        msg.media === undefined
          ? sdk.mediaInfo
          : msg.media === null
            ? null
            : { contentId: urls[msg.media], customData: { index: msg.media } },
      queueItems: ids.map((itemId) => ({ itemId })),
    };
    rx.status(fromSdkStatus(sdk));
    rx.progress?.();
  };
  const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  const settle = async () => {
    await flush();
    await flush();
  };
  /** The SDK's report of a queue's last IDLE ERROR (its media gone): no status, then, 20 to 105
   * ms later, the error naming item 0 and no media (FE-CAST-4 R1, R2; FE-CAST-5 r1a-r1f). */
  const sendQueueEnd = () => {
    rx.status(null);
    rx.tick(17);
    send({ state: 'IDLE', reason: 'ERROR', item: 0, time: 0, media: null });
  };
  /** The last queue's first status: idle, loading its start file. */
  const sendFirst = () => {
    const start = rx.loads.at(-1)!.startIndex;
    send({ state: 'IDLE', item: ids[start], time: 0, media: start, extLoading: true });
    return { start, item: ids[start] };
  };
  return {
    /** The next load is answered only with its queue's first status (`land`). */
    holdAnswer() {
      holdNext = true;
    },
    /** The last queue's first status alone, answering no held load. */
    async firstStatus() {
      sendFirst();
      await settle();
    },
    /** The receiver lands the last queue's start file at `at` and plays it. Its first status
     * answers a held load (`holdAnswer`), which the phone takes before the rest. */
    async land(at: number) {
      const { start, item } = sendFirst();
      const answered = answer;
      answer = null;
      if (answered) {
        answered();
        await settle();
      }
      send({ state: 'BUFFERING', item, time: 0 });
      send({ state: 'PLAYING', item, time: at, media: start });
      await flush();
    },
    /** It plays on from `from` for `ms`, a status every 10 s. */
    async playFor(from: number, ms: number) {
      for (let i = 1; i <= ms / 10_000; i++) {
        rx.tick(10_000);
        send({ state: 'PLAYING', item: ids[0], time: from + i * 10 });
        await flush();
      }
    },
    /** Its token is ended mid-file at `at`: it errs there and walks the rest of the queue to
     * IDLE ERROR, every file refused with the same token. The SDK reports that last IDLE ERROR
     * (the queue's media gone) first as no status, then, 20 to 105 ms later, as the error
     * (FE-CAST-4 R1, R2). */
    async refuse(at: number) {
      const [a, b, c] = ids;
      send({ state: 'IDLE', reason: 'ERROR', item: a, loading: b, time: at, extLoading: true });
      send({ state: 'IDLE', reason: 'ERROR', item: b, loading: c, time: 0, extLoading: true });
      rx.status(null);
      rx.tick(60);
      send({ state: 'IDLE', reason: 'ERROR', item: c, time: 0 });
      await settle();
    },
    /** The queue's end as the SDK reports it (`sendQueueEnd`), with nothing before it. */
    async endQueue() {
      sendQueueEnd();
      await settle();
    },
    /**
     * The first refusal of a fresh cast session on the Pixel (FE-CAST-5 r1a, r1f): erred at
     * `at`, the receiver names the next file, says it plays there at that time for a moment
     * (`playing f1 i2`), errs on it too and loads the third, which it is refused as well. The
     * phone acts on that (the next load is answered only by `land`), and then the queue's end
     * comes (`endQueue`).
     */
    async refuseCarried(at: number) {
      const [a, b, c] = ids;
      holdNext = true;
      send({
        state: 'IDLE',
        reason: 'ERROR',
        item: a,
        loading: b,
        time: at,
        media: 1,
        extLoading: true,
      });
      rx.tick(50);
      send({ state: 'PLAYING', item: b, time: at, media: 1 });
      rx.tick(40);
      send({
        state: 'IDLE',
        reason: 'ERROR',
        item: b,
        loading: c,
        time: 0,
        media: 2,
        extLoading: true,
      });
      await settle();
      rx.tick(50);
      sendQueueEnd();
      await settle();
    },
  };
}
