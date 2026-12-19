import AsyncStorage from '@react-native-async-storage/async-storage';

import { ApiError } from '@/api/client';
import type { PairingPayload } from '@/api/types';
import { setConnectionAliases } from '@/lib/connection-id';
import { WATCH_LEDGER_KEY } from '@/lib/storage-keys';
import { type Connection, useSession } from '@/stores/session';

const mockRead = jest.fn();
const mockSendPair = jest.fn();
const mockSendBook = jest.fn();
const mockSendRemove = jest.fn();
const mockCancelPair = jest.fn();
jest.mock('./link', () => ({
  watchLink: {
    supported: true,
    read: () => mockRead(),
    subscribe: () => {},
    sendPair: (m: unknown) => mockSendPair(m),
    sendBook: (m: unknown) => mockSendBook(m),
    sendRemove: (m: unknown) => mockSendRemove(m),
    cancelPair: (account: string) => mockCancelPair(account),
  },
}));
jest.mock('@/lib/device', () => ({ getDeviceName: () => 'iPhone' }));

/* eslint-disable import/first */
import {
  removeFromWatch,
  sendBookToWatch,
  setUpWatch,
  WatchBusyError,
  WatchSendError,
} from './send';
import { ledgerRows, useWatchLedger } from './watch-ledger';
import { NO_WATCH } from './watch-model';
import { forgetPair, refreshWatch, useWatchStore } from './watch-store';
/* eslint-enable import/first */

const connection = {
  id: 'srv.7',
  serverId: 'srv',
  serverUrl: 'https://books.example',
  name: 'Hearthside',
  token: 't',
  user: { id: 7, username: 'ada' },
} as Connection;
const payload = {
  server_name: 'Hearthside',
  base_url: 'https://books.example',
  pairing_token: 'tok',
} as PairingPayload;
const book = { rel_path: 'A/B', title: 'B', author: 'A' };
const NOW = Date.UTC(2026, 10, 5, 12, 0, 0);

const signedInStatus = (userId: number) => ({
  paired: true,
  installed: true,
  watchId: null,
  transfers: [],
  state: {
    signed_in: true,
    server_id: 'srv',
    user_id: userId,
    books: [],
    unsent_events: 0,
    couldnt_sync: 0,
  },
});
const blank = { ...NO_WATCH, paired: true, installed: true };

let api: { pair: jest.Mock };

beforeEach(async () => {
  await AsyncStorage.clear();
  jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
  useWatchStore.setState({
    status: blank,
    pairUntil: {},
    lastPair: undefined,
    passwordEpochs: {},
  });
  mockCancelPair.mockReset().mockResolvedValue(undefined);
  api = { pair: jest.fn(async () => payload) };
  mockRead.mockReset().mockResolvedValue(blank);
  mockSendPair.mockReset().mockResolvedValue(undefined);
  mockSendBook.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  jest.useRealTimers();
});

describe('setUpWatch', () => {
  it('mints a 10-minute token and sends it, noting when it runs out', async () => {
    await setUpWatch(api, connection);
    expect(api.pair).toHaveBeenCalledWith({ ttlSeconds: 600 });
    const message = mockSendPair.mock.calls[0][0];
    expect(message.pairing_token).toBe('tok');
    expect(message.expires_at).toBe(new Date(NOW + 600_000).toISOString());
    expect(useWatchStore.getState().pairUntil['srv.7']).toBe(NOW + 600_000);
  });

  it('counts the expiry from before the request, not from the answer', async () => {
    api.pair.mockImplementation(async () => {
      jest.setSystemTime(NOW + 5_000);
      return payload;
    });
    await setUpWatch(api, connection);
    expect(mockSendPair.mock.calls[0][0].expires_at).toBe(new Date(NOW + 600_000).toISOString());
  });

  it('mints a new token every time', async () => {
    await setUpWatch(api, connection);
    await setUpWatch(api, connection);
    expect(api.pair).toHaveBeenCalledTimes(2);
  });

  it('notes nothing when the server refuses', async () => {
    const refused = new ApiError(403, 'no', 'kid_account');
    api.pair.mockRejectedValue(refused);
    await expect(setUpWatch(api, connection)).rejects.toBe(refused);
    expect(mockSendPair).not.toHaveBeenCalled();
    expect(useWatchStore.getState().pairUntil['srv.7']).toBeUndefined();
  });

  it('says the watch failed when the link does, and notes nothing', async () => {
    mockSendPair.mockRejectedValue(new Error('ERR_NO_WATCH'));
    await expect(setUpWatch(api, connection)).rejects.toBeInstanceOf(WatchSendError);
    expect(useWatchStore.getState().pairUntil['srv.7']).toBeUndefined();
  });
});

describe('sendBookToWatch', () => {
  it('sends only the book to a watch signed in here', async () => {
    mockRead.mockResolvedValue(signedInStatus(7));
    await expect(sendBookToWatch(api, connection, 3, book)).resolves.toEqual({ signInLeft: false });
    expect(api.pair).not.toHaveBeenCalled();
    expect(mockSendPair).not.toHaveBeenCalled();
    expect(mockSendBook.mock.calls[0][0]).toMatchObject({
      type: 'book',
      server_id: 'srv',
      user_id: 7,
      library_id: 3,
      path: 'A/B',
    });
  });

  it('sends the pair first, and the book only once it is out', async () => {
    const order: string[] = [];
    let release!: () => void;
    mockSendPair.mockImplementation(async () => {
      order.push('pair');
      await new Promise<void>((resolve) => (release = resolve));
    });
    mockSendBook.mockImplementation(async () => {
      order.push('book');
    });
    const sending = sendBookToWatch(api, connection, 3, book);
    await jest.advanceTimersByTimeAsync(0);
    expect(order).toEqual(['pair']);
    release();
    await expect(sending).resolves.toEqual({ signInLeft: true });
    expect(order).toEqual(['pair', 'book']);
  });

  it('skips an expired Send after a stalled handoff and accepts a fresh tap', async () => {
    mockSendPair.mockImplementationOnce(async () => {
      jest.setSystemTime(NOW + 7 * 86400_000);
    });
    await expect(sendBookToWatch(api, connection, 3, book)).rejects.toBeInstanceOf(WatchSendError);
    expect(mockSendBook).not.toHaveBeenCalled();
    await sendBookToWatch(api, connection, 3, book);
    expect(mockSendBook).toHaveBeenCalledTimes(1);
  });

  it('brings a pair to a watch signed in to another account', async () => {
    mockRead.mockResolvedValue(signedInStatus(8));
    await sendBookToWatch(api, connection, 3, book);
    expect(mockSendPair).toHaveBeenCalledTimes(1);
  });

  it('reads the watch first: the state is what the session kept, even on a cold start', async () => {
    useWatchStore.setState({ status: signedInStatus(7) });
    mockRead.mockResolvedValue(blank);
    await sendBookToWatch(api, connection, 3, book);
    expect(mockSendPair).toHaveBeenCalledTimes(1);
  });

  it('does not mint again for the next book while a pair is on its way', async () => {
    await sendBookToWatch(api, connection, 3, book);
    // The sign-in is still to do on the watch, so the listener is told again.
    await expect(sendBookToWatch(api, connection, 3, book)).resolves.toEqual({ signInLeft: true });
    expect(api.pair).toHaveBeenCalledTimes(1);
    expect(mockSendBook).toHaveBeenCalledTimes(2);
  });

  it('shares one pair between two books sent at once, both behind it', async () => {
    let release!: () => void;
    mockSendPair.mockImplementation(() => new Promise<void>((resolve) => (release = resolve)));
    const both = Promise.all([
      sendBookToWatch(api, connection, 3, book),
      sendBookToWatch(api, connection, 3, { ...book, rel_path: 'A/C' }),
    ]);
    await jest.advanceTimersByTimeAsync(0);
    expect(mockSendBook).not.toHaveBeenCalled();
    release();
    await both;
    expect(api.pair).toHaveBeenCalledTimes(1);
    expect(mockSendPair).toHaveBeenCalledTimes(1);
    expect(mockSendBook).toHaveBeenCalledTimes(2);
  });

  it('mints again after a failed pair: a refusal is not shared with the next send', async () => {
    api.pair.mockRejectedValueOnce(new ApiError(500, 'no'));
    await expect(sendBookToWatch(api, connection, 3, book)).rejects.toBeInstanceOf(ApiError);
    await sendBookToWatch(api, connection, 3, book);
    expect(api.pair).toHaveBeenCalledTimes(2);
    expect(mockSendBook).toHaveBeenCalledTimes(1);
  });

  describe("another account's pair on its way (D5)", () => {
    const other = { ...connection, id: 'srv.8', user: { id: 8, username: 'bo' } } as Connection;

    beforeEach(() => useSession.setState({ connections: [connection, other] }));
    afterEach(() => {
      useSession.setState({ connections: [] });
      setConnectionAliases({});
    });

    it('refuses the book, naming the account the watch is being set up for', async () => {
      await setUpWatch(api, other);
      const sending = sendBookToWatch(api, connection, 3, book);
      await expect(sending).rejects.toBeInstanceOf(WatchBusyError);
      await expect(sending).rejects.toMatchObject({
        account: { user: 'bo', server: 'Hearthside' },
      });
      expect(mockSendBook).not.toHaveBeenCalled();
      expect(api.pair).toHaveBeenCalledTimes(1);
      expect(Object.keys(useWatchStore.getState().pairUntil)).toEqual(['srv.8']);
    });

    it('names it by its new id when the identity migration has moved it since (fe#322)', async () => {
      useWatchStore.setState({ pairUntil: { old: NOW + 300_000 } });
      setConnectionAliases({ old: other.id });
      await expect(sendBookToWatch(api, connection, 3, book)).rejects.toMatchObject({
        account: { user: 'bo', server: 'Hearthside' },
      });
    });

    it('names nobody, never an empty name or an id, when nothing here knows it (fe#322)', async () => {
      useWatchStore.setState({ pairUntil: { 'gone.3': NOW + 300_000 } });
      await expect(sendBookToWatch(api, connection, 3, book)).rejects.toMatchObject({
        account: null,
      });
      // Saved before usernames were kept.
      const unnamed = { ...other, user: { id: 8, username: '' } } as Connection;
      useSession.setState({ connections: [connection, unnamed] });
      useWatchStore.setState({ pairUntil: { [unnamed.id]: NOW + 300_000 } });
      await expect(sendBookToWatch(api, connection, 3, book)).rejects.toMatchObject({
        account: null,
      });
    });

    it('refuses it even with the watch signed in here: that pair gets there first', async () => {
      mockRead.mockResolvedValue(signedInStatus(7));
      await setUpWatch(api, other);
      await expect(sendBookToWatch(api, connection, 3, book)).rejects.toBeInstanceOf(
        WatchBusyError,
      );
    });

    it('refuses it while that pair is still being minted, before the link has it', async () => {
      let answer = (_p: PairingPayload) => {};
      api.pair.mockReturnValueOnce(new Promise<PairingPayload>((r) => (answer = r)));
      const pairing = setUpWatch(api, other);
      await expect(sendBookToWatch(api, connection, 3, book)).rejects.toMatchObject({
        account: { user: 'bo' },
      });
      expect(api.pair).toHaveBeenCalledTimes(1);
      answer(payload);
      await pairing;
      expect(Object.keys(useWatchStore.getState().pairUntil)).toEqual(['srv.8']);
    });

    it('waits for this setup’s receipt even if the same account was already signed in', async () => {
      const status = signedInStatus(7);
      await setUpWatch(api, connection);
      const id = mockSendPair.mock.calls[0][0].pair_id;
      for (const receipt of ['', 'earlier', id]) {
        mockRead.mockResolvedValue({
          ...status,
          state: { ...status.state, signed_in: receipt !== id, received_pair_id: receipt },
        });
        await refreshWatch();
        expect(!!useWatchStore.getState().pairUntil[connection.id]).toBe(receipt !== id);
      }
      mockSendPair.mockImplementationOnce(async (message) => {
        mockRead.mockResolvedValue({
          ...status,
          state: { ...status.state, received_pair_id: message.pair_id },
        });
        await refreshWatch();
      });
      await setUpWatch(api, connection);
      expect(useWatchStore.getState().pairUntil).toEqual({});
    });

    it("keeps the new account's pair pending when the watch acknowledges the old context", async () => {
      await setUpWatch(api, other);
      const old = mockSendPair.mock.calls[0][0].pair_id;
      await setUpWatch(api, connection);
      const current = mockSendPair.mock.calls[1][0].pair_id;
      const status = signedInStatus(other.user.id);
      mockRead.mockResolvedValue({ ...status, state: { ...status.state, received_pair_id: old } });
      await refreshWatch();
      expect(Object.keys(useWatchStore.getState().pairUntil)).toEqual([connection.id]);
      mockRead.mockResolvedValue({
        ...status,
        state: { ...status.state, user_id: connection.user.id, received_pair_id: current },
      });
      await refreshWatch();
      expect(useWatchStore.getState().pairUntil).toEqual({});
    });

    it('releases only the specific pair the watch refused, including an early receipt', async () => {
      const status = signedInStatus(7);
      await setUpWatch(api, other);
      const old = mockSendPair.mock.calls[0][0].pair_id;
      await setUpWatch(api, other);
      const current = mockSendPair.mock.calls[1][0].pair_id;
      expect(old).not.toBe(current);
      mockRead.mockResolvedValue({ ...status, state: { ...status.state, rejected_pair_id: old } });
      await expect(sendBookToWatch(api, connection, 3, book)).rejects.toBeInstanceOf(
        WatchBusyError,
      );
      mockRead.mockResolvedValue({
        ...status,
        state: { ...status.state, rejected_pair_id: current },
      });
      await sendBookToWatch(api, connection, 3, book);
      expect(mockSendBook).toHaveBeenCalledTimes(1);
      mockSendPair.mockImplementationOnce(async (message) => {
        mockRead.mockResolvedValue({
          ...status,
          state: { ...status.state, rejected_pair_id: message.pair_id },
        });
        await refreshWatch();
      });
      await setUpWatch(api, other);
      expect(useWatchStore.getState().pairUntil).toEqual({});
    });

    it('cancels a legacy pair by user even when another user shares its server', async () => {
      const legacy = { ...connection, id: 'srv' };
      useSession.setState({ connections: [legacy, other] });
      await useSession.getState().removeConnection(legacy.id);
      expect(mockCancelPair.mock.calls).toEqual([['srv.7']]);
    });

    it("does not apply one watch's pending pair to another watch", async () => {
      useWatchStore.setState({ status: { ...blank, watchId: 'one' } });
      await setUpWatch(api, other);
      mockRead.mockResolvedValue({ ...signedInStatus(7), watchId: 'two' });
      await sendBookToWatch(api, connection, 3, book);
      expect(mockSendBook).toHaveBeenCalledTimes(1);
      expect(useWatchStore.getState().pairUntil).toEqual({});
    });

    it('does not mint a queued pair after its connection is removed', async () => {
      let answer!: (p: PairingPayload) => void;
      api.pair.mockReturnValueOnce(new Promise<PairingPayload>((r) => (answer = r)));
      const ahead = setUpWatch(api, connection);
      const queued = setUpWatch(api, other);
      await useSession.getState().removeConnection(other.id);
      answer(payload);
      await ahead;
      await expect(queued).rejects.toBeInstanceOf(WatchSendError);
      expect(api.pair).toHaveBeenCalledTimes(1);
    });

    it('mints for this account once that pair has run out, in its place', async () => {
      await setUpWatch(api, other);
      jest.setSystemTime(NOW + 601_000);
      await sendBookToWatch(api, connection, 3, book);
      expect(api.pair).toHaveBeenCalledTimes(2);
      expect(Object.keys(useWatchStore.getState().pairUntil)).toEqual(['srv.7']);
    });

    it("holds another account's set up until this book's own pair is out (fe#322)", async () => {
      let answer = (_p: PairingPayload) => {};
      api.pair.mockReturnValueOnce(new Promise<PairingPayload>((r) => (answer = r)));
      const sending = sendBookToWatch(api, connection, 3, book);
      // The book's pair is being minted when the card sets the watch up for the other account.
      await jest.advanceTimersByTimeAsync(0);
      expect(api.pair).toHaveBeenCalledTimes(1);
      const setUp = setUpWatch(api, other);
      await jest.advanceTimersByTimeAsync(0);
      expect(api.pair).toHaveBeenCalledTimes(1);
      answer(payload);
      await Promise.all([sending, setUp]);
      expect(api.pair).toHaveBeenCalledTimes(2);
      // Asked last, sent last: the watch keeps the other account's.
      expect(mockSendPair.mock.calls.map(([m]) => m.user_id)).toEqual([7, 8]);
      expect(Object.keys(useWatchStore.getState().pairUntil)).toEqual(['srv.8']);
    });

    it('cancels the removed connection on the native link and allows the other account to send', async () => {
      await setUpWatch(api, other);
      await useSession.getState().removeConnection(other.id);
      expect(mockCancelPair.mock.calls).toEqual([['srv.8']]);
      await sendBookToWatch(api, connection, 3, book);
      expect(mockSendBook).toHaveBeenCalledTimes(1);
    });

    it("drops another account's pair once a forgotten one has gone out over it", async () => {
      await setUpWatch(api, other);
      // Forgotten after the link took it: the link cancelled the other's undelivered pair for it.
      mockSendPair.mockImplementationOnce(async () => forgetPair(connection.id));
      await expect(setUpWatch(api, connection)).rejects.toBeInstanceOf(WatchSendError);
      expect(useWatchStore.getState().pairUntil).toEqual({});
      expect(useWatchStore.getState().lastPair).toBeUndefined();
    });

    it("drops another account's pair when the link rejects a forgotten one waiting for its reply", async () => {
      await setUpWatch(api, other);
      // The link cancelled the other's undelivered pair, then this one while the watch had yet to
      // reply (`cancelPair`), which rejects the send.
      mockSendPair.mockImplementationOnce(async () => {
        forgetPair(connection.id);
        throw new Error('ERR_PAIR_CANCELLED');
      });
      await expect(setUpWatch(api, connection)).rejects.toBeInstanceOf(WatchSendError);
      expect(useWatchStore.getState().pairUntil).toEqual({});
      expect(useWatchStore.getState().lastPair).toBeUndefined();
    });

    it("keeps another account's pair when a forgotten mint never goes out over it", async () => {
      await setUpWatch(api, other);
      let answer = (_p: PairingPayload) => {};
      api.pair.mockReturnValueOnce(new Promise<PairingPayload>((r) => (answer = r)));
      const pairing = setUpWatch(api, connection);
      forgetPair('srv.7');
      answer(payload);
      await expect(pairing).rejects.toBeInstanceOf(WatchSendError);
      expect(mockSendPair.mock.calls.map(([m]) => m.user_id)).toEqual([8]);
      expect(Object.keys(useWatchStore.getState().pairUntil)).toEqual(['srv.8']);
    });
  });

  it('mints again when set up while a forgotten pair is still on its way (fe#322)', async () => {
    let answer = (_p: PairingPayload) => {};
    api.pair.mockReturnValueOnce(new Promise<PairingPayload>((r) => (answer = r)));
    const first = setUpWatch(api, connection);
    forgetPair('srv.7');
    // Joined, it would only bring the pair whose token the password change ended.
    const again = setUpWatch(api, connection);
    expect(again).not.toBe(first);
    answer(payload);
    await Promise.all([expect(first).rejects.toBeInstanceOf(WatchSendError), again]);
    expect(api.pair).toHaveBeenCalledTimes(2);
    expect(mockSendPair).toHaveBeenCalledTimes(1);
    expect(useWatchStore.getState().pairUntil['srv.7']).toBe(NOW + 600_000);
    // A third ask while none is on its way mints afresh, not joining a settled one.
    await setUpWatch(api, connection);
    expect(api.pair).toHaveBeenCalledTimes(3);
  });

  it('forgets a pair still being minted when a password change ends it (fe#322)', async () => {
    let answer = (_p: PairingPayload) => {};
    api.pair.mockReturnValueOnce(new Promise<PairingPayload>((r) => (answer = r)));
    const pairing = setUpWatch(api, connection);
    forgetPair('srv.7');
    answer(payload);
    await expect(pairing).rejects.toBeInstanceOf(WatchSendError);
    expect(mockSendPair).not.toHaveBeenCalled();
    expect(useWatchStore.getState().pairUntil).toEqual({});
    // The next one is noted as ever.
    await setUpWatch(api, connection);
    expect(useWatchStore.getState().pairUntil['srv.7']).toBe(NOW + 600_000);
  });

  it('mints again once the pair on its way was forgotten (a password change ended it)', async () => {
    await sendBookToWatch(api, connection, 3, book);
    forgetPair('srv.7');
    expect(useWatchStore.getState().pairUntil).toEqual({});
    await sendBookToWatch(api, connection, 3, book);
    expect(api.pair).toHaveBeenCalledTimes(2);
  });

  it('repairs a revoked watch sign-in before its next book, even after a phone restart', async () => {
    const original = signedInStatus(7);
    const old = { ...original, watchId: 'one', state: { ...original.state, password_epoch: '' } };
    mockRead.mockResolvedValue(old);
    forgetPair(connection.id);
    useWatchStore.setState({ passwordEpochs: {} }); // Read the change back from storage.
    await expect(sendBookToWatch(api, connection, 3, book)).resolves.toEqual({ signInLeft: true });
    const epoch = mockSendPair.mock.calls[0][0].password_epoch;
    expect(epoch).toEqual(expect.any(String));
    expect(mockSendPair.mock.invocationCallOrder[0]).toBeLessThan(
      mockSendBook.mock.invocationCallOrder[0],
    );
    await sendBookToWatch(api, connection, 3, book);
    expect(api.pair).toHaveBeenCalledTimes(1);
    expect(useWatchStore.getState().pairUntil[connection.id]).toBeDefined();
    mockRead.mockResolvedValue({ ...old, state: { ...old.state, password_epoch: epoch } });
    await expect(sendBookToWatch(api, connection, 3, book)).resolves.toEqual({ signInLeft: false });
    expect(useWatchStore.getState().pairUntil).toEqual({});
    expect(api.pair).toHaveBeenCalledTimes(1);
  });

  it('uses one repair for an older watch and checks another watch separately', async () => {
    const old = signedInStatus(7);
    mockRead.mockResolvedValue({ ...old, watchId: 'one' });
    forgetPair(connection.id);
    await sendBookToWatch(api, connection, 3, book);
    jest.setSystemTime(NOW + 601_000);
    await sendBookToWatch(api, connection, 3, book);
    expect(api.pair).toHaveBeenCalledTimes(1);
    mockRead.mockResolvedValue({ ...old, watchId: 'two' });
    await sendBookToWatch(api, connection, 3, book);
    expect(api.pair).toHaveBeenCalledTimes(2);
  });

  it('stops the book behind a native pair cancelled during handoff', async () => {
    let finish!: () => void;
    mockSendPair.mockImplementation(() => new Promise<void>((r) => (finish = r)));
    const sending = sendBookToWatch(api, connection, 3, book);
    await jest.advanceTimersByTimeAsync(0);
    forgetPair(connection.id);
    finish();
    await expect(sending).rejects.toBeInstanceOf(WatchSendError);
    expect(mockCancelPair).toHaveBeenCalledWith(connection.id);
    expect(mockSendBook).not.toHaveBeenCalled();
    expect(useWatchStore.getState().pairUntil).toEqual({});
  });

  it('mints again once the watch signed in with the pair and has since left the account', async () => {
    await sendBookToWatch(api, connection, 3, book);
    mockRead.mockResolvedValue(signedInStatus(7));
    await refreshWatch();
    expect(useWatchStore.getState().pairUntil).toEqual({});
    mockRead.mockResolvedValue(blank);
    await sendBookToWatch(api, connection, 3, book);
    expect(api.pair).toHaveBeenCalledTimes(2);
  });

  it('keeps a pair on its way while the watch still says it is signed in elsewhere', async () => {
    await sendBookToWatch(api, connection, 3, book);
    mockRead.mockResolvedValue(signedInStatus(8));
    await refreshWatch();
    expect(useWatchStore.getState().pairUntil['srv.7']).toBe(NOW + 600_000);
  });

  it('mints again once the pair sent has run out', async () => {
    await sendBookToWatch(api, connection, 3, book);
    jest.setSystemTime(NOW + 601_000);
    await sendBookToWatch(api, connection, 3, book);
    expect(api.pair).toHaveBeenCalledTimes(2);
  });

  it('sends no book when the pair could not be minted', async () => {
    api.pair.mockRejectedValue(new ApiError(403, 'no'));
    await expect(sendBookToWatch(api, connection, 3, book)).rejects.toBeInstanceOf(ApiError);
    expect(mockSendBook).not.toHaveBeenCalled();
  });

  it('keeps the last answer when the session does not answer', async () => {
    useWatchStore.setState({ status: signedInStatus(7) });
    mockRead.mockRejectedValue(new Error('no session'));
    await sendBookToWatch(api, connection, 3, book);
    expect(mockSendPair).not.toHaveBeenCalled();
  });
});

describe('the ledger', () => {
  const W = 'watch-1';
  const here = { ...signedInStatus(7), watchId: W };
  const rows = () => ledgerRows(useWatchLedger.getState().ledger, W, 'srv.7');

  beforeEach(() => {
    useWatchLedger.setState({ ledger: {} });
    useWatchStore.setState({ status: here, pairUntil: {} });
    mockRead.mockResolvedValue(here);
    mockSendRemove.mockReset().mockResolvedValue(undefined);
  });

  it('holds the row from the moment Send is tapped, not yet handed over', async () => {
    let release = () => {};
    mockSendBook.mockReturnValue(new Promise<void>((r) => (release = r)));
    const sending = sendBookToWatch(api, connection, 3, book);
    // Once the ledger has been read (at once after the first time).
    await jest.advanceTimersByTimeAsync(0);
    expect(rows()).toMatchObject([{ library_id: 3, path: 'A/B', title: 'B', handed_over: false }]);
    release();
    await sending;
    expect(rows()).toMatchObject([{ path: 'A/B', handed_over: true, sent_at: NOW }]);
  });

  it('takes the row back when nothing was sent', async () => {
    mockSendBook.mockRejectedValue(new Error('ERR_NO_WATCH'));
    await expect(sendBookToWatch(api, connection, 3, book)).rejects.toBeInstanceOf(WatchSendError);
    expect(rows()).toEqual([]);
  });

  it('can send again after the Wear Data Layer times out', async () => {
    mockSendBook.mockRejectedValueOnce(
      Object.assign(new Error('Timed out'), { code: 'ERR_NO_ANSWER' }),
    );
    await expect(sendBookToWatch(api, connection, 3, book)).rejects.toBeInstanceOf(WatchSendError);
    expect(rows()).toEqual([]);
    await sendBookToWatch(api, connection, 3, book);
    expect(rows()).toMatchObject([{ path: 'A/B', handed_over: true }]);
  });

  it('puts back what was there when a send again fails', async () => {
    await sendBookToWatch(api, connection, 3, book);
    const before = rows();
    mockSendBook.mockRejectedValue(new Error('ERR_NO_WATCH'));
    await expect(sendBookToWatch(api, connection, 3, book)).rejects.toBeInstanceOf(WatchSendError);
    expect(rows()).toEqual(before);
  });

  it('keeps no row when the watch cannot be named', async () => {
    useWatchStore.setState({ status: signedInStatus(7) });
    mockRead.mockResolvedValue(signedInStatus(7));
    await sendBookToWatch(api, connection, 3, book);
    expect(useWatchLedger.getState().ledger).toEqual({});
  });

  it('names the row once the session has answered, on a cold start', async () => {
    useWatchStore.setState({ status: blank });
    await sendBookToWatch(api, connection, 3, book);
    expect(rows()).toMatchObject([{ path: 'A/B', handed_over: true }]);
  });

  it('sends a remove and says so, the row kept while it is on its way', async () => {
    await sendBookToWatch(api, connection, 3, book);
    mockRead.mockResolvedValue({
      ...here,
      transfers: [{ type: 'remove', account: 'srv.7', library_id: 3, path: 'A/B', failed: false }],
    });
    await removeFromWatch(connection, { library_id: 3, path: 'A/B', title: 'B' });
    expect(mockSendRemove).toHaveBeenCalledWith({
      v: 1,
      type: 'remove',
      server_id: 'srv',
      user_id: 7,
      library_id: 3,
      path: 'A/B',
      asked_at: new Date(NOW).toISOString(),
      sent_at: new Date(NOW).toISOString(),
    });
    expect(rows()).toMatchObject([{ path: 'A/B', remove_at: NOW }]);
  });

  it('asks for the book at the moment Send was tapped, the row and the message alike', async () => {
    let release = () => {};
    mockSendPair.mockReturnValue(new Promise<void>((r) => (release = r)));
    mockRead.mockResolvedValue({ ...here, state: { ...here.state, user_id: 8 } });
    const sending = sendBookToWatch(api, connection, 3, book);
    await jest.advanceTimersByTimeAsync(0);
    // The pair takes its time; the book goes after it.
    jest.setSystemTime(NOW + 4_000);
    release();
    await sending;
    expect(mockSendBook.mock.calls[0][0]).toMatchObject({
      asked_at: new Date(NOW).toISOString(),
      sent_at: new Date(NOW + 4_000).toISOString(),
    });
    expect(rows()[0].sent_at).toBe(NOW);
  });

  it('takes the row back when the watch is being set up for another account', async () => {
    const other = { ...connection, id: 'srv.8', user: { id: 8, username: 'bo' } } as Connection;
    useWatchStore.setState({ pairUntil: { [other.id]: NOW + 300_000 } });
    await expect(sendBookToWatch(api, connection, 3, book)).rejects.toBeInstanceOf(WatchBusyError);
    expect(rows()).toEqual([]);
  });

  it('reads what is kept before it writes a row, on a cold start (fe#219)', async () => {
    const kept = { library_id: 1, path: 'Kept', title: 'Kept', sent_at: 1, handed_over: true };
    await AsyncStorage.setItem(WATCH_LEDGER_KEY, JSON.stringify({ [W]: { 'srv.7': [kept] } }));
    try {
      let fresh!: { send: typeof import('./send'); ledger: typeof import('./watch-ledger') };
      jest.isolateModules(() => {
        fresh = {
          send: jest.requireActual('./send'),
          ledger: jest.requireActual('./watch-ledger'),
        };
        jest.requireActual<typeof import('./watch-store')>('./watch-store').useWatchStore.setState({
          status: here,
          pairUntil: {},
        });
      });
      await fresh.send.sendBookToWatch(api, connection, 3, book);
      const paths = (doc: Record<string, Record<string, { path: string }[]>>) =>
        doc[W]['srv.7'].map((r) => r.path);
      expect(paths(fresh.ledger.useWatchLedger.getState().ledger)).toEqual(['Kept', 'A/B']);
      // What a write kept: both, never the one row written before the read.
      await jest.advanceTimersByTimeAsync(0);
      expect(paths(JSON.parse((await AsyncStorage.getItem(WATCH_LEDGER_KEY)) ?? '{}'))).toEqual([
        'Kept',
        'A/B',
      ]);
    } finally {
      // Never left for the tests after this one, passed or not.
      await AsyncStorage.clear();
    }
  });

  it('notes nothing when the link refuses a remove', async () => {
    await sendBookToWatch(api, connection, 3, book);
    const before = rows();
    mockSendRemove.mockRejectedValue(new Error('ERR_NO_WATCH'));
    await expect(
      removeFromWatch(connection, { library_id: 3, path: 'A/B', title: 'B' }),
    ).rejects.toBeInstanceOf(WatchSendError);
    expect(rows()).toEqual(before);
  });

  describe('asked again, with the watch still listing the book', () => {
    const target = { library_id: 3, path: 'A/B', title: 'B' };
    const copy = { library_id: 3, path: 'A/B', title: 'B', state: 'ready', bytes: 5 };
    const listing = (books: object[]) => ({ ...here, state: { ...here.state, books } });

    beforeEach(async () => {
      // An Apple Watch from 2.7.0 says when the copy was added: at this Send.
      mockRead.mockResolvedValue(listing([{ ...copy, added_at: NOW }]));
      await sendBookToWatch(api, connection, 3, book);
      await removeFromWatch(connection, target);
    });

    it('sends the same message, and the row goes on removing from the new one', async () => {
      const first = rows()[0];
      expect(first.remove_at).toBe(NOW);
      jest.setSystemTime(NOW + 60_000);
      await removeFromWatch(connection, target);
      expect(mockSendRemove).toHaveBeenCalledTimes(2);
      // The same message, sent anew: on Wear OS a new `sent_at` is a new Data Layer item.
      // It keeps the first one's `asked_at`, so a copy added on the watch since stays (fe#219).
      expect(mockSendRemove.mock.calls[1]).toEqual([
        { ...mockSendRemove.mock.calls[0][0], sent_at: new Date(NOW + 60_000).toISOString() },
      ]);
      expect(mockSendRemove.mock.calls[1][0].asked_at).toBe(new Date(NOW).toISOString());
      expect(rows()).toEqual([{ ...first, remove_at: NOW + 60_000, remove_asked_at: NOW }]);
    });

    it('is a new Remove over a copy that does not say when it was added (Wear OS)', async () => {
      // A copy back on the watch since the first Remove reads the same as the one it was for, so
      // the first one's `asked_at` would never take it and the row would say "removing" for good.
      mockRead.mockResolvedValue(listing([copy]));
      await refreshWatch();
      jest.setSystemTime(NOW + 60_000);
      await removeFromWatch(connection, target);
      expect(mockSendRemove.mock.calls[1][0]).toMatchObject({
        asked_at: new Date(NOW + 60_000).toISOString(),
        sent_at: new Date(NOW + 60_000).toISOString(),
      });
      expect(rows()).toMatchObject([{ path: 'A/B', remove_at: NOW + 60_000 }]);
      expect(rows()[0].remove_asked_at).toBeUndefined();
    });

    it('leaves the row as it was when the link refuses', async () => {
      const before = rows();
      expect(before).toHaveLength(1);
      mockSendRemove.mockRejectedValue(new Error('ERR_NO_WATCH'));
      await expect(removeFromWatch(connection, target)).rejects.toBeInstanceOf(WatchSendError);
      expect(rows()).toEqual(before);
    });
  });

  it('asks for a copy stamped by a watch with its clock ahead just after that stamp (fe#322)', async () => {
    // Downloaded on the watch, whose clock runs four minutes ahead, a minute before this Remove.
    const added = NOW + 3 * 60_000;
    const target = { library_id: 3, path: 'A/B', title: 'B' };
    const on = {
      ...here,
      state: { ...here.state, books: [{ ...target, state: 'ready', added_at: added }] },
    };
    mockRead.mockResolvedValue(on);
    await refreshWatch();
    await removeFromWatch(connection, target);
    const sent = mockSendRemove.mock.calls[0][0];
    // The watch takes a copy added no later than the Remove was asked.
    expect(Date.parse(sent.asked_at)).toBeGreaterThan(added);
    expect(sent.sent_at).toBe(new Date(NOW).toISOString());
    // The row goes on removing: that copy is not one added since.
    expect(rows()).toMatchObject([{ remove_at: NOW, remove_asked_at: Date.parse(sent.asked_at) }]);
    // Asked again, it is the same Remove, so a copy the watch adds meanwhile stays.
    jest.setSystemTime(NOW + 10 * 60_000);
    await removeFromWatch(connection, target);
    expect(mockSendRemove.mock.calls[1][0].asked_at).toBe(sent.asked_at);
  });

  it('holds a Remove tapped during a send, so it reaches the watch behind that book', async () => {
    let release = () => {};
    mockSendBook.mockReturnValue(new Promise<void>((r) => (release = r)));
    const sending = sendBookToWatch(api, connection, 3, book);
    const removing = removeFromWatch(connection, { library_id: 3, path: 'A/B', title: 'B' });
    await jest.advanceTimersByTimeAsync(0);
    expect(mockSendBook).toHaveBeenCalledTimes(1);
    expect(mockSendRemove).not.toHaveBeenCalled();
    mockRead.mockResolvedValue({
      ...here,
      transfers: [{ type: 'remove', account: 'srv.7', library_id: 3, path: 'A/B', failed: false }],
    });
    release();
    await Promise.all([sending, removing]);
    expect(mockSendRemove).toHaveBeenCalledTimes(1);
    expect(rows()).toMatchObject([{ path: 'A/B', handed_over: true, remove_at: NOW }]);
  });

  it('still sends the Remove after a send that failed', async () => {
    mockSendBook.mockRejectedValue(new Error('ERR_NO_WATCH'));
    const sending = sendBookToWatch(api, connection, 3, book);
    const removing = removeFromWatch(connection, { library_id: 3, path: 'A/B', title: 'B' });
    await expect(sending).rejects.toBeInstanceOf(WatchSendError);
    await removing;
    expect(mockSendRemove).toHaveBeenCalledTimes(1);
  });

  it('holds a send tapped during a Remove, so it comes behind it and stands', async () => {
    let release = () => {};
    mockSendRemove.mockReturnValue(new Promise<void>((r) => (release = r)));
    const removing = removeFromWatch(connection, { library_id: 3, path: 'A/B', title: 'B' });
    const sending = sendBookToWatch(api, connection, 3, book);
    await jest.advanceTimersByTimeAsync(0);
    expect(mockSendBook).not.toHaveBeenCalled();
    release();
    await Promise.all([removing, sending]);
    expect(rows()).toHaveLength(1);
    expect(rows()[0].remove_at).toBeUndefined();
  });

  it('puts the row on the watch the session names now, not the one it last named', async () => {
    useWatchStore.setState({ status: { ...here, watchId: 'watch-before' } });
    await sendBookToWatch(api, connection, 3, book);
    expect(ledgerRows(useWatchLedger.getState().ledger, 'watch-before', 'srv.7')).toEqual([]);
    expect(rows()).toMatchObject([{ path: 'A/B', handed_over: true }]);
  });

  it('starts afresh when a book is sent again after a Remove', async () => {
    await sendBookToWatch(api, connection, 3, book);
    await removeFromWatch(connection, { library_id: 3, path: 'A/B', title: 'B' });
    await sendBookToWatch(api, connection, 3, book);
    expect(rows()).toHaveLength(1);
    expect(rows()[0].remove_at).toBeUndefined();
    expect(rows()[0].handed_over).toBe(true);
  });
});
