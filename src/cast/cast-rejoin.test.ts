import {
  createCastSender,
  createRejoinRecords,
  DROP_REJOIN_MS,
  holdsOurCast,
  isNetworkEnd,
  parseRejoinRecord,
  REJOIN_MAX_AGE_MS,
  rejoinDue,
  type RejoinRecord,
} from './cast-rejoin';

const RECORD: RejoinRecord = { deviceId: 'dev-1', at: 1_000 };

function memoryStore(initial: unknown = null) {
  let value: unknown = initial;
  const store = {
    get: jest.fn(async () => value),
    set: jest.fn(async (v: RejoinRecord) => {
      value = v;
    }),
    remove: jest.fn(async () => {
      value = null;
    }),
    value: () => value,
  };
  return store;
}

describe('the Cast rejoin record', () => {
  it('reads back only a well-formed record', () => {
    expect(parseRejoinRecord({ ...RECORD, connectionId: 'srv.1', droppedAt: 5 })).toEqual({
      ...RECORD,
      connectionId: 'srv.1',
      droppedAt: 5,
    });
    expect(parseRejoinRecord(null)).toBeNull();
    expect(parseRejoinRecord({ deviceId: '', at: 1 })).toBeNull();
    expect(parseRejoinRecord({ deviceId: 'd', at: 'yesterday' })).toBeNull();
    // Stray fields of the wrong type are dropped, the record kept.
    expect(
      parseRejoinRecord({ deviceId: 'd', at: 1, connectionId: 7, droppedAt: 'x', searches: -1 }),
    ).toEqual({
      deviceId: 'd',
      at: 1,
    });
  });

  it('is rejoined while younger than a cast token, and never after', () => {
    expect(rejoinDue(RECORD, RECORD.at + REJOIN_MAX_AGE_MS - 1)).toBe(true);
    expect(rejoinDue(RECORD, RECORD.at + REJOIN_MAX_AGE_MS)).toBe(false);
  });

  it('a session the network ended is rejoined only within 30 min of the drop', () => {
    const dropped = { ...RECORD, droppedAt: 50_000 };
    expect(rejoinDue(dropped, 50_000 + DROP_REJOIN_MS - 1)).toBe(true);
    expect(rejoinDue(dropped, 50_000 + DROP_REJOIN_MS)).toBe(false);
  });

  it('keeps the record only for an end the network caused', () => {
    expect(isNetworkEnd('NETWORK_ERROR')).toBe(true);
    expect(isNetworkEnd('TIMEOUT')).toBe(true);
    expect(isNetworkEnd(undefined)).toBe(false); // Stop casting, the car, the dialog
    expect(isNetworkEnd('APPLICATION_NOT_RUNNING')).toBe(false);
    expect(isNetworkEnd('CANCELED')).toBe(false);
  });

  it("takes the Pixel's Wi-Fi drop code as a network end, Google Home's stop as for good", () => {
    // The strings the TV run logged (2026-12-23): `svc wifi disable`, then Google Home's Stop.
    expect(isNetworkEnd('Cast session status code 2155')).toBe(true);
    expect(isNetworkEnd('Cast controller status code 2055')).toBe(false);
    // Only that code: a neighbour, or the same number in another range, is not one.
    expect(isNetworkEnd('Cast session status code 21550')).toBe(false);
    expect(isNetworkEnd('Cast session status code 2156')).toBe(false);
    expect(isNetworkEnd('Cast controller status code 2155')).toBe(false);
  });

  it('takes back only media this install sent, of the same person, that is not idle', () => {
    const book = { connectionId: 'srv.1', libraryId: 2, path: 'A' };
    const playing = { playerState: 'playing' as const, position: 1, rate: 1, book, sender: 'me' };
    const me = { sender: 'me' };
    expect(holdsOurCast(playing, { ...me, connectionId: 'srv.1' })).toBe(true);
    expect(holdsOurCast({ ...playing, playerState: 'paused' }, me)).toBe(true);
    // Allowed above; denied: another person's book, the same person's cast from another of
    // their devices (another mark, or none: an older build), another app's media, nothing, idle.
    expect(holdsOurCast(playing, { ...me, connectionId: 'srv.2' })).toBe(false);
    expect(holdsOurCast({ ...playing, sender: 'tablet' }, { ...me, connectionId: 'srv.1' })).toBe(
      false,
    );
    expect(holdsOurCast({ ...playing, sender: null }, me)).toBe(false);
    expect(holdsOurCast(playing, { sender: '' })).toBe(false);
    expect(holdsOurCast({ ...playing, book: null }, me)).toBe(false);
    expect(holdsOurCast(null, me)).toBe(false);
    expect(holdsOurCast(undefined, me)).toBe(false);
    expect(holdsOurCast({ ...playing, playerState: 'idle' }, me)).toBe(false);
  });

  it('keeps one mark per install: read once, made and saved only when there is none', async () => {
    let stored: unknown = null;
    const store = {
      get: jest.fn(async () => stored),
      set: jest.fn(async (v: string) => {
        stored = v;
      }),
    };
    const first = createCastSender(store, () => 'made-1');
    expect(first.id()).toBeUndefined();
    expect(await first.ready()).toBe('made-1');
    expect(await first.ready()).toBe('made-1');
    expect(first.id()).toBe('made-1');
    expect(store.get).toHaveBeenCalledTimes(1);
    expect(stored).toBe('made-1');
    // The next launch reads it back.
    const next = createCastSender(store, () => 'made-2');
    expect(await next.ready()).toBe('made-1');
    expect(store.set).toHaveBeenCalledTimes(1);
    // Unreadable storage: a mark for this launch, the stored one never overwritten.
    const broken = createCastSender(
      { get: async () => Promise.reject(new Error('io')), set: store.set },
      () => 'made-3',
    );
    expect(await broken.ready()).toBe('made-3');
    expect(stored).toBe('made-1');
  });

  it('counts the looks for the device, never on a replaced or cleared record', async () => {
    const store = memoryStore(RECORD);
    const records = createRejoinRecords(store);
    const read = await records.read();
    expect(await records.searched(read!)).toBe(1);
    const once = await records.read();
    expect(once).toEqual({ ...RECORD, searches: 1 });
    expect(await records.searched(once!)).toBe(2);
    expect(store.value()).toEqual({ ...RECORD, searches: 2 });
    expect(parseRejoinRecord(store.value())).toEqual({ ...RECORD, searches: 2 });
    // A stale record (the one read before the last count) counts nothing.
    expect(await records.searched(once!)).toBeNull();
    // A new session's record starts again.
    await records.write({ deviceId: 'dev-2', at: 2_000 });
    expect(await records.searched((await records.read())!)).toBe(1);
    await records.clear();
    expect(await records.searched(RECORD)).toBeNull();
    expect(store.value()).toBeNull();
  });

  it('writes, marks a drop and clears through storage, read once', async () => {
    const store = memoryStore(RECORD);
    const records = createRejoinRecords(store);
    expect(await records.read()).toEqual(RECORD);
    expect(await records.read()).toEqual(RECORD);
    expect(store.get).toHaveBeenCalledTimes(1);
    await records.dropped(9_000);
    expect(store.value()).toEqual({ ...RECORD, droppedAt: 9_000 });
    await records.clear();
    expect(store.value()).toBeNull();
    expect(await records.read()).toBeNull();
    // Cleared already: no second write.
    await records.clear();
    expect(store.remove).toHaveBeenCalledTimes(1);
    // No record: a drop marks nothing.
    await records.dropped(10_000);
    expect(store.set).toHaveBeenCalledTimes(1);
  });

  it('a write made while the stored record is read stands', async () => {
    const held = Promise.withResolvers<unknown>();
    const store = { ...memoryStore(), get: jest.fn(() => held.promise) };
    const records = createRejoinRecords(store);
    const reading = records.read();
    await records.write(RECORD);
    held.resolve(null);
    expect(await reading).toEqual(RECORD);
  });

  it("names the person of the session's book, never on a dropped or replaced record", async () => {
    const store = memoryStore(RECORD);
    const records = createRejoinRecords(store);
    await records.named('srv.1');
    expect(store.value()).toEqual({ ...RECORD, connectionId: 'srv.1' });
    await records.named('srv.1'); // the same person: nothing written
    expect(store.set).toHaveBeenCalledTimes(1);
    // A record written while it was read (the next session's) stands.
    await records.write(RECORD);
    const naming = records.named('srv.2');
    await records.write({ deviceId: 'dev-2', at: 2_000 });
    await naming;
    expect(store.value()).toEqual({ deviceId: 'dev-2', at: 2_000 });
    await records.dropped(3_000);
    await records.named('srv.3');
    expect(store.value()).toEqual({ deviceId: 'dev-2', at: 2_000, droppedAt: 3_000 });
  });

  it('a clear made while a drop is marked stands: the record never comes back', async () => {
    const store = memoryStore(RECORD);
    const records = createRejoinRecords(store);
    await records.read();
    const dropping = records.dropped(9_000);
    await records.clear();
    await dropping;
    expect(store.value()).toBeNull();
    expect(await records.read()).toBeNull();
  });
});
