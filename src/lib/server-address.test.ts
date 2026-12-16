import type { ServerAddresses } from '@/api/types';
import {
  type AddressedConnection,
  addressKind,
  chooseAddress,
  fallbackAddress,
  isOwnAddress,
  lentUrlAfterSignIn,
  mergeAddresses,
  pickAddress,
  PROBE_STARTING,
  sameAddresses,
  sameUrl,
  type ServerIdProbe,
  serverLinkUrl,
  streamBase,
} from '@/lib/server-address';

import mergeVectors from '../../watch-core/Tests/WatchCoreTests/Fixtures/address-merge.json';

const HOME = 'http://192.168.1.20:8080';
const AWAY = 'https://books.example.com';

const conn = (over: Partial<AddressedConnection> = {}): AddressedConnection => ({
  id: 'srv-a',
  serverUrl: AWAY,
  addresses: { home: HOME, away: AWAY },
  ...over,
});

describe('sameUrl / sameAddresses', () => {
  it('ignores trailing slashes only', () => {
    expect(sameUrl('https://h/', 'https://h')).toBe(true);
    expect(sameUrl('https://h/a', 'https://h/b')).toBe(false);
  });
  it('compares both addresses, absent = empty', () => {
    expect(sameAddresses(undefined, {})).toBe(true);
    expect(sameAddresses({ home: HOME }, { home: HOME })).toBe(true);
    expect(sameAddresses({ home: HOME }, { home: HOME, away: AWAY })).toBe(false);
  });
});

describe('mergeAddresses', () => {
  it('keeps what it knew when nothing was said', () => {
    expect(mergeAddresses({ home: HOME }, undefined)).toEqual({ home: HOME });
    expect(mergeAddresses(undefined, undefined)).toBeUndefined();
  });
  it('takes a new home and away', () => {
    expect(mergeAddresses({ home: 'http://10.0.0.2' }, { home: HOME, away: AWAY })).toEqual({
      home: HOME,
      away: AWAY,
    });
  });
  it('keeps the known home when the answer lacks one (read from outside the home network)', () => {
    expect(mergeAddresses({ home: HOME, away: AWAY }, { away: AWAY })).toEqual({
      home: HOME,
      away: AWAY,
    });
  });
  it('drops an away address the server no longer has (its answer is the configuration)', () => {
    expect(mergeAddresses({ home: HOME, away: AWAY }, {})).toEqual({ home: HOME });
    expect(mergeAddresses({ away: AWAY }, {})).toBeUndefined();
  });
  it('drops a kept home that became the away address', () => {
    expect(mergeAddresses({ home: AWAY }, { away: AWAY })).toEqual({ away: AWAY });
  });
  // Both watches read the same cases (AddressPicker.merge): the server's away is its
  // configuration, so a retired public address is never used again.
  it.each(
    mergeVectors as {
      name: string;
      prior: ServerAddresses | null;
      fresh: ServerAddresses | null;
      merged: ServerAddresses | null;
    }[],
  )('merges as the watches do: $name', (v) => {
    expect(mergeAddresses(v.prior ?? undefined, v.fresh ?? undefined)).toEqual(
      v.merged ?? undefined,
    );
  });
});

describe('chooseAddress (the pick rule)', () => {
  it('uses the paired URL when there is no home address', () => {
    expect(chooseAddress(conn({ addresses: { away: 'https://other' } }), null)).toBe(AWAY);
    expect(chooseAddress(conn({ addresses: undefined }), 'srv-a')).toBe(AWAY);
  });
  it('uses home only when it answered with this server_id', () => {
    expect(chooseAddress(conn(), 'srv-a')).toBe(HOME);
  });
  it('never uses a home address that answered as another server', () => {
    expect(chooseAddress(conn(), 'someone-elses-box')).toBe(AWAY);
  });
  it('falls back to away, else the paired URL, when home did not answer', () => {
    expect(chooseAddress(conn(), null)).toBe(AWAY);
    expect(chooseAddress(conn({ serverUrl: HOME, addresses: { home: HOME } }), null)).toBe(HOME);
    expect(
      chooseAddress(conn({ serverUrl: 'https://paired', addresses: { home: HOME } }), null),
    ).toBe('https://paired');
  });
  it('a device paired at home leaves for the away address', () => {
    expect(chooseAddress(conn({ serverUrl: HOME }), null)).toBe(AWAY);
    expect(fallbackAddress(conn({ serverUrl: HOME }))).toBe(AWAY);
  });
});

describe('pickAddress', () => {
  it('asks only the home address, and only when there is one', async () => {
    const probe = jest.fn(async () => 'srv-a');
    expect(await pickAddress(conn(), probe)).toBe(HOME);
    expect(probe).toHaveBeenCalledWith(HOME);
    probe.mockClear();
    expect(await pickAddress(conn({ addresses: { away: AWAY } }), probe)).toBe(AWAY);
    expect(probe).not.toHaveBeenCalled();
  });
  it('uses away when home does not answer', async () => {
    expect(await pickAddress(conn(), async () => null)).toBe(AWAY);
  });

  it('keeps home in use when it answers at the start gate, never picks it fresh', async () => {
    const starting: ServerIdProbe = async () => PROBE_STARTING;
    // Reached, but the answer names no server: only the address already in use keeps it.
    expect(await pickAddress(conn(), starting, HOME)).toBe(HOME);
    expect(await pickAddress(conn(), starting, `${HOME}/`)).toBe(HOME);
    expect(await pickAddress(conn(), starting, AWAY)).toBe(AWAY);
    expect(await pickAddress(conn(), starting)).toBe(AWAY);
    // Unreachable home still falls to away, wherever the connection was.
    expect(await pickAddress(conn(), async () => null, HOME)).toBe(AWAY);
  });
  it('keeps an HTTP away address in use when it answers at the start gate', async () => {
    const httpAway = 'http://books.example.com';
    const c = conn({ addresses: { home: HOME, away: httpAway } });
    const probe: ServerIdProbe = async (url) => (url === HOME ? null : PROBE_STARTING);
    expect(await pickAddress(c, probe, httpAway)).toBe(httpAway);
    expect(await pickAddress(c, probe, AWAY)).toBe(AWAY); // the paired HTTPS URL
  });

  it("matches home against the connection's SERVER, not its id (which names the user too)", async () => {
    const mine = conn({ id: 'srv-a.3', serverId: 'srv-a' });
    expect(await pickAddress(mine, async () => 'srv-a')).toBe(HOME);
    // The id itself is never a server_id: a box answering with it is someone else's.
    expect(await pickAddress(mine, async () => 'srv-a.3')).toBe(AWAY);
    // A fixture with only the new-form id reads its server from it.
    expect(chooseAddress(conn({ id: 'srv-a.3' }), 'srv-a')).toBe(HOME);
  });
});

describe('addressKind / isOwnAddress', () => {
  it('names the address in use', () => {
    const { addresses } = conn();
    expect(addressKind(HOME, addresses)).toBe('home');
    expect(addressKind(`${AWAY}/`, addresses)).toBe('away');
    expect(addressKind('https://paired', addresses)).toBe('paired');
    expect(addressKind(AWAY, undefined)).toBe('paired');
  });
  it('knows the connection own addresses', () => {
    const c = conn({ serverUrl: 'https://paired' });
    expect(isOwnAddress('https://paired', c)).toBe(true);
    expect(isOwnAddress(HOME, c)).toBe(true);
    expect(isOwnAddress(AWAY, c)).toBe(true);
    expect(isOwnAddress('http://10.0.0.9', c)).toBe(false);
  });
});

describe('lentUrlAfterSignIn', () => {
  it('lends an HTTP URL to an HTTPS sign-in only when the account signed in at that URL', () => {
    // Through the lender's HTTPS home or away address: the address signed in at.
    expect(lentUrlAfterSignIn(HOME, AWAY)).toBe(AWAY);
    expect(lentUrlAfterSignIn(HOME, AWAY, AWAY)).toBe(AWAY);
    // A link's HTTP fallback answered at another HTTP address: still never the lender's.
    expect(lentUrlAfterSignIn(HOME, AWAY, 'http://10.0.0.9:8080')).toBe(AWAY);
    // The fallback answered at the lender's URL itself (a trailing slash does not matter).
    expect(lentUrlAfterSignIn(HOME, AWAY, `${HOME}/`)).toBe(HOME);
  });
  it('gives the address signed in at when it is no HTTPS upgrade', () => {
    expect(lentUrlAfterSignIn(AWAY, HOME, AWAY)).toBe(HOME);
    expect(lentUrlAfterSignIn(HOME, 'http://10.0.0.9:8080', HOME)).toBe('http://10.0.0.9:8080');
  });
});

describe('streamBase', () => {
  it('reads the base of a streamed track, keeping a path prefix', () => {
    expect(streamBase(`${HOME}/api/v1/libraries/1/stream?path=a.mp3&token=t`)).toBe(HOME);
    expect(streamBase('https://h/audiosilo/api/v1/libraries/1/stream?path=a')).toBe(
      'https://h/audiosilo',
    );
  });
  it('is null for a downloaded file', () => {
    expect(streamBase('file:///data/downloads/c1/1/book/a.mp3')).toBeNull();
    expect(streamBase('https://h/elsewhere.mp3')).toBeNull();
  });
});

describe('serverLinkUrl', () => {
  const PATH = '/api/v1/me/upcoming/releases.ics?token=secret';

  it('puts the path on the away address when the server has one', () => {
    expect(serverLinkUrl(PATH, { away: 'https://books.example/' }, HOME)).toBe(
      `https://books.example${PATH}`,
    );
    expect(serverLinkUrl('/kosync', { away: 'http://10.0.2.2:8080' }, HOME)).toBe(
      'http://10.0.2.2:8080/kosync',
    );
  });

  it('else on the address this device reaches the server at', () => {
    expect(serverLinkUrl(PATH, undefined, 'https://h')).toBe(`https://h${PATH}`);
    expect(serverLinkUrl(PATH, { away: '' }, 'https://h/')).toBe(`https://h${PATH}`);
    expect(serverLinkUrl(PATH.slice(1), {}, 'https://h')).toBe(`https://h${PATH}`);
    // A home address alone is not where something away from the house can reach it.
    const homeOnly: ServerAddresses = { home: HOME };
    expect(serverLinkUrl('/opds', homeOnly, 'https://h')).toBe('https://h/opds');
  });
});
