import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The hand-written service worker (`public/sw.js`), run against fake worker globals: its
 * install precache, and the navigation branch that keeps the app shell out of the ebook
 * reader's frame (fe#164) while answering that frame from the cache offline (PLAYER-01).
 */

const SCOPE = 'https://h/web/';
const READER = `${SCOPE}reader.html`;
const SHELL = 'audiosilo-shell-build-test';

type Handler = (event: unknown) => void;
type FakeRequest = { url: string; method: string; mode: string; destination: string };

/** A fake Response: just what the worker and these tests read. */
class FakeResponse {
  constructor(
    public body: string,
    public init: { status?: number } = {},
  ) {}
  get ok() {
    return (this.init.status ?? 200) < 400;
  }
  get status() {
    return this.init.status ?? 200;
  }
  type = 'basic';
  headers = { get: () => null };
  async text() {
    return this.body;
  }
  clone() {
    return new FakeResponse(this.body, this.init);
  }
}

/** A worker with its caches and a network that is up (`online`) or down; `served` is what
 * the server answers per url (a 404 for anything else); `active`: another worker of the
 * registration is already working (an update, not a first visit). */
function worker({
  online = true,
  served = {} as Record<string, string | FakeResponse>,
  active = false,
  catalogs = {} as Record<string, string>,
} = {}) {
  const handlers = new Map<string, Handler>();
  const stores = new Map<string, Map<string, FakeResponse>>();
  const net = { online };
  const urlOf = (r: string | { url: string }) => (typeof r === 'string' ? r : r.url);
  const fetch = jest.fn(async (r: string | { url: string }) => {
    if (!net.online) throw new TypeError('Failed to fetch');
    const url = urlOf(r);
    const answer = served[url];
    if (answer instanceof FakeResponse) return answer.clone();
    return answer !== undefined
      ? new FakeResponse(answer)
      : new FakeResponse('nope', { status: 404 });
  });
  const open = async (name: string) => {
    let store = stores.get(name);
    if (!store) stores.set(name, (store = new Map()));
    const s = store;
    return {
      match: async (r: string | { url: string }) => s.get(urlOf(r)),
      put: async (r: string | { url: string }, res: FakeResponse) => void s.set(urlOf(r), res),
      keys: async () => [...s.keys()].map((url) => ({ url })),
      delete: async (r: string | { url: string }) => s.delete(urlOf(r)),
      add: async (r: string | { url: string }) => {
        const res = await fetch(r);
        if (!res.ok) throw new TypeError(`bad response ${res.status}`);
        s.set(urlOf(r), res);
      },
    };
  };
  const caches = {
    open,
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
    // Every cache in the order they were made, or only `cacheName`'s; never makes one.
    match: async (r: string | { url: string }, options: { cacheName?: string } = {}) => {
      for (const [name, store] of stores) {
        if (options.cacheName !== undefined && name !== options.cacheName) continue;
        const hit = store.get(urlOf(r));
        if (hit) return hit;
      }
      return undefined;
    },
  };
  const self = {
    location: { href: `${SCOPE}sw.js`, origin: 'https://h' },
    registration: { scope: SCOPE, active: active ? {} : null },
    addEventListener: (type: string, fn: Handler) => handlers.set(type, fn),
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
  };
  class FakeRequestCtor {
    constructor(
      public url: string,
      public init: unknown = {},
    ) {}
  }
  const source = readFileSync(join(__dirname, '../../public/sw.js'), 'utf8').replace(
    '/* precache manifest */ null',
    JSON.stringify({
      id: 'test',
      start: [ENTRY.slice(SCOPE.length)],
      routes: [],
      fonts: [],
      catalogs,
    }),
  );
  new Function('self', 'caches', 'fetch', 'Response', 'Request', source)(
    self,
    caches,
    fetch,
    FakeResponse,
    FakeRequestCtor,
  );

  /** Runs an extendable event's handler and waits for what it extended. */
  const dispatch = async (type: string, extra: Record<string, unknown> = {}) => {
    const waits: Promise<unknown>[] = [];
    let response: Promise<FakeResponse> | undefined;
    handlers.get(type)!({
      ...extra,
      waitUntil: (p: Promise<unknown>) => waits.push(p),
      respondWith: (p: Promise<FakeResponse>) => (response = p),
    });
    const answer = await response;
    await Promise.all(waits);
    return answer;
  };
  const navigate = (url: string, destination = 'document') =>
    dispatch('fetch', {
      request: { url, method: 'GET', mode: 'navigate', destination } satisfies FakeRequest,
    });
  const cached = (url: string, cache = SHELL) => stores.get(cache)?.get(url)?.body;
  /** Puts `entries` into cache `name` (made now: after any made before). */
  const seed = (name: string, entries: Record<string, string>) =>
    stores.set(name, new Map(Object.entries(entries).map(([u, b]) => [u, new FakeResponse(b)])));
  const asset = (url: string, destination = 'script') =>
    dispatch('fetch', {
      request: { url, method: 'GET', mode: 'no-cors', destination } satisfies FakeRequest,
    });
  return { dispatch, navigate, asset, cached, seed, stores, net, fetch };
}

// The manifest's one start chunk, which the shell must name for the install to keep it.
const ENTRY = `${SCOPE}_expo/static/js/web/entry-abc.js`;
const SHELL_HTML = '<script src="/web/_expo/static/js/web/entry-abc.js"></script>';
const SHELL_ONLY = { [SCOPE]: SHELL_HTML, [ENTRY]: '' };
const SITE = { ...SHELL_ONLY, [READER]: '<reader>' };

describe('sw.js', () => {
  it('precaches the app shell and the reader document on install (PLAYER-01)', async () => {
    const sw = worker({ served: SITE });
    await sw.dispatch('install');
    expect(sw.cached(SCOPE)).toBe(SHELL_HTML);
    expect(sw.cached(READER)).toBe('<reader>');
    expect(sw.cached(ENTRY)).toBe('');
  });

  it('opens the reader offline from the precache, though it never opened online', async () => {
    const sw = worker({ served: SITE });
    await sw.dispatch('install');
    sw.net.online = false;
    const res = await sw.navigate(READER, 'iframe');
    expect(res?.body).toBe('<reader>');
  });

  it('installs on a first visit whose precache fails, so downloaded media still plays', async () => {
    // The server's root is not this build's shell: nothing is kept, yet the worker installs.
    const sw = worker({ served: { [SCOPE]: '<p>another build</p>' } });
    await sw.dispatch('install');
    expect(sw.cached(SCOPE)).toBeUndefined();
  });

  it('fails an update whose precache fails, keeping the working worker', async () => {
    const sw = worker({ served: { [SCOPE]: '<p>another build</p>' }, active: true });
    await expect(sw.dispatch('install')).rejects.toThrow('does not match build');
  });

  it('still installs with the shell when the server has no reader (an older server)', async () => {
    const sw = worker({ served: SHELL_ONLY });
    await sw.dispatch('install');
    expect(sw.cached(SCOPE)).toBe(SHELL_HTML);
    expect(sw.cached(READER)).toBeUndefined();
  });

  it('never answers the reader document with the app shell, offline included (fe#164)', async () => {
    const sw = worker({ served: SHELL_ONLY });
    await sw.dispatch('install');
    sw.net.online = false;
    const res = await sw.navigate(READER, 'iframe');
    expect(res?.status).toBe(503);
    expect(res?.body).toBe('Offline');
  });

  it('serves the reader fresh online, keeping that copy for offline', async () => {
    const sw = worker({ served: SITE });
    await sw.dispatch('install');
    const res = await sw.navigate(READER, 'iframe');
    expect(res?.body).toBe('<reader>');
    expect(sw.fetch).toHaveBeenLastCalledWith(expect.objectContaining({ url: READER }));
  });

  // PLAYER-14: Chrome lost a pagehide keepalive POST (the listening span) from a page this
  // worker controls; every non-GET goes straight to the network instead.
  it('routes every non-GET request around the worker on install (PLAYER-14)', async () => {
    const sw = worker({ served: SITE });
    const addRoutes = jest.fn(async () => {});
    await sw.dispatch('install', { addRoutes });
    expect(addRoutes).toHaveBeenCalledTimes(1);
    const rules = (addRoutes.mock.calls[0] as unknown[])[0];
    expect(rules).toEqual(
      ['POST', 'PUT', 'PATCH', 'DELETE'].map((requestMethod) => ({
        condition: { requestMethod },
        source: 'network',
      })),
    );
    expect(sw.cached(SCOPE)).toBe(SHELL_HTML);
  });

  it.each([
    ['refuses the rules', () => Promise.reject(new TypeError('bad rule'))],
    [
      'throws',
      () => {
        throw new TypeError('not supported');
      },
    ],
  ])('still installs when the browser %s', async (_, addRoutes) => {
    const sw = worker({ served: SITE });
    await sw.dispatch('install', { addRoutes });
    expect(sw.cached(SCOPE)).toBe(SHELL_HTML);
    expect(sw.cached(READER)).toBe('<reader>');
  });

  it('passes a POST through untouched where routes are not supported', async () => {
    const sw = worker({ served: SITE });
    await sw.dispatch('install');
    const res = await sw.dispatch('fetch', {
      request: {
        url: 'https://h/api/v1/libraries/1/history',
        method: 'POST',
        mode: 'cors',
        destination: '',
      },
    });
    expect(res).toBeUndefined();
    expect(sw.fetch).not.toHaveBeenCalledWith(
      expect.objectContaining({ url: 'https://h/api/v1/libraries/1/history' }),
    );
  });

  it("never keeps a page whose address carries a one-time value (a sign-on's flow, a pairing token)", async () => {
    const LANDING = `${SCOPE}connect?oidc=1&flow=aZ09-_aZ09-_aZ09`;
    const PAIRING = `${SCOPE}connect?token=pair-tok`;
    const PAGE = `${SCOPE}library`;
    const sw = worker({
      served: { ...SITE, [LANDING]: SHELL_HTML, [PAIRING]: SHELL_HTML, [PAGE]: SHELL_HTML },
    });
    for (const url of [LANDING, PAIRING, PAGE])
      expect((await sw.navigate(url))?.body).toBe(SHELL_HTML);
    expect(sw.cached(LANDING)).toBeUndefined();
    expect(sw.cached(PAIRING)).toBeUndefined();
    // Any other page is still kept for offline.
    expect(sw.cached(PAGE)).toBe(SHELL_HTML);
  });

  it('answers any other offline navigation with the app shell', async () => {
    const sw = worker({ served: SITE });
    await sw.dispatch('install');
    sw.net.online = false;
    const res = await sw.navigate(`${SCOPE}library`);
    expect(res?.body).toBe(SHELL_HTML);
  });
  // fe#469: a proxy in front of a stopped server answers a page itself (nginx's 502, a
  // gateway timeout, Cloudflare's 52x).
  it.each([502, 504, 520, 521, 522, 523, 524])(
    'answers a page from the offline copy when a gateway answers %i for the server',
    async (status) => {
      const PAGE = `${SCOPE}library`;
      const sw = worker({ served: { ...SITE, [PAGE]: SHELL_HTML } });
      await sw.dispatch('install');
      sw.fetch.mockImplementation(async () => new FakeResponse('<p>Bad gateway</p>', { status }));
      // A page never opened online boots from the app shell.
      expect((await sw.navigate(`${SCOPE}book/1?path=A`))?.body).toBe(SHELL_HTML);
      // The reader's frame gets its own copy, never the shell.
      expect((await sw.navigate(READER, 'iframe'))?.body).toBe('<reader>');
    },
  );

  it("shows the gateway's own page when there is no offline copy (a first visit)", async () => {
    const sw = worker({
      served: { [SCOPE]: new FakeResponse('<p>Bad gateway</p>', { status: 502 }) },
    });
    const res = await sw.navigate(SCOPE);
    expect(res?.status).toBe(502);
    expect(res?.body).toBe('<p>Bad gateway</p>');
  });

  // The start gate's 503 page reloads itself once the gate opens, into the build the server
  // serves then: the offline copy may be the build before an upgrade.
  it("passes a 503 through (the start gate's own page), never the offline copy", async () => {
    const PAGE = `${SCOPE}library`;
    const sw = worker({ served: { ...SITE, [PAGE]: SHELL_HTML } });
    await sw.dispatch('install');
    sw.fetch.mockImplementation(async () => new FakeResponse('<p>Starting</p>', { status: 503 }));
    const res = await sw.navigate(PAGE);
    expect(res?.status).toBe(503);
    expect(res?.body).toBe('<p>Starting</p>');
  });

  it.each([404, 500])("passes the server's own %i through, never the shell", async (status) => {
    const sw = worker({ served: SITE });
    await sw.dispatch('install');
    sw.fetch.mockImplementation(async () => new FakeResponse('<p>its answer</p>', { status }));
    const res = await sw.navigate(`${SCOPE}library`);
    expect(res?.status).toBe(status);
    expect(res?.body).toBe('<p>its answer</p>');
  });

  // fe#469 polish: the install manifest and its icons were cached only when the page asked
  // for them, into the build's cache, so an update's retire dropped them.
  const MANIFEST = `${SCOPE}manifest.json`;
  const ICON = `${SCOPE}icons/icon-192.png`;
  it('precaches the install manifest and the icons with the build', async () => {
    const sw = worker({ served: { ...SITE, [MANIFEST]: '{}', [ICON]: 'png' } });
    await sw.dispatch('install');
    expect(sw.cached(MANIFEST)).toBe('{}');
    expect(sw.cached(ICON)).toBe('png');
  });

  it("keeps the last build's icon when the server cannot send it at install", async () => {
    const sw = worker({ served: SITE, active: true });
    sw.seed('audiosilo-shell-build-old', { [SCOPE]: '<old>', [ICON]: 'old png' });
    await sw.dispatch('install');
    expect(sw.cached(SCOPE)).toBe(SHELL_HTML);
    expect(sw.cached(ICON)).toBe('old png');
  });

  it('names every icon the install manifest and the page name (public/, +html.tsx)', () => {
    const root = join(__dirname, '../..');
    const source = readFileSync(join(root, 'public/sw.js'), 'utf8');
    const manifest = JSON.parse(readFileSync(join(root, 'public/manifest.json'), 'utf8')) as {
      icons: { src: string }[];
    };
    const html = readFileSync(join(root, 'src/app/+html.tsx'), 'utf8');
    const linked = [...html.matchAll(/href=\{`\$\{BASE\}\/([^`]+)`\}/g)].map((m) => m[1]);
    expect(linked).toEqual(expect.arrayContaining(['manifest.json', 'favicon.svg']));
    for (const file of [...manifest.icons.map((i) => i.src), ...linked])
      expect(source).toContain(`'${file}'`);
  });

  it('serves a file of the build before from its kept cache (an open tab of that build)', async () => {
    const OLD = `${SCOPE}_expo/static/js/web/old-123.js`;
    const sw = worker({ served: SITE });
    await sw.dispatch('install');
    sw.seed('audiosilo-shell-build-old', { [OLD]: 'old code' });
    sw.net.online = false;
    expect((await sw.asset(OLD))?.body).toBe('old code');
  });

  // fe#469 polish: a worker from before the manifest, asked to precache this build while its
  // install failed, copied about 60 of this build's files into its own cache, kept until the
  // next deploy. The kept cache keeps only what the build before needs.
  it("drops this build's own files from the build kept for open tabs on activation", async () => {
    const OLD = `${SCOPE}_expo/static/js/web/old-123.js`;
    const sw = worker({ served: SITE, active: true });
    sw.seed('audiosilo-shell-v1', { [SCOPE]: '<old>', [OLD]: 'old code', [ENTRY]: 'copied' });
    await sw.dispatch('install');
    await sw.dispatch('activate');
    expect(sw.cached(OLD, 'audiosilo-shell-v1')).toBe('old code');
    expect(sw.cached(ENTRY, 'audiosilo-shell-v1')).toBeUndefined();
    expect(sw.cached(SCOPE, 'audiosilo-shell-v1')).toBeUndefined();
    expect(sw.cached(ENTRY)).toBe('');
  });

  // Only what this build's cache holds goes: its install takes one catalog of those it
  // names, so another language's copy (the same file in both builds) stays for offline use.
  it('keeps a file this build names but does not hold in the kept build', async () => {
    const OLD = `${SCOPE}_expo/static/js/web/old-123.js`;
    const DE = `${SCOPE}_expo/static/js/web/de-456.js`;
    const sw = worker({ served: SITE, active: true, catalogs: { de: DE.slice(SCOPE.length) } });
    sw.seed('audiosilo-shell-v1', { [SCOPE]: '<old>', [OLD]: 'old code', [DE]: 'german' });
    await sw.dispatch('install');
    await sw.dispatch('activate');
    expect(sw.cached(DE)).toBeUndefined();
    expect(sw.cached(DE, 'audiosilo-shell-v1')).toBe('german');
    sw.net.online = false;
    expect((await sw.asset(DE))?.body).toBe('german');
  });
});
