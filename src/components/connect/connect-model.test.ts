import { ApiError, TimeoutError } from '@/api/client';
import type { PeopleList, Progress } from '@/api/types';
import { serverIdOf } from '@/lib/connection-id';
import type { PairingScan } from '@/lib/pairing';

import {
  httpFallback,
  bookTotal,
  isFirstConnection,
  knownToOffer,
  latestPlace,
  pairingFallback,
  proxyOriginsToForget,
  readyLine,
  reconnectAddress,
  repairPlan,
  revealOffset,
  revealSpan,
  scanParams,
  scanReconnect,
  selfSignedMayBeWhy,
  signedInAs,
  unusedProxySet,
} from './connect-model';

const HOME = 'http://192.168.1.20:8080';
const AWAY = 'https://books.example.com';

describe('repairPlan', () => {
  const conn = {
    id: 'srv-1',
    serverUrl: HOME,
    addresses: { home: HOME, away: AWAY },
  };

  it('upgrades a saved HTTP address when the same server answers at its HTTPS away address', () => {
    expect(
      repairPlan({ pending: AWAY, serverId: 'srv-1', connections: [conn], answer: { away: AWAY } }),
    ).toEqual({ serverUrl: AWAY, addresses: { away: AWAY } });
  });

  it("leaves the HTTP home to setSession: an upgrade plans the server's answer as it is", () => {
    expect(
      repairPlan({
        pending: AWAY,
        serverId: 'srv-1',
        connections: [{ id: 'srv-1', serverUrl: HOME }],
        answer: { away: AWAY },
      }),
    ).toEqual({ serverUrl: AWAY, addresses: { away: AWAY } });
  });

  it('keeps the saved HTTP URL when the account signs in at its own HTTPS home address', () => {
    const home = 'https://nas.local:8443';
    const atHome = { ...conn, serverUrl: 'http://books.example.com', addresses: { home } };
    expect(
      repairPlan({ pending: home, serverId: 'srv-1', connections: [atHome], answer: { home } }),
    ).toEqual({ serverUrl: 'http://books.example.com', addresses: { home } });
  });

  it.each([
    ['stored', AWAY, 'https://new-home.example.com', AWAY, HOME],
    ['in the answer', 'https://old-home.example.com', AWAY, AWAY, HOME],
    [
      'neither',
      'https://old-home.example.com',
      'https://new-home.example.com',
      'https://moved.example.com',
      'https://moved.example.com',
    ],
  ])('checks both homes before an HTTPS upgrade (%s)', (_, stored, fresh, pending, saved) => {
    const c = { ...conn, addresses: { home: stored } };
    const plan = repairPlan({
      pending,
      serverId: 'srv-1',
      connections: [c],
      answer: { home: fresh + '/' },
    });
    expect(plan.serverUrl).toBe(saved);
  });

  it('keeps no HTTP home when the HTTPS address it upgrades to is on the home network', () => {
    const lan = 'https://nas.local:8443';
    expect(
      repairPlan({
        pending: lan,
        serverId: 'srv-1',
        connections: [{ id: 'srv-1', serverUrl: HOME }],
      }),
    ).toEqual({ serverUrl: lan, addresses: undefined });
  });

  it('keeps the paired URL for another known HTTPS address', () => {
    const paired = 'https://original.example.com';
    expect(
      repairPlan({
        pending: AWAY,
        serverId: 'srv-1',
        connections: [{ ...conn, serverUrl: paired }],
      }),
    ).toEqual({ serverUrl: paired, addresses: undefined });
  });

  it('stores a new address for the same server when it is not one of its own', () => {
    const moved = 'https://new.example.com';
    expect(repairPlan({ pending: moved, serverId: 'srv-1', connections: [conn] })).toEqual({
      serverUrl: moved,
      addresses: undefined,
    });
  });

  it('saves HTTPS for a reset and identifies the old account by its former paired URL', () => {
    expect(
      repairPlan({
        pending: AWAY,
        serverId: 'srv-2',
        connections: [conn],
        reconnectId: 'srv-1',
        answer: { away: AWAY },
      }),
    ).toEqual({
      serverUrl: AWAY,
      addresses: { home: HOME, away: AWAY },
      resetFrom: { id: conn.id, serverUrl: HOME },
      staleAt: HOME,
    });
  });

  it('does not carry anything over without the reconnect it was started for', () => {
    expect(
      repairPlan({ pending: AWAY, serverId: 'srv-2', connections: [conn], answer: undefined }),
    ).toEqual({ serverUrl: AWAY, addresses: undefined });
  });

  it("keeps a remembered server's paired address when signing in again through its home one", () => {
    const known = {
      serverId: 'srv-9',
      serverUrl: 'https://paired.example.com',
      name: 'Hearthside',
      addresses: { home: HOME },
    };
    expect(
      repairPlan({ pending: HOME, serverId: 'srv-9', connections: [], answer: undefined, known }),
    ).toEqual({ serverUrl: 'https://paired.example.com', addresses: undefined });
    // Another server answering, or an address that isn't the remembered server's: as typed.
    expect(repairPlan({ pending: HOME, serverId: 'other', connections: [], known })).toEqual({
      serverUrl: HOME,
      addresses: undefined,
    });
    expect(repairPlan({ pending: AWAY, serverId: 'srv-9', connections: [], known })).toEqual({
      serverUrl: AWAY,
      addresses: undefined,
    });
  });

  describe('an HTTPS sign-in at a home the answer names', () => {
    const lan = 'http://192.168.1.5:8080';
    const nas = 'https://nas.local:8443';
    const plan = (input: Partial<Parameters<typeof repairPlan>[0]>) =>
      repairPlan({
        pending: nas,
        serverId: 'srv-9',
        connections: [],
        answer: { home: nas },
        ...input,
      });

    it('saves the HTTPS address, never an HTTP URL of a base it did not come through', () => {
      const known = { serverId: 'srv-9', serverUrl: lan, name: 'NAS' };
      expect(plan({ known }).serverUrl).toBe(nas);
      const other = { id: 'srv-9.2', serverId: 'srv-9', serverUrl: lan, user: { id: 2 } };
      expect(plan({ connections: [other], userId: 1 }).serverUrl).toBe(nas);
    });

    it("keeps the signer's own HTTP URL (#577)", () => {
      const own = { id: 'srv-9.1', serverId: 'srv-9', serverUrl: lan, user: { id: 1 } };
      expect(plan({ connections: [own], userId: 1 }).serverUrl).toBe(lan);
    });

    describe("the remembered server's or another person's HTTP URL, its home being the HTTPS one", () => {
      const addresses = { home: nas };
      const known = { serverId: 'srv-9', serverUrl: lan, name: 'NAS', addresses };
      const other = {
        id: 'srv-9.2',
        serverId: 'srv-9',
        serverUrl: lan,
        addresses,
        user: { id: 2 },
      };

      it('is not lent to a sign-in at that home: the HTTPS address is saved', () => {
        // Stale identities are still looked for at the URL it no longer lends.
        const saved = { serverUrl: nas, addresses: { home: nas }, staleAt: lan };
        expect(plan({ known })).toEqual(saved);
        expect(plan({ connections: [other], userId: 1 })).toEqual(saved);
        // Nor when a link's fallback answered at another HTTP address.
        expect(plan({ known, answeredAt: 'http://10.0.0.9:8080' })).toEqual(saved);
      });

      it('is lent when the account signed in at that URL itself (a link fallback)', () => {
        const lent = { serverUrl: lan, addresses: { home: nas } };
        expect(plan({ known, answeredAt: lan })).toEqual(lent);
        expect(plan({ connections: [other], userId: 1, answeredAt: lan })).toEqual(lent);
      });
    });

    describe("a reset's HTTP URL, its home being the HTTPS one", () => {
      const old = { id: 'srv-1.1', serverId: 'srv-1', serverUrl: lan, addresses: { home: nas } };
      const reset = (answeredAt?: string) =>
        plan({ connections: [old], reconnectId: old.id, userId: 1, answeredAt });
      const resetFrom = { id: old.id, serverUrl: lan };

      it('is not lent to a sign-in at that home: the HTTPS address is saved', () => {
        expect(reset()).toEqual({
          serverUrl: nas,
          addresses: { home: nas },
          resetFrom,
          staleAt: lan,
        });
      });

      it('is lent when the account signed in at that URL itself (a link fallback)', () => {
        expect(reset(lan)).toEqual({ serverUrl: lan, addresses: { home: nas }, resetFrom });
      });
    });
  });

  it('a new server keeps the typed address', () => {
    expect(repairPlan({ pending: AWAY, serverId: 'x', connections: [] })).toEqual({
      serverUrl: AWAY,
      addresses: undefined,
    });
  });

  describe('with connection ids that name the user (`<server_id>.<user_id>`)', () => {
    const sam = { ...conn, id: 'srv-1.3', serverId: 'srv-1', user: { id: 3 } };
    const kit = {
      id: 'srv-1.5',
      serverId: 'srv-1',
      serverUrl: 'https://kit.example',
      user: { id: 5 },
    };

    it('matches the connection to the server by its server_id, never its id', () => {
      const paired = { ...sam, serverUrl: 'https://paired.example.com' };
      expect(
        repairPlan({
          pending: AWAY,
          serverId: 'srv-1',
          connections: [paired],
          answer: { away: AWAY },
        }),
      ).toEqual({ serverUrl: paired.serverUrl, addresses: { away: AWAY } });
      // The id alone (a fixture without serverId) is read the same way.
      const { serverId: _s, ...bare } = paired;
      expect(repairPlan({ pending: AWAY, serverId: 'srv-1', connections: [bare] })).toEqual({
        serverUrl: paired.serverUrl,
        addresses: undefined,
      });
    });

    it("prefers the signing-in user's own connection on a server with several", () => {
      expect(
        repairPlan({
          pending: 'https://kit.example',
          serverId: 'srv-1',
          connections: [sam, kit],
          userId: 5,
        }),
      ).toEqual({ serverUrl: 'https://kit.example', addresses: undefined });
      // Another user signing in through one of the server's addresses saves HTTPS, and
      // looks for their stale identity at that connection's paired URL.
      expect(
        repairPlan({ pending: AWAY, serverId: 'srv-1', connections: [sam, kit], userId: 9 }),
      ).toEqual({ serverUrl: AWAY, addresses: undefined, staleAt: HOME });
    });

    it('carries a reset server over from the reconnect it was started for', () => {
      expect(
        repairPlan({
          pending: AWAY,
          serverId: 'srv-2',
          connections: [sam],
          reconnectId: 'srv-1.3',
          answer: { away: AWAY },
          userId: 3,
        }),
      ).toEqual({
        serverUrl: AWAY,
        addresses: { home: HOME, away: AWAY },
        resetFrom: { id: sam.id, serverUrl: HOME },
        staleAt: HOME,
      });
    });
  });
});

it('isFirstConnection: only with no connection before', () => {
  expect(isFirstConnection([])).toBe(true);
  expect(isFirstConnection([{}])).toBe(false);
});

describe('signedInAs', () => {
  const sam = { id: 'srv-1.2', serverId: 'srv-1', user: { id: 2 } };
  const chris = { id: 'srv-1.1', serverId: 'srv-1', user: { id: 1 } };
  const elsewhere = { id: 'srv-2.1', serverId: 'srv-2', user: { id: 1 } };

  it("is the user's own connection on that server", () => {
    expect(signedInAs([sam, elsewhere, chris], 'srv-1', 1)).toBe(chris);
    // A legacy id names the server too.
    const legacy = { id: 'srv-1', user: { id: 1 } };
    expect(signedInAs([legacy], 'srv-1', 1)).toBe(legacy);
  });

  it('is none for another user, another server, or a token the server refused', () => {
    expect(signedInAs([sam, elsewhere], 'srv-1', 1)).toBeUndefined();
    expect(signedInAs([chris], 'srv-2', 1)).toBeUndefined();
    expect(signedInAs([{ ...chris, needsReconnect: 'auth' }], 'srv-1', 1)).toBeUndefined();
    // Saved before user ids were kept: whose it is can't be told, so the link pairs.
    expect(signedInAs([{ id: 'srv-1', user: {} }], 'srv-1', 1)).toBeUndefined();
  });
});

describe('reconnectAddress', () => {
  const entry = { serverId: 'srv-1', serverUrl: AWAY, name: 'Hearthside' };
  const at = (answers: Record<string, string>) => {
    const probe = jest.fn(async (url: string) => answers[url] ?? null);
    return probe;
  };

  it('uses the home address only when the server answers there as itself', async () => {
    const home = { ...entry, addresses: { home: HOME, away: AWAY } };
    const probe = at({ [HOME]: 'srv-1' });
    await expect(reconnectAddress(home, probe, false)).resolves.toBe(HOME);
    // A remembered server is no connection: its server_id is never passed as one (fe#295).
    expect(probe).toHaveBeenCalledWith(HOME);
    // Another box at the same private IP: away.
    await expect(reconnectAddress(home, at({ [HOME]: 'other' }), false)).resolves.toBe(AWAY);
    await expect(reconnectAddress(home, at({}), false)).resolves.toBe(AWAY);
  });

  it('falls back to the remembered address without an away one', async () => {
    const homeOnly = { ...entry, serverUrl: 'https://paired.example', addresses: { home: HOME } };
    await expect(reconnectAddress(homeOnly, at({}), false)).resolves.toBe('https://paired.example');
  });

  it('asks nothing on the web or without a home address', async () => {
    const probe = at({ [HOME]: 'srv-1' });
    const home = { ...entry, addresses: { home: HOME, away: AWAY } };
    await expect(reconnectAddress(home, probe, true)).resolves.toBe(AWAY);
    await expect(reconnectAddress(entry, probe, false)).resolves.toBe(AWAY);
    expect(probe).not.toHaveBeenCalled();
  });
});

describe('revealSpan', () => {
  it('runs from the focused field to the lowest notice under it', () => {
    // The Pixel: tapping the field again brought the keyboard up over the notice.
    expect(revealSpan({ top: 300, bottom: 350 }, [{ top: 370, bottom: 520 }])).toEqual({
      top: 300,
      bottom: 520,
    });
    expect(revealSpan({ top: 300, bottom: 350 }, [])).toEqual({ top: 300, bottom: 350 });
    expect(revealSpan(null, [{ top: 370, bottom: 520 }])).toEqual({ top: 370, bottom: 520 });
    expect(revealSpan(null, [])).toBeNull();
  });

  it('keeps the field in view first when the span is taller than the room', () => {
    const span = revealSpan({ top: 300, bottom: 350 }, [{ top: 370, bottom: 900 }])!;
    const to = revealOffset({
      fieldTop: span.top,
      fieldBottom: span.bottom,
      scrollY: 0,
      viewport: 400,
    });
    expect(to).toBe(300 - 24);
  });
});

describe('pairingFallback', () => {
  const BASE = 'https://192.168.1.205:8080';
  const SAME_HOST = 'http://192.168.1.205:8080';
  const SID = 'srv-home';
  const link = (home?: string, base = BASE, serverId = SID): PairingScan => ({
    base,
    token: 'tok',
    ...(home ? { addresses: { home } } : {}),
    ...(serverId ? { serverId } : {}),
  });
  const down = new TypeError('Network request failed');
  // Home answers as `answers` (null: no answer); records what was asked.
  const probeAs = (answers: string | null) => {
    const asked: string[] = [];
    const probe = async (url: string) => {
      asked.push(url);
      return answers;
    };
    return { asked, probe };
  };
  const fallback = (scan: PairingScan, error: unknown = down) =>
    pairingFallback(scan, error, probeAs(SID).probe);

  it("falls back to the link's plain-http home on the base's own host and port, as its server", async () => {
    const { asked, probe } = probeAs(SID);
    await expect(pairingFallback(link(SAME_HOST), down, probe)).resolves.toBe(SAME_HOST);
    expect(asked).toEqual([SAME_HOST]);
    await expect(fallback(link('http://NAS.local:8080', 'https://nas.local:8080'))).resolves.toBe(
      'http://NAS.local:8080',
    );
    await expect(fallback(link('http://[fd00::5]:8080', 'https://[fd00::5]:8080'))).resolves.toBe(
      'http://[fd00::5]:8080',
    );
  });

  it('never when home answers as another server, or not at all', async () => {
    const other = probeAs('srv-other');
    await expect(pairingFallback(link(SAME_HOST), down, other.probe)).resolves.toBeNull();
    expect(other.asked).toEqual([SAME_HOST]);
    await expect(pairingFallback(link(SAME_HOST), down, probeAs(null).probe)).resolves.toBeNull();
  });

  it("never without the server's id in the link (an older server), and then asks nothing", async () => {
    const { asked, probe } = probeAs(SID);
    await expect(pairingFallback(link(SAME_HOST, BASE, ''), down, probe)).resolves.toBeNull();
    expect(asked).toEqual([]);
  });

  it('never sends the token to a host or port the base did not name, and asks it nothing', async () => {
    const { asked, probe } = probeAs(SID);
    for (const scan of [
      link('http://192.168.1.99:8080'),
      link('http://192.168.1.205:8081'),
      link('http://evil.example:8080'),
      // No port named: https means 443 and http means 80, two different ports.
      link('http://nas.local', 'https://nas.local'),
    ]) {
      await expect(pairingFallback(scan, down, probe)).resolves.toBeNull();
    }
    expect(asked).toEqual([]);
  });

  it('only from an https base to a plain-http home', async () => {
    await expect(fallback(link('https://192.168.1.205:8080'))).resolves.toBeNull();
    await expect(fallback(link(SAME_HOST, SAME_HOST))).resolves.toBeNull();
  });

  it('not without a home address', async () => {
    await expect(fallback(link())).resolves.toBeNull();
    await expect(
      fallback({ ...link(), addresses: { away: 'https://books.example' } }),
    ).resolves.toBeNull();
  });

  it('not after a timeout: a host that never answered would only time out again', async () => {
    await expect(fallback(link(SAME_HOST), new TimeoutError(15000))).resolves.toBeNull();
  });
});

describe('selfSignedMayBeWhy', () => {
  const down = new TypeError('Network request failed');

  it('for an https address on native that could not connect', () => {
    expect(selfSignedMayBeWhy('https://192.168.1.205:8080', down, false)).toBe(true);
    expect(selfSignedMayBeWhy('HTTPS://nas.local', down, false)).toBe(true);
  });

  it('never for plain http, the web, a timeout or a server that answered', () => {
    expect(selfSignedMayBeWhy('http://192.168.1.205:8080', down, false)).toBe(false);
    expect(selfSignedMayBeWhy('https://books.example', down, true)).toBe(false);
    expect(selfSignedMayBeWhy('https://books.example', new TimeoutError(15000), false)).toBe(false);
    expect(selfSignedMayBeWhy('https://books.example', new ApiError(500, 'boom'), false)).toBe(
      false,
    );
  });
});

describe('httpFallback', () => {
  it('offers plain http for an address typed without a scheme', () => {
    expect(httpFallback('mac-studio-3.local:18571')).toBe('http://mac-studio-3.local:18571');
    expect(httpFallback(' 192.168.1.20:8080/ ')).toBe('http://192.168.1.20:8080');
    expect(httpFallback('192.168.1.205:8080')).toBe('http://192.168.1.205:8080');
    expect(httpFallback('books.example.com/audiosilo')).toBe('http://books.example.com/audiosilo');
  });

  it('offers nothing when a scheme was typed, or for no address', () => {
    expect(httpFallback('https://mac-studio-3.local:18571')).toBeNull();
    expect(httpFallback('HTTP://books.example.com')).toBeNull();
    expect(httpFallback('')).toBeNull();
    expect(httpFallback('   ')).toBeNull();
  });
});

it('knownToOffer: only servers this device is not signed in to', () => {
  const a = { serverId: 'a', serverUrl: 'https://a', name: 'A' };
  const b = { serverId: 'b', serverUrl: 'https://b', name: 'B' };
  expect(knownToOffer([a, b], ['a'])).toEqual([b]);
  expect(knownToOffer([a, b], [])).toEqual([a, b]);
});

it('knownToOffer: fed the signed-in servers (serverIdOf), not connection ids', () => {
  const a = { serverId: 'a', serverUrl: 'https://a', name: 'A' };
  const b = { serverId: 'b', serverUrl: 'https://b', name: 'B' };
  const connections = [{ id: 'a.3', serverId: 'a' }, { id: 'legacy' }];
  expect(knownToOffer([a, b], connections.map(serverIdOf))).toEqual([b]);
});

describe('revealOffset', () => {
  it('leaves a visible field alone', () => {
    expect(revealOffset({ fieldTop: 100, fieldBottom: 148, scrollY: 0, viewport: 400 })).toBeNull();
  });

  it('scrolls a field under the keyboard up, keeping a margin below it', () => {
    expect(revealOffset({ fieldTop: 500, fieldBottom: 548, scrollY: 0, viewport: 400 })).toBe(172);
  });

  it('scrolls back to a field above the view', () => {
    expect(revealOffset({ fieldTop: 50, fieldBottom: 98, scrollY: 200, viewport: 400 })).toBe(26);
  });

  it('aligns the top of a field taller than the view', () => {
    expect(
      revealOffset({ fieldTop: 300, fieldBottom: 900, scrollY: 0, viewport: 200, margin: 10 }),
    ).toBe(290);
  });

  it('does nothing before the view has a size', () => {
    expect(revealOffset({ fieldTop: 500, fieldBottom: 548, scrollY: 0, viewport: 0 })).toBeNull();
  });
});

describe('bookTotal', () => {
  const list = (books: number[], unknown = 0): PeopleList => ({
    people: books.map((n, i) => ({ name: `p${i}`, books: n, duration: 0 })),
    unknown,
  });

  it('counts every book once: each author value plus the unknown ones', () => {
    expect(bookTotal([list([3, 2], 1), list([4])])).toBe(10);
  });

  it("takes the server's total_books, which counts a co-written book once (fe#614)", () => {
    // Two authors credited on the same 3 books: the people sum is 6, the books are 3.
    const coWritten: PeopleList = { ...list([3, 3]), total_books: 3 };
    expect(bookTotal([coWritten, { ...list([4], 1), total_books: 5 }])).toBe(8);
  });

  it('falls back to the people sum for an older server without total_books', () => {
    expect(bookTotal([list([3, 3])])).toBe(6);
  });

  it('is null until every list has loaded', () => {
    expect(bookTotal([list([3]), undefined])).toBeNull();
  });

  it('is 0 with no libraries', () => {
    expect(bookTotal([])).toBe(0);
  });
});

describe('latestPlace', () => {
  const p = (path: string, updated: string, extra: Partial<Progress> = {}): Progress => ({
    library_id: 1,
    path,
    position: 100,
    duration: 1000,
    finished: false,
    playback_speed: 1,
    version: 1,
    device_id: 'd',
    updated_at: updated,
    ...extra,
  });

  it('is the newest book started and not finished', () => {
    const rows = [
      p('a', '2026-01-01T00:00:00Z'),
      p('b', '2026-03-01T00:00:00Z', { finished: true }),
      p('c', '2026-02-01T00:00:00Z'),
      p('d', '2026-04-01T00:00:00Z', { position: 0 }),
    ];
    expect(latestPlace(rows)?.path).toBe('c');
  });

  it('is undefined with nothing in progress', () => {
    expect(latestPlace(undefined)).toBeUndefined();
    expect(latestPlace([p('a', 'x', { finished: true })])).toBeUndefined();
  });
});

describe('readyLine', () => {
  it('waits for the libraries and the count', () => {
    expect(readyLine({ libraries: undefined, books: 3 })).toBeNull();
    expect(readyLine({ libraries: ['A'], books: undefined })).toBeNull();
  });

  it('names a few libraries with the book count', () => {
    expect(readyLine({ libraries: ['A', 'B'], books: 12 })).toEqual({
      kind: 'booksIn',
      books: 12,
      names: ['A', 'B'],
    });
  });

  it('counts many libraries instead of naming them', () => {
    expect(readyLine({ libraries: ['A', 'B', 'C', 'D', 'E'], books: 9 })).toEqual({
      kind: 'booksAcross',
      books: 9,
      libraries: 5,
    });
  });

  it('names the libraries alone when the server cannot count books', () => {
    expect(readyLine({ libraries: ['A'], books: null })).toEqual({
      kind: 'librariesIn',
      libraries: 1,
      names: ['A'],
    });
    expect(readyLine({ libraries: ['A', 'B', 'C', 'D', 'E'], books: null })).toEqual({
      kind: 'librariesCount',
      libraries: 5,
    });
  });

  it('is empty with no library or no book', () => {
    expect(readyLine({ libraries: [], books: 0 })).toEqual({ kind: 'empty' });
    expect(readyLine({ libraries: ['A'], books: 0 })).toEqual({ kind: 'empty' });
  });
});

it("scanReconnect keeps a reconnect only for a code of that connection's paired or away address", () => {
  const connections = [
    { id: 'srv-1.1', serverUrl: HOME, addresses: { home: HOME, away: AWAY } },
    { id: 'srv-9.1', serverUrl: 'https://other.example.com' },
  ];
  // Its paired address, or its away one (the code's base is often the public address).
  expect(scanReconnect('srv-1.1', HOME, connections)).toBe('srv-1.1');
  expect(scanReconnect('srv-1.1', `${AWAY}/`, connections)).toBe('srv-1.1');
  // A code for another server is a new connection; so is one with no reconnect, or a
  // reconnect of a connection this device no longer has.
  expect(scanReconnect('srv-1.1', 'https://other.example.com', connections)).toBeUndefined();
  expect(scanReconnect(undefined, AWAY, connections)).toBeUndefined();
  expect(scanReconnect('gone.1', AWAY, connections)).toBeUndefined();
  // Never for a home address it was not paired at: another box can sit at that private
  // address on another network, and its code must not read as this server reset.
  const paired = [{ id: 'srv-1.1', serverUrl: AWAY, addresses: { home: HOME, away: AWAY } }];
  expect(scanReconnect('srv-1.1', HOME, paired)).toBeUndefined();
  expect(scanReconnect('srv-1.1', AWAY, paired)).toBe('srv-1.1');
});

it("scanParams carries the addresses, the server's id, the user and the book only when the code has them", () => {
  expect(scanParams({ base: AWAY, token: 't' })).toEqual({ server: AWAY, token: 't' });
  expect(
    scanParams({
      base: AWAY,
      token: 't',
      addresses: { home: HOME, away: AWAY },
      serverId: 'srv-1',
      userId: 1,
      book: { libraryId: 2, path: 'A/B & C' },
    }),
  ).toEqual({
    server: AWAY,
    token: 't',
    home: HOME,
    away: AWAY,
    sid: 'srv-1',
    uid: '1',
    book: '2',
    path: 'A/B & C',
  });
});

// fe#295: a set outlives every sign-out; forgetting its server is what removes it.
describe('proxyOriginsToForget', () => {
  const set = (origin: string) => ({ origin, headers: [{ name: 'X-Proxy', value: 's' }] });
  const entry = { serverUrl: AWAY, addresses: { home: HOME, away: AWAY } };
  const sets = { [AWAY]: set(AWAY), 'https://other.example.net': set('https://other.example.net') };

  it("names the sets kept for the forgotten server's addresses, and no other server's", () => {
    expect(proxyOriginsToForget(entry, sets, [])).toEqual([AWAY]);
    expect(proxyOriginsToForget(entry, {}, [])).toEqual([]);
    expect(proxyOriginsToForget({ serverUrl: HOME }, sets, [])).toEqual([]);
  });

  it('keeps a set someone signed in, or another remembered server, still reaches', () => {
    expect(proxyOriginsToForget(entry, sets, [{ serverUrl: `${AWAY}/` }])).toEqual([]);
    expect(
      proxyOriginsToForget(entry, sets, [{ serverUrl: HOME, addresses: { away: AWAY } }]),
    ).toEqual([]);
    expect(proxyOriginsToForget(entry, sets, [{ serverUrl: HOME }])).toEqual([AWAY]);
  });
});

// fe#295: the connect screen shows and removes a set only while nobody is signed in through it.
describe('unusedProxySet', () => {
  const set = { origin: AWAY, headers: [{ name: 'X-Proxy', value: 's' }] };
  const sets = { [AWAY]: set };

  it("is the address's kept set while no connection reaches that address", () => {
    expect(unusedProxySet(AWAY, sets, [])).toBe(set);
    expect(unusedProxySet(AWAY, sets, [{ serverUrl: HOME }])).toBe(set);
    expect(unusedProxySet(AWAY, {}, [])).toBeNull();
    expect(unusedProxySet(null, sets, [])).toBeNull();
  });

  it('is none once someone is signed in through it, at any of their addresses', () => {
    expect(unusedProxySet(AWAY, sets, [{ serverUrl: `${AWAY}/` }])).toBeNull();
    expect(unusedProxySet(AWAY, sets, [{ serverUrl: HOME, addresses: { away: AWAY } }])).toBeNull();
  });
});
