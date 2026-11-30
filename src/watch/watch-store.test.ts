import { type Connection, useSession } from '@/stores/session';

// A link with no native cancellation (Android, or an iOS binary from before it).
jest.mock('./link', () => ({
  watchLink: {
    supported: true,
    read: jest.fn(),
    subscribe: () => {},
    sendPair: jest.fn(),
    sendBook: jest.fn(),
    sendRemove: jest.fn(),
  },
}));

/* eslint-disable import/first */
import { forgetPair, passwordEpochFor } from './watch-store';
/* eslint-enable import/first */

const legacy = {
  id: 'srv',
  serverId: 'srv',
  serverUrl: 'https://books.example',
  name: 'Hearthside',
  token: 't',
  user: { id: 7, username: 'ada' },
} as Connection;

it("drops a removed legacy connection's password stamp, kept under its account", async () => {
  useSession.setState({ connections: [legacy] });
  forgetPair(legacy.id);
  expect(await passwordEpochFor('srv.7')).toEqual(expect.any(String));
  await useSession.getState().removeConnection(legacy.id);
  expect(await passwordEpochFor('srv.7')).toBeUndefined();
});
