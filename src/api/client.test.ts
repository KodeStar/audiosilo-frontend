import { Platform } from 'react-native';

// The device's network as the system reports it (`isDeviceOnline`); a test turns it off.
let mockDeviceOnline: boolean | undefined = true;
const mockNetworkAnswered = jest.fn();
jest.mock('@/lib/device-online', () => ({
  deviceNetworkAnswered: () => mockNetworkAnswered(),
  isDeviceOnline: () => mockDeviceOnline,
}));

/* eslint-disable import/first */
import {
  ApiClient,
  ApiError,
  LegacyExchangeUnansweredError,
  apiErrorKind,
  isIdlessExchange,
  isNotInLibraryError,
  isPlainSeriesQuery,
  isProxyRefusal,
  isRefusedForGood,
  isNoAnswerError,
  isServerAnswer,
  isServerAwayError,
  isServerBusyError,
  isSignedOutError,
  NetworkError,
  OPML_IMPORT_TIMEOUT_MS,
  PodcastFetchPendingError,
  type ProxyRefusalStatus,
  ReadalongMapError,
  SERIES_BATCH_MAX_QUERY_BYTES,
  SERIES_BOOKS_MAX_NAMES,
  UNAUTHORIZED_HEADER,
} from '@/api/client';
import type { AddMemberBody, BridgeEstimate, Listing, SidecarsGenerateResult } from '@/api/types';
import { podcastEpisode, podcastShow, wire2b } from '@/testing/podcast-fixtures';
import { golden2c3, goldenBytes, goldenError, goldenText } from '@/testing/podcast-fixtures-2c3';
import unauthorizedOrigins from '../../watch-core/Tests/WatchCoreTests/Fixtures/unauthorized-origin.json';
/* eslint-enable import/first */

afterEach(() => {
  mockDeviceOnline = true;
});

/** An answer: a JSON `body`, or a raw `text` (a proxy's page), and its headers. */
type FetchResult = {
  status: number;
  body?: unknown;
  text?: string;
  headers?: Record<string, string>;
};

/** Install a fake global fetch driven by `impl`; returns the jest mock. */
function installFetch(impl: (url: string, init: RequestInit) => FetchResult): jest.Mock {
  const mock = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const { status, body, text: raw, headers = {} } = impl(String(input), init ?? {});
    const text = raw ?? (body === undefined ? '' : JSON.stringify(body));
    const lower = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    const res = {
      ok: status >= 200 && status < 300,
      status,
      statusText: `status ${status}`,
      headers: { get: (name: string) => lower.get(name.toLowerCase()) ?? null },
      text: () => Promise.resolve(text),
    } as unknown as Response;
    return Promise.resolve(res);
  });
  globalThis.fetch = mock as unknown as typeof globalThis.fetch;
  return mock;
}

/** A fetch that never resolves until its signal aborts. */
function installHangingFetch() {
  globalThis.fetch = jest.fn(
    (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
        );
      }),
  ) as unknown as typeof globalThis.fetch;
}

function headerValue(init: RequestInit, name: string): string | undefined {
  return (init.headers as Record<string, string> | undefined)?.[name];
}

describe('ApiClient', () => {
  it('trims trailing slashes from the base url', () => {
    const c = new ApiClient('https://h//');
    expect(c.baseUrl).toBe('https://h');
    expect(c.apiUrl('/server')).toBe('https://h/api/v1/server');
  });

  it('builds query strings, skipping null/undefined values', () => {
    const c = new ApiClient('https://h');
    expect(c.apiUrl('/x', { a: 1, b: undefined, c: null, d: 'y' })).toBe(
      'https://h/api/v1/x?a=1&d=y',
    );
  });

  it('omits Authorization when there is no token', () => {
    expect(new ApiClient('https://h').authHeaders()).toEqual({});
    expect(new ApiClient('https://h', 'tok').authHeaders()).toEqual({
      Authorization: 'Bearer tok',
    });
  });

  it('pair sends no body by default, and ttl_seconds when asked for', async () => {
    const fetchMock = installFetch(() => ({ status: 200, body: { pairing_token: 'p' } }));
    const api = new ApiClient('https://x', 'tok');
    await api.pair();
    expect(fetchMock.mock.calls[0][0]).toBe('https://x/api/v1/auth/pair');
    expect(fetchMock.mock.calls[0][1].method).toBe('POST');
    expect(fetchMock.mock.calls[0][1].body).toBeUndefined();
    await api.pair({ ttlSeconds: 600 });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ ttl_seconds: 600 });
    await api.pair({});
    expect(fetchMock.mock.calls[2][1].body).toBeUndefined();
  });

  it('pair cleans the addresses it answers with', async () => {
    installFetch(() => ({
      status: 200,
      body: { pairing_token: 'p', addresses: { home: 'nas.local', away: 'https://b.example/' } },
    }));
    const payload = await new ApiClient('https://x', 'tok').pair();
    expect(payload.addresses).toEqual({ away: 'https://b.example' });
  });

  it('sends the bearer token and parses the JSON body', async () => {
    const fetchMock = installFetch(() => ({ status: 200, body: { name: 'AudioSilo' } }));
    const info = await new ApiClient('https://h', 'tok').serverInfo();
    expect(info).toMatchObject({ name: 'AudioSilo' });
    expect(headerValue(fetchMock.mock.calls[0][1] as RequestInit, 'Authorization')).toBe(
      'Bearer tok',
    );
  });

  it('throws ApiError carrying the server error message on non-2xx', async () => {
    installFetch(() => ({ status: 403, body: { error: 'forbidden' } }));
    await expect(new ApiClient('https://h', 'tok').me()).rejects.toMatchObject({
      name: 'ApiError',
      status: 403,
      message: 'forbidden',
    });
  });

  it("carries the error body's code, and none when the body has none", async () => {
    installFetch(() => ({
      status: 409,
      body: { error: 'member limit reached', code: 'member_limit' },
    }));
    const coded = await new ApiClient('https://h', 'tok')
      .addMember({ name: 'Evie', kind: 'kid', access: 'collections' })
      .catch((e: unknown) => e);
    expect(coded).toBeInstanceOf(ApiError);
    expect(coded).toMatchObject({ status: 409, code: 'member_limit' });

    installFetch(() => ({ status: 403, body: { error: 'forbidden' } }));
    const plain = await new ApiClient('https://h', 'tok').me().catch((e: unknown) => e);
    expect(plain).toMatchObject({ status: 403, message: 'forbidden' });
    expect((plain as ApiError).code).toBeUndefined();

    // A code that is not a string is no code.
    installFetch(() => ({ status: 400, body: { error: 'bad', code: 7 } }));
    const odd = await new ApiClient('https://h', 'tok').me().catch((e: unknown) => e);
    expect((odd as ApiError).code).toBeUndefined();
  });

  it("apiErrorKind: the server's code when the app knows it, else the status's kind", () => {
    expect(apiErrorKind(new ApiError(409, 'x', 'member_limit'))).toBe('member_limit');
    expect(apiErrorKind(new ApiError(403, 'x', 'kid_account'))).toBe('kid_account');
    // A member the admin disabled (their session or pairing): not the generic 409.
    expect(apiErrorKind(new ApiError(409, 'x', 'member_disabled'))).toBe('member_disabled');
    // A generate job for a book whose chapters are still being found (Bridge Phase 1d).
    expect(apiErrorKind(new ApiError(409, 'x', 'detect_open'))).toBe('detect_open');
    // One for a book whose characters and recaps are being shared (Bridge Phase 2b).
    expect(apiErrorKind(new ApiError(409, 'x', 'contribute_open'))).toBe('contribute_open');
    // A code the app doesn't know reads by its status.
    expect(apiErrorKind(new ApiError(409, 'x', 'collection_full'))).toBe('conflict');
    expect(apiErrorKind(new ApiError(429, 'too many attempts'))).toBe('too_many');
    expect(apiErrorKind(new ApiError(404, 'x'))).toBe('not_found');
    expect(apiErrorKind(new ApiError(403, 'x'))).toBe('forbidden');
    // A proxy's own 403 says nothing of what the account may do (fe#295).
    expect(apiErrorKind(new ApiError(403, 'Forbidden', undefined, undefined, true))).toBe('failed');
    expect(apiErrorKind(new ApiError(400, 'x'))).toBe('invalid');
    expect(apiErrorKind(new ApiError(500, 'x'))).toBe('failed');
    // No answer at all.
    expect(apiErrorKind(new TypeError('Network request failed'))).toBe('failed');
    expect(apiErrorKind(undefined)).toBe('failed');
  });

  it('returns undefined for 204 responses', async () => {
    installFetch(() => ({ status: 204 }));
    await expect(new ApiClient('https://h', 'tok').logout()).resolves.toBeUndefined();
  });

  it('unwraps list responses and tolerates a null array', async () => {
    installFetch(() => ({ status: 200, body: { libraries: null } }));
    await expect(new ApiClient('https://h', 'tok').libraries()).resolves.toEqual([]);
  });

  // CONNECT-12: a newer server sends `root` to admins only; a listener's list has none.
  it('reads a library list without the root folder', async () => {
    const lib = { id: 1, name: 'Books', kind: 'books', default_view: 'hybrid', sort_order: 0 };
    installFetch(() => ({ status: 200, body: { libraries: [lib] } }));
    const [got] = await new ApiClient('https://h', 'tok').libraries();
    expect(got).toEqual(lib);
    expect(got.root).toBeUndefined();
  });

  it('embeds the token in media URLs only when present', () => {
    const withTok = new ApiClient('https://h', 'tok');
    expect(withTok.coverUrl(3, 'A/Book')).toContain('token=tok');
    expect(withTok.streamUrl(3, 'A/Book', true)).toMatch(/download=1/);
    expect(new ApiClient('https://h').coverUrl(3, 'A/Book')).not.toContain('token=');
  });

  it('requests a transcoded stream with a mid-file offset only when asked', () => {
    const c = new ApiClient('https://h', 'tok');
    // No opts → neither transcode nor t in the URL.
    const plain = c.streamUrl(3, 'A/Book');
    expect(plain).not.toMatch(/transcode=/);
    expect(plain).not.toMatch(/[?&]t=/);
    // transcode + a positive offset are both encoded.
    const tc = c.streamUrl(3, 'A/Book', false, { transcode: true, t: 42 });
    expect(tc).toMatch(/transcode=1/);
    expect(tc).toMatch(/[?&]t=42/);
    // t=0 (start of file) is omitted - same as no offset, so a seek re-request is unambiguous.
    expect(c.streamUrl(3, 'A/Book', false, { transcode: true, t: 0 })).not.toMatch(/[?&]t=/);
  });

  it('sets a password via POST /auth/password with the documented body', async () => {
    const fetchMock = installFetch(() => ({ status: 204 }));
    await new ApiClient('https://h', 'tok').setPassword('longenough');
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(String(url)).toBe('https://h/api/v1/auth/password');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ password: 'longenough' });
  });

  it("answers what a password change ended (server#285), or nothing from an older server's 204", async () => {
    installFetch(() => ({ status: 200, body: { signed_out: 2 } }));
    expect(await new ApiClient('https://h', 'tok').setPassword('newpass12', 'oldpass12')).toEqual({
      signed_out: 2,
    });
    installFetch(() => ({ status: 204 }));
    expect(await new ApiClient('https://h', 'tok').setPassword('newpass12', 'oldpass12')).toBe(
      undefined,
    );
  });

  it('includes current_password when changing an existing password', async () => {
    const fetchMock = installFetch(() => ({ status: 204 }));
    await new ApiClient('https://h', 'tok').setPassword('newpass12', 'oldpass12');
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({
      password: 'newpass12',
      current_password: 'oldpass12',
    });
  });

  it('posts the documented body shape for exchange', async () => {
    const fetchMock = installFetch(() => ({ status: 200, body: { token: 't', user: {} } }));
    await new ApiClient('https://h').exchange('pair-token', 'iPhone');
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(JSON.parse(init.body as string)).toEqual({
      pairing_token: 'pair-token',
      device_name: 'iPhone',
    });
    expect(headerValue(init, 'Content-Type')).toBe('application/json');
  });

  // Single sign-on (server#235): the start is a page the browser loads, the finish a POST
  // whose answer is the exchange's; the server's 401 codes come through as kinds.
  it('starts single sign-on at /auth/oidc/start?return=web and finishes it by POST', async () => {
    expect(new ApiClient('https://h').oidcStartUrl()).toBe(
      'https://h/api/v1/auth/oidc/start?return=web',
    );
    // The trip's own tag (audiosilo#202), for its finish to echo.
    expect(new ApiClient('https://h').oidcStartUrl('ab'.repeat(32))).toBe(
      `https://h/api/v1/auth/oidc/start?return=web&intent=${'ab'.repeat(32)}`,
    );
    const raw = { home: 'ftp://nas', away: ' https://books.example.com/ ' };
    const fetchMock = installFetch(() => ({
      status: 200,
      body: { token: 't', server_id: 's', user: { id: 1 }, addresses: raw },
    }));
    const session = await new ApiClient('https://h').oidcFinish('iPhone');
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://h/api/v1/auth/oidc/finish');
    expect(init.method).toBe('POST');
    // No tag unless the caller expects one (audiosilo#202).
    expect(JSON.parse(init.body as string)).toEqual({ device_name: 'iPhone' });
    // No token of ours: the server reads its own cookie (the browser's same-origin default).
    expect(headerValue(init, 'Authorization')).toBeUndefined();
    expect(init.credentials).toBeUndefined();
    expect(session).toMatchObject({ token: 't', addresses: { away: 'https://books.example.com' } });
  });

  it('names the tag a finish must have been started with, and reads the echo (audiosilo#202)', async () => {
    const tag = 'ab'.repeat(32);
    const fetchMock = installFetch(() => ({
      status: 200,
      body: { token: 't', server_id: 's', user: { id: 1 }, intent: tag },
    }));
    const session = await new ApiClient('https://h').oidcFinish('iPhone', tag);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({ device_name: 'iPhone', intent: tag });
    expect(session.intent).toBe(tag);
  });

  it('names the flow whose sign-in this tab finishes, only when the return named one (server#406)', async () => {
    const fetchMock = installFetch(() => ({
      status: 200,
      body: { token: 't', server_id: 's', user: { id: 1 } },
    }));
    const key = 'aZ09-_aZ09-_aZ09';
    await new ApiClient('https://h').oidcFinish('iPhone', undefined, key);
    await new ApiClient('https://h').oidcFinish('iPhone', 'ab'.repeat(32), key);
    const bodies = fetchMock.mock.calls.map(([, init]) =>
      JSON.parse((init as RequestInit).body as string),
    );
    expect(bodies).toEqual([
      { device_name: 'iPhone', flow: key },
      { device_name: 'iPhone', intent: 'ab'.repeat(32), flow: key },
    ]);
  });

  it('answers with a session that came back with no echo, for the caller to refuse', async () => {
    installFetch(() => ({ status: 200, body: { token: 't', server_id: 's', user: { id: 1 } } }));
    const session = await new ApiClient('https://h').oidcFinish('iPhone', 'ab'.repeat(32));
    expect(session.token).toBe('t');
    expect(session.intent).toBeUndefined();
  });

  it.each([
    [401, 'oidc_no_sign_in'],
    [401, 'oidc_sign_in_expired'],
    // Another sign-in than the one the request's tag names: no session was made.
    [403, 'oidc_intent_mismatch'],
  ] as const)("a refused finish (%i) carries the server's %s code", async (status, code) => {
    installFetch(() => ({ status, body: { error: 'no', code } }));
    const e = await new ApiClient('https://h')
      .oidcFinish('d', 'ab'.repeat(32))
      .catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect(apiErrorKind(e as InstanceType<typeof ApiError>)).toBe(code);
  });

  it('lists favourites by GET /me/favourites and tolerates a null array', async () => {
    const fetchMock = installFetch(() => ({ status: 200, body: { favourites: null } }));
    await expect(new ApiClient('https://h', 'tok').favourites()).resolves.toEqual([]);
    expect(String(fetchMock.mock.calls[0][0])).toBe('https://h/api/v1/me/favourites');
  });

  // server#193: the wire shape of a folder the scan has not reached that the server
  // would read as a book, passed through as-is; an older server's entry has no flag.
  it('browses GET /libraries/{id}/fs and passes pending_book through', async () => {
    const listing: Listing = {
      path: 'Author X',
      entries: [
        {
          name: 'New Book',
          path: 'Author X/New Book',
          is_dir: true,
          is_audio: false,
          size: 0,
          mod_time: 0,
          pending_book: true,
        },
        // An older server (or a plain folder): no pending_book key at all.
        {
          name: 'Artwork',
          path: 'Author X/Artwork',
          is_dir: true,
          is_audio: false,
          size: 0,
          mod_time: 0,
        },
      ],
      total: 2,
      offset: 0,
    };
    const fetchMock = installFetch(() => ({ status: 200, body: listing }));
    const got = await new ApiClient('https://h', 'tok').browse(2, 'Author X');
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      'https://h/api/v1/libraries/2/fs?path=Author+X',
    );
    expect(got.entries[0].pending_book).toBe(true);
    expect(got.entries[1].pending_book).toBeUndefined();
  });

  it('treats a 404 on favourites as an empty list (older server)', async () => {
    installFetch(() => ({ status: 404, body: { error: 'not found' } }));
    await expect(new ApiClient('https://h', 'tok').favourites()).resolves.toEqual([]);
  });

  it('adds and removes a favourite by path with the right method', async () => {
    const fetchMock = installFetch(() => ({ status: 204 }));
    const c = new ApiClient('https://h', 'tok');
    await c.addFavourite(3, 'Author/Series');
    await c.removeFavourite(3, 'Author/Series');
    const [addUrl, addInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    const [delUrl, delInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(String(addUrl)).toBe('https://h/api/v1/libraries/3/favourites?path=Author%2FSeries');
    expect(addInit.method).toBe('POST');
    expect(String(delUrl)).toBe('https://h/api/v1/libraries/3/favourites?path=Author%2FSeries');
    expect(delInit.method).toBe('DELETE');
  });

  it('creates an API key via POST /auth/tokens and returns the one-time secret + metadata', async () => {
    const fetchMock = installFetch(() => ({
      status: 200,
      body: {
        token: 'sk_live_secret',
        api_key: { id: 7, label: 'Dashboard', created_at: '2026-07-09T10:00:00Z', last_seen: null },
      },
    }));
    const res = await new ApiClient('https://h', 'tok').createApiKey('Dashboard');
    expect(res.token).toBe('sk_live_secret');
    expect(res.api_key).toMatchObject({ id: 7, label: 'Dashboard', last_seen: null });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(String(url)).toBe('https://h/api/v1/auth/tokens');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ label: 'Dashboard' });
    expect(headerValue(init, 'Authorization')).toBe('Bearer tok');
  });

  it('lists API keys via GET /auth/tokens, unwrapping api_keys and tolerating null', async () => {
    const keys = [{ id: 1, label: 'a', created_at: '2026-07-09T10:00:00Z', last_seen: null }];
    const withKeys = installFetch(() => ({ status: 200, body: { api_keys: keys } }));
    await expect(new ApiClient('https://h', 'tok').listApiKeys()).resolves.toEqual(keys);
    expect(String(withKeys.mock.calls[0][0])).toBe('https://h/api/v1/auth/tokens');

    installFetch(() => ({ status: 200, body: { api_keys: null } }));
    await expect(new ApiClient('https://h', 'tok').listApiKeys()).resolves.toEqual([]);
  });

  it('revokes an API key via DELETE /auth/tokens/{id}, succeeding on an empty 204', async () => {
    const fetchMock = installFetch(() => ({ status: 204 }));
    await expect(new ApiClient('https://h', 'tok').revokeApiKey(7)).resolves.toBeUndefined();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(String(url)).toBe('https://h/api/v1/auth/tokens/7');
    expect(init.method).toBe('DELETE');
  });

  it('revokes an API key successfully on an empty 200 body (no JSON to parse)', async () => {
    installFetch(() => ({ status: 200 }));
    await expect(new ApiClient('https://h', 'tok').revokeApiKey(9)).resolves.toBeUndefined();
  });

  it('surfaces the error envelope when creating an API key is refused', async () => {
    installFetch(() => ({ status: 403, body: { error: 'demo accounts cannot mint keys' } }));
    await expect(new ApiClient('https://h', 'tok').createApiKey('x')).rejects.toMatchObject({
      name: 'ApiError',
      status: 403,
      message: 'demo accounts cannot mint keys',
    });
  });

  // --- Enriched metadata (GET /libraries/{id}/meta) --------------------------

  it('fetches book metadata via GET /libraries/{id}/meta?path=, passing the token', async () => {
    const fetchMock = installFetch(() => ({ status: 200, body: { matched: false } }));
    await new ApiClient('https://h', 'tok').bookMeta(3, 'A/Book');
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(String(url)).toBe('https://h/api/v1/libraries/3/meta?path=A%2FBook');
    expect(init.method).toBe('GET');
    expect(headerValue(init, 'Authorization')).toBe('Bearer tok');
  });

  it('passes through a matched metadata envelope unchanged', async () => {
    const envelope = {
      matched: true,
      work: {
        id: 'the-martian',
        title: 'The Martian',
        authors: [{ id: 'andy-weir', name: 'Andy Weir' }],
        language: 'en',
        description: 'Stranded on Mars.',
      },
      recording: { id: 'podium-2013', narrators: [{ id: 'r-c-bray', name: 'R. C. Bray' }] },
      web_url: 'https://meta.audiosilo.app/work?id=the-martian',
    };
    installFetch(() => ({ status: 200, body: envelope }));
    await expect(new ApiClient('https://h', 'tok').bookMeta(1, 'x')).resolves.toEqual(envelope);
  });

  // server#241: the item's work id and its other recordings.
  it('passes through work_id and other_recordings on the item', async () => {
    const recording = {
      id: 8,
      library_id: 2,
      rel_path: 'Kids/Leviathan Wakes',
      is_folder: true,
      title: 'Leviathan Wakes',
      author: 'James S. A. Corey',
      series: 'The Expanse',
      series_index: 1,
      narrator: 'A Full Cast',
      duration: 40_000,
      format: 'm4b',
      size: 1,
      work_id: 'w_lw',
    };
    const item = {
      ...recording,
      id: 7,
      library_id: 1,
      rel_path: 'Corey/LW',
      other_recordings: [recording],
    };
    installFetch(() => ({ status: 200, body: item }));
    const got = await new ApiClient('https://h', 'tok').item(1, 'Corey/LW');
    expect(got.work_id).toBe('w_lw');
    expect(got.other_recordings).toEqual([recording]);
  });

  it('passes through a matched:false result (no ids / no upstream match)', async () => {
    installFetch(() => ({ status: 200, body: { matched: false } }));
    await expect(new ApiClient('https://h', 'tok').bookMeta(1, 'x')).resolves.toEqual({
      matched: false,
    });
  });

  it('passes through an unmatched book with generated content in work (Bridge 1a)', async () => {
    // The server's answer for a book its Bridge generated characters and recaps for, with
    // no community match: the work carries only the generated dimensions.
    const envelope = {
      matched: false,
      work: {
        id: '',
        title: 'The Home Recording',
        characters: [{ id: 'ada', name: 'Ada', reveal: { chapter: 1 } }],
        recaps: [{ through: { chapter: 3 }, text: 'So far.' }],
        recap_summary: { in_short: 'All of it.' },
        generated: { characters: true, recaps: true, generated_at: '2026-10-15T09:00:00Z' },
      },
    };
    installFetch(() => ({ status: 200, body: envelope }));
    const meta = await new ApiClient('https://h', 'tok').bookMeta(1, 'x');
    expect(meta).toEqual(envelope);
    expect(meta.matched).toBe(false);
    expect(meta.work?.generated).toEqual({
      characters: true,
      recaps: true,
      generated_at: '2026-10-15T09:00:00Z',
    });
  });

  it('passes through a generated description, matched or not (Bridge 1c)', async () => {
    // A matched work without a community description carries the description the Bridge
    // wrote on this server; an unmatched book with only a description carries it in work.
    const matched = {
      matched: true,
      work: {
        id: 'the-martian',
        title: 'The Martian',
        authors: [{ id: 'andy-weir', name: 'Andy Weir' }],
        language: 'en',
        generated_description: { text: 'Written here.' },
        generated: { description: true, generated_at: '2026-10-16T09:00:00Z' },
      },
      web_url: 'https://meta.audiosilo.app/work?id=the-martian',
    };
    const unmatched = {
      matched: false,
      work: {
        id: '',
        title: 'The Home Recording',
        authors: [],
        language: '',
        generated_description: { text: 'Written here too.' },
        generated: { description: true, generated_at: '2026-10-16T09:00:00Z' },
      },
    };
    installFetch(() => ({ status: 200, body: matched }));
    const m = await new ApiClient('https://h', 'tok').bookMeta(1, 'x');
    expect(m).toEqual(matched);
    expect(m.work?.generated_description).toEqual({ text: 'Written here.' });
    expect(m.work?.generated?.description).toBe(true);
    installFetch(() => ({ status: 200, body: unmatched }));
    const u = await new ApiClient('https://h', 'tok').bookMeta(1, 'x');
    expect(u).toEqual(unmatched);
    expect(u.matched).toBe(false);
    expect(u.work?.generated_description?.text).toBe('Written here too.');
  });

  it('surfaces an ApiError when the meta service is unavailable (502)', async () => {
    installFetch(() => ({ status: 502, body: { error: 'metadata service unavailable' } }));
    await expect(new ApiClient('https://h', 'tok').bookMeta(1, 'x')).rejects.toMatchObject({
      name: 'ApiError',
      status: 502,
      message: 'metadata service unavailable',
    });
  });

  // --- One work by meta id (GET /meta/work) ----------------------------------

  it('fetches a work via GET /meta/work?id=, url-encoding the id', async () => {
    const fetchMock = installFetch(() => ({ status: 200, body: { work: { id: 'a/b' } } }));
    await new ApiClient('https://h', 'tok').metaWork('a/b');
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(String(url)).toBe('https://h/api/v1/meta/work?id=a%2Fb');
    expect(init.method).toBe('GET');
    expect(headerValue(init, 'Authorization')).toBe('Bearer tok');
  });

  it('unwraps the { work } envelope', async () => {
    const work = {
      id: 'the-martian',
      title: 'The Martian',
      authors: [{ id: 'andy-weir', name: 'Andy Weir' }],
      language: 'en',
      recap_summary: { in_short: 'Stranded on Mars.', ending: 'He gets home.' },
    };
    installFetch(() => ({ status: 200, body: { work } }));
    await expect(new ApiClient('https://h', 'tok').metaWork('the-martian')).resolves.toEqual(work);
  });

  it('surfaces an ApiError for an unknown work id / a server without the route (404)', async () => {
    installFetch(() => ({ status: 404, body: { error: 'not found' } }));
    await expect(new ApiClient('https://h', 'tok').metaWork('nope')).rejects.toMatchObject({
      name: 'ApiError',
      status: 404,
      message: 'not found',
    });
  });

  // --- Player redesign 1a: meta bundle params ---------------------------------

  it('requests meta with include=previous and spoilers=hide only when asked', async () => {
    const fetchMock = installFetch(() => ({ status: 200, body: { matched: false } }));
    const c = new ApiClient('https://h', 'tok');
    await c.bookMeta(3, 'A/Book', undefined, { includePrevious: true, hideSpoilers: true });
    await c.bookMeta(3, 'A/Book', undefined, { includePrevious: true });
    await c.bookMeta(3, 'A/Book', undefined, { includePrevious: false, hideSpoilers: false });
    const urls = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(urls).toEqual([
      'https://h/api/v1/libraries/3/meta?path=A%2FBook&include=previous&spoilers=hide',
      'https://h/api/v1/libraries/3/meta?path=A%2FBook&include=previous',
      // Explicitly-off options produce today's exact request.
      'https://h/api/v1/libraries/3/meta?path=A%2FBook',
    ]);
  });

  it('passes previous, attribution, community_description, chapter_count and local through', async () => {
    const attribution = {
      credit: 'AudioSilo Meta community contributors',
      license: 'CC BY-SA 4.0',
      license_url: 'https://creativecommons.org/licenses/by-sa/4.0/',
      source_url: 'https://meta.audiosilo.app/work?id=b2',
    };
    const envelope = {
      matched: true,
      work: {
        id: 'b2',
        title: 'Book Two',
        authors: [],
        language: 'en',
        community_description: { text: 'A sequel.', license: 'CC BY-SA 4.0' },
        attribution,
      },
      recording: { id: 'r2', narrators: [], chapter_count: 24 },
      series: [
        {
          id: 's',
          name: 'Saga',
          position: '2',
          works: [
            {
              id: 'b1',
              title: 'Book One',
              position: '1',
              authors: [],
              web_url: 'https://meta.audiosilo.app/work?id=b1',
              local: { library_id: 1, path: 'Saga/1' },
            },
          ],
        },
      ],
      previous: [{ id: 'b1', title: 'Book One', authors: [], language: 'en' }],
      web_url: 'https://meta.audiosilo.app/work?id=b2',
    };
    installFetch(() => ({ status: 200, body: envelope }));
    const meta = await new ApiClient('https://h', 'tok').bookMeta(1, 'Saga/2', undefined, {
      includePrevious: true,
    });
    expect(meta).toEqual(envelope);
    if (!meta.matched) throw new Error('expected a matched envelope');
    expect(meta.work.attribution).toEqual(attribution);
    expect(meta.recording?.chapter_count).toBe(24);
    expect(meta.series?.[0].works[0].local).toEqual({ library_id: 1, path: 'Saga/1' });
    expect(meta.previous?.[0].id).toBe('b1');
  });

  // --- Cover sizes -----------------------------------------------------------

  it('keeps the old coverUrl shape when no options are passed', () => {
    expect(new ApiClient('https://h', 'tok').coverUrl(3, 'A/Book')).toBe(
      'https://h/api/v1/libraries/3/cover?path=A%2FBook&token=tok',
    );
  });

  it('appends size and v to the cover URL, keeping the media token', () => {
    const c = new ApiClient('https://h', 'tok');
    expect(c.coverUrl(3, 'A/Book', { size: 320, version: 'ab12' })).toBe(
      'https://h/api/v1/libraries/3/cover?path=A%2FBook&size=320&v=ab12&token=tok',
    );
    expect(c.coverUrl(3, 'A/Book', { size: 160 })).toBe(
      'https://h/api/v1/libraries/3/cover?path=A%2FBook&size=160&token=tok',
    );
    // An empty cover_version is no version.
    expect(c.coverUrl(3, 'A/Book', { version: '' })).toBe(
      'https://h/api/v1/libraries/3/cover?path=A%2FBook&token=tok',
    );
  });

  // --- Community covers (meta_covers) ------------------------------------------

  it('builds the community cover URL from the book and its cover_url, with the media token', () => {
    const c = new ApiClient('https://h', 'tok');
    expect(
      c.communityCoverUrl(3, 'A/Book', 'https://m.media-amazon.com/images/I/x.jpg?a=1&b=2', {
        size: 160,
      }),
    ).toBe(
      'https://h/api/v1/libraries/3/meta/cover?path=A%2FBook' +
        '&url=https%3A%2F%2Fm.media-amazon.com%2Fimages%2FI%2Fx.jpg%3Fa%3D1%26b%3D2' +
        '&size=160&token=tok',
    );
    // No size: the server's default thumbnail. No token: none in the URL.
    expect(new ApiClient('https://h').communityCoverUrl(3, 'A/Book', 'https://c/1.jpg')).toBe(
      'https://h/api/v1/libraries/3/meta/cover?path=A%2FBook&url=https%3A%2F%2Fc%2F1.jpg',
    );
  });

  // --- The player Book's new fields ------------------------------------------

  it('mirrors published, description, cover_color and cover_version on a Book', async () => {
    const body = {
      id: 9,
      library_id: 2,
      rel_path: 'Saga/Book 3',
      is_folder: false,
      title: 'Book 3',
      author: 'A',
      series: 'Saga',
      series_index: 3,
      narrator: 'N',
      duration: 3600,
      format: 'm4b',
      size: 1,
      published: '2014-02',
      description: 'A long blurb.',
      cover_color: { bg: '#102030', accent: '#ff6699', on_accent: '#000000' },
      cover_version: 'ab12cd34ef',
    };
    installFetch(() => ({ status: 200, body }));
    const book = await new ApiClient('https://h', 'tok').item(2, 'Saga/Book 3');
    // Typed reads, so a misnamed mirror field fails the type check, not only a match.
    expect(book.published).toBe('2014-02');
    expect(book.description).toBe('A long blurb.');
    expect(book.cover_color?.bg).toBe('#102030');
    expect(book.cover_color?.accent).toBe('#ff6699');
    expect(book.cover_color?.on_accent).toBe('#000000');
    expect(book.cover_version).toBe('ab12cd34ef');
  });

  // --- Community chapters (chapters_source) ----------------------------------

  const chaptersBody = {
    library_id: 2,
    path: 'Myths/Mythos',
    duration: 3600,
    is_folder: false,
    files: [
      { rel_path: 'Myths/Mythos/Mythos.m4b', seq: 0, duration: 3600, format: 'm4b', size: 1 },
    ],
    chapters: [
      {
        index: 0,
        title: 'Chaos',
        file_index: 0,
        file_path: 'Myths/Mythos/Mythos.m4b',
        start: 0,
        end: 1800,
        book_offset: 0,
      },
    ],
  };

  // Each ChaptersSource passes through untouched.
  it.each([
    'community',
    'generated',
    'id3_chap',
    'podcast_chapters',
    'show_notes',
    'edited',
  ] as const)(
    'passes chapters_source %s through on the chapters and item envelopes',
    async (source) => {
      const fetchMock = installFetch((url) => ({
        status: 200,
        body: url.includes('/chapters')
          ? { ...chaptersBody, chapters_source: source }
          : { id: 9, rel_path: 'Myths/Mythos', chapters_source: source },
      }));
      const c = new ApiClient('https://h', 'tok');
      const data = await c.chapters(2, 'Myths/Mythos');
      expect(String(fetchMock.mock.calls[0][0])).toContain(
        '/libraries/2/chapters?path=Myths%2FMythos',
      );
      // Typed reads, so a misnamed mirror field fails the type check, not only a match.
      expect(data.chapters_source).toBe(source);
      expect(data.chapters[0].title).toBe('Chaos');
      const book = await c.item(2, 'Myths/Mythos');
      expect(book.chapters_source).toBe(source);
    },
  );

  it('leaves chapters_source undefined when the server sends none (files or older server)', async () => {
    installFetch(() => ({ status: 200, body: chaptersBody }));
    const data = await new ApiClient('https://h', 'tok').chapters(2, 'Myths/Mythos');
    expect(data.chapters_source).toBeUndefined();
    expect(data.chapters).toHaveLength(1);
  });

  // --- Browse lists & books filter -------------------------------------------

  it('lists books with filters, cursor and sort encoded, and returns the page', async () => {
    const fetchMock = installFetch(() => ({
      status: 200,
      body: { books: [{ id: 1, title: 'X' }], next_cursor: 'c2' },
    }));
    const page = await new ApiClient('https://h', 'tok').listBooks(2, {
      narrator: 'Kramer & Reading',
      sort: 'title',
      limit: 20,
      cursor: 'c1',
    });
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      'https://h/api/v1/libraries/2/books?narrator=Kramer+%26+Reading&sort=title&limit=20&cursor=c1',
    );
    expect(page).toEqual({ books: [{ id: 1, title: 'X' }], next_cursor: 'c2' });
  });

  it('lists books by a genre or a tag, encoded', async () => {
    const fetchMock = installFetch(() => ({ status: 200, body: { books: [] } }));
    const c = new ApiClient('https://h', 'tok');
    await c.listBooks(2, { genre: 'Science Fiction & Fantasy', limit: 200 });
    await c.listBooks(2, { tag: 'to-read', sort: 'recent' });
    await c.listBooks(2, { genre: undefined, tag: undefined });
    expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
      'https://h/api/v1/libraries/2/books?genre=Science+Fiction+%26+Fantasy&limit=200',
      'https://h/api/v1/libraries/2/books?tag=to-read&sort=recent',
      'https://h/api/v1/libraries/2/books',
    ]);
  });

  it('lists books with no filters and tolerates a null books array', async () => {
    const fetchMock = installFetch(() => ({ status: 200, body: { books: null } }));
    await expect(new ApiClient('https://h', 'tok').listBooks(2)).resolves.toEqual({ books: [] });
    expect(String(fetchMock.mock.calls[0][0])).toBe('https://h/api/v1/libraries/2/books');
  });

  it('unwraps authors into people + unknown', async () => {
    const authors = [{ name: 'Andy Weir', books: 2, duration: 72000 }];
    const fetchMock = installFetch(() => ({ status: 200, body: { authors, unknown: 3 } }));
    await expect(new ApiClient('https://h', 'tok').authors(4)).resolves.toEqual({
      people: authors,
      unknown: 3,
    });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(String(url)).toBe('https://h/api/v1/libraries/4/authors');
    expect(init.method).toBe('GET');
    expect(headerValue(init, 'Authorization')).toBe('Bearer tok');
  });

  it('carries total_books when the server sends it, and leaves it out when not', async () => {
    const authors = [{ name: 'A', books: 2, duration: 1 }];
    installFetch(() => ({ status: 200, body: { authors, unknown: 0, total_books: 1 } }));
    const c = new ApiClient('https://h', 'tok');
    await expect(c.authors(4)).resolves.toStrictEqual({
      people: authors,
      unknown: 0,
      total_books: 1,
    });
    installFetch(() => ({ status: 200, body: { authors, unknown: 0 } }));
    expect(await c.authors(4)).not.toHaveProperty('total_books');
  });

  it('unwraps narrators into people + unknown, tolerating null and a missing count', async () => {
    const fetchMock = installFetch(() => ({ status: 200, body: { narrators: null } }));
    await expect(new ApiClient('https://h', 'tok').narrators(4)).resolves.toEqual({
      people: [],
      unknown: 0,
    });
    expect(String(fetchMock.mock.calls[0][0])).toBe('https://h/api/v1/libraries/4/narrators');
  });

  it('unwraps the series list and tolerates a null array', async () => {
    const series = [{ name: 'Saga', author: 'A', books: 2, duration: 100, positions: [1, 3] }];
    const fetchMock = installFetch(() => ({ status: 200, body: { series } }));
    const c = new ApiClient('https://h', 'tok');
    await expect(c.seriesList(4)).resolves.toEqual(series);
    expect(String(fetchMock.mock.calls[0][0])).toBe('https://h/api/v1/libraries/4/series');
    installFetch(() => ({ status: 200, body: { series: null } }));
    await expect(c.seriesList(4)).resolves.toEqual([]);
  });

  it('asks for every series a book is in only with memberships', async () => {
    const fetchMock = installFetch(() => ({ status: 200, body: { books: [], series: [] } }));
    const c = new ApiClient('https://h', 'tok');
    await c.listBooks(2, { series: 'City Watch', memberships: true });
    await c.listBooks(2, { series: 'City Watch', memberships: false });
    await c.seriesList(2, { memberships: true });
    expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
      'https://h/api/v1/libraries/2/books?series=City+Watch&memberships=1',
      'https://h/api/v1/libraries/2/books?series=City+Watch',
      'https://h/api/v1/libraries/2/series?memberships=1',
    ]);
  });

  // --- Next book -------------------------------------------------------------

  it('fetches the next book via GET /libraries/{id}/next?path= and returns it as is', async () => {
    const body = {
      source: 'community',
      next: { library_id: 2, path: 'Saga/Book 3' },
      book: { id: 9, library_id: 2, rel_path: 'Saga/Book 3', title: 'Book 3' },
      work: {
        id: 'b3',
        title: 'Book 3',
        position: '3',
        authors: [],
        web_url: 'https://meta.audiosilo.app/work?id=b3',
        local: { library_id: 2, path: 'Saga/Book 3' },
      },
    };
    const fetchMock = installFetch(() => ({ status: 200, body }));
    await expect(new ApiClient('https://h', 'tok').nextBook(2, 'Saga/Book 2')).resolves.toEqual(
      body,
    );
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(String(url)).toBe('https://h/api/v1/libraries/2/next?path=Saga%2FBook+2');
    expect(init.method).toBe('GET');
  });

  it('surfaces a timeout as TimeoutError, not AbortError (review finding F3)', async () => {
    installHangingFetch();
    const c = new ApiClient('https://h', 'tok', 10); // 10ms timeout
    // A TimeoutError (not the AbortError a caller cancel raises) lets reachability
    // classify a frozen server as unreachable instead of ignoring it as a cancel.
    await expect(c.serverInfo()).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  // The server may spend its whole 15 s community-metadata budget on /next before it
  // answers from the local series or folder, and on /meta before it fetches the previous
  // works, so those two wait out the server's own 30 s request budget instead. So do an
  // item read and a chapters read, each of which indexes an unscanned book on demand.
  it('gives the requests that wait on community metadata the server budget', async () => {
    jest.useFakeTimers();
    try {
      installHangingFetch();
      const c = new ApiClient('https://h', 'tok'); // the default 15 s
      const outcomes: Record<string, unknown> = {};
      const settle = (name: string, p: Promise<unknown>) =>
        p.catch((e: unknown) => {
          outcomes[name] = e;
        });
      const pending = [
        settle('next', c.nextBook(2, 'Saga/Book 2')),
        // An unscanned book folder is indexed by its item read (fe#154).
        settle('item', c.item(2, 'Saga/Book 2')),
        // So is its chapters read, which the player makes beside it.
        settle('chapters', c.chapters(2, 'Saga/Book 2')),
        settle('previous', c.bookMeta(2, 'Saga/Book 2', undefined, { includePrevious: true })),
        settle('plain', c.bookMeta(2, 'Saga/Book 2')),
        // The Bridge's estimate asks the community what the book and its series have.
        settle('estimate', c.bridgeEstimate(2, 'Saga/Book 2', 'sidecars.generate')),
        // The read-along estimate may hash the book's ebook first.
        settle('readalong', c.readalongEstimate(2, 'Saga/Book 2')),
      ];
      await jest.advanceTimersByTimeAsync(15_000);
      expect(Object.keys(outcomes)).toEqual(['plain']);
      await jest.advanceTimersByTimeAsync(15_000);
      await Promise.all(pending);
      expect(outcomes.next).toMatchObject({ name: 'TimeoutError', timeoutMs: 30_000 });
      expect(outcomes.item).toMatchObject({ name: 'TimeoutError', timeoutMs: 30_000 });
      expect(outcomes.chapters).toMatchObject({ name: 'TimeoutError', timeoutMs: 30_000 });
      expect(outcomes.previous).toMatchObject({ name: 'TimeoutError', timeoutMs: 30_000 });
      expect(outcomes.estimate).toMatchObject({ name: 'TimeoutError', timeoutMs: 30_000 });
      expect(outcomes.readalong).toMatchObject({ name: 'TimeoutError', timeoutMs: 30_000 });
      expect(outcomes.plain).toMatchObject({ name: 'TimeoutError', timeoutMs: 15_000 });
    } finally {
      jest.useRealTimers();
    }
  });

  it('propagates a caller-cancel as AbortError, not a timeout', async () => {
    installHangingFetch();
    const caller = new AbortController();
    const pending = new ApiClient('https://h', 'tok').serverInfo(caller.signal);
    caller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  // --- onAuthError (dead-token detection choke point) -------------------------
  // Every request path funnels through request(); a 401 fires the injected callback so
  // whoever built the client can flag its connection for reconnect. 403 (scope denial),
  // 500, and a network failure/timeout must NOT fire it - they aren't dead tokens.

  it('fires onAuthError exactly once on a 401 response', async () => {
    installFetch(() => ({ status: 401, body: { error: 'invalid or expired token' } }));
    const onAuthError = jest.fn();
    const c = new ApiClient('https://h', 'tok', undefined, onAuthError);
    await expect(c.me()).rejects.toMatchObject({ name: 'ApiError', status: 401 });
    expect(onAuthError).toHaveBeenCalledTimes(1);
  });

  it('does NOT fire onAuthError on a 403 scope/share denial', async () => {
    installFetch(() => ({ status: 403, body: { error: 'no access to this path' } }));
    const onAuthError = jest.fn();
    const c = new ApiClient('https://h', 'tok', undefined, onAuthError);
    await expect(c.me()).rejects.toMatchObject({ status: 403 });
    expect(onAuthError).not.toHaveBeenCalled();
  });

  it('does NOT fire onAuthError on a 500', async () => {
    installFetch(() => ({ status: 500, body: { error: 'boom' } }));
    const onAuthError = jest.fn();
    const c = new ApiClient('https://h', 'tok', undefined, onAuthError);
    await expect(c.me()).rejects.toMatchObject({ status: 500 });
    expect(onAuthError).not.toHaveBeenCalled();
  });

  // fe#295: an auth proxy in front of the server answers a 401 of its own (a page, or JSON
  // without the server's `error`). Signing in to the server again can't get past it.
  it.each([
    ['a page', '<html><body>Sign in to continue</body></html>'],
    ['JSON without the server error', JSON.stringify({ status: 'KO', message: 'Unauthorized' })],
    ['an empty body', ''],
  ])('does NOT fire onAuthError on an auth proxy 401 (%s)', async (_, text) => {
    globalThis.fetch = jest.fn(() =>
      Promise.resolve({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        text: () => Promise.resolve(text),
      } as Response),
    ) as unknown as typeof globalThis.fetch;
    const onAuthError = jest.fn();
    const c = new ApiClient('https://h', 'tok', undefined, onAuthError);
    const e = await c.me().catch((err: unknown) => err);
    expect(e).toMatchObject({ name: 'ApiError', status: 401, fromProxy: true });
    expect(isSignedOutError(e)).toBe(false);
    expect(isProxyRefusal(e)).toBe(true);
    // Not refused for good either: a save the proxy turned away is kept for once the
    // headers are fixed (the progress and reading queues), never dropped.
    expect(isRefusedForGood(e)).toBe(false);
    expect(onAuthError).not.toHaveBeenCalled();
  });

  it("reads the server's own 401 as signed out, never as the proxy's", async () => {
    installFetch(() => ({ status: 401, body: { error: 'invalid or expired token' } }));
    const e = await new ApiClient('https://h', 'tok').me().catch((err: unknown) => err);
    expect(e).toMatchObject({ status: 401, fromProxy: false });
    expect(isSignedOutError(e)).toBe(true);
    expect(isProxyRefusal(e)).toBe(false);
    expect(isRefusedForGood(e)).toBe(true);
  });

  it('does NOT fire onAuthError on a network failure / timeout (no HTTP status)', async () => {
    installHangingFetch();
    const onAuthError = jest.fn();
    const c = new ApiClient('https://h', 'tok', 10, onAuthError); // 10ms timeout
    await expect(c.serverInfo()).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(onAuthError).not.toHaveBeenCalled();
  });

  // FU-SLOWOK: a regular HTTP response counts for reachability even on an error.
  it('fires onAnswer for a success and a busy response', async () => {
    const onAnswer = jest.fn();
    installFetch(() => ({ status: 200, body: { name: 'AudioSilo' } }));
    const c = new ApiClient('https://h', 'tok', undefined, undefined, onAnswer);
    await c.serverInfo();
    installFetch(() => ({ status: 503, body: { error: 'busy' } }));
    await expect(c.me()).rejects.toMatchObject({ status: 503 });
    expect(onAnswer).toHaveBeenCalledTimes(2);
    // With the address that answered (fe#147).
    expect(onAnswer).toHaveBeenLastCalledWith('https://h');
  });

  it.each([
    [
      'start gate',
      {
        status: 503,
        body: {
          status: 'starting',
          error: 'the server is starting',
          code: 'server_starting',
          starting_for_seconds: 12,
        },
        headers: { 'Retry-After': '5' },
      },
      true,
      false,
    ],
    ['plain 503', { status: 503 }, false, true],
    ['proxy HTML', { status: 503, text: '<html>Service Unavailable</html>' }, false, true],
    [
      'another status with the same code',
      { status: 500, body: { code: 'server_starting' } },
      false,
      false,
    ],
  ] as const)(
    'classifies the %s for reachability and busy messages',
    async (_kind, response, away, busy) => {
      const onAnswer = jest.fn();
      installFetch(() => response);
      const client = new ApiClient('https://h', 'tok', undefined, undefined, onAnswer);
      const error = await client.serverInfo().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ApiError);
      expect(isServerAwayError(error)).toBe(away);
      expect(isServerBusyError(error)).toBe(busy);
      expect(isNoAnswerError(error)).toBe(away);
      expect(isServerAnswer(error)).toBe(!away);
      expect(onAnswer).toHaveBeenCalledTimes(away ? 0 : 1);
    },
  );

  // fe#610: a gateway's answer for a server behind it that is down is no answer from the
  // API (reachability marks the server down, the queued saves wait), whatever its body: a
  // proxy's page, an empty one (Caddy), or JSON without the server's `error`.
  it.each([
    ['nginx 502 page', { status: 502, text: '<html><h1>502 Bad Gateway</h1></html>' }],
    ['empty 502 (Caddy)', { status: 502 }],
    ['nginx 504 page', { status: 504, text: '<html>Gateway Time-out</html>' }],
    [
      'Cloudflare 520',
      { status: 520, text: '<html>Web server is returning an unknown error</html>' },
    ],
    ['Cloudflare 521', { status: 521, text: '<html>Web server is down</html>' }],
    ['Cloudflare 522', { status: 522, text: '<html>Connection timed out</html>' }],
    ['Cloudflare 523', { status: 523, text: '<html>Origin is unreachable</html>' }],
    ['Cloudflare 524', { status: 524, text: '<html>A timeout occurred</html>' }],
    ['a JSON body that is not the envelope', { status: 502, body: { message: 'upstream' } }],
  ] as const)("reads a gateway's %s as no answer", async (_kind, response) => {
    const onAnswer = jest.fn();
    installFetch(() => response);
    const client = new ApiClient('https://h', 'tok', undefined, undefined, onAnswer);
    const error = await client.serverInfo().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(isNoAnswerError(error)).toBe(true);
    expect(isServerAnswer(error)).toBe(false);
    expect(isServerAwayError(error)).toBe(true);
    expect(isServerBusyError(error)).toBe(false);
    expect(onAnswer).not.toHaveBeenCalled();
  });

  // The server writes 502 and 504 of its own (the metadata service or a podcast directory did
  // not answer): its envelope says it answered, so it is up.
  it.each([
    ['502', { status: 502, body: { error: 'metadata service unavailable' } }],
    [
      '504',
      {
        status: 504,
        body: { error: 'The directory did not answer in time.', code: 'discovery_timeout' },
      },
    ],
  ] as const)("reads the server's own %s as its answer", async (_kind, response) => {
    const onAnswer = jest.fn();
    installFetch(() => response);
    const client = new ApiClient('https://h', 'tok', undefined, undefined, onAnswer);
    const error = await client.serverInfo().catch((e: unknown) => e);
    expect(isNoAnswerError(error)).toBe(false);
    expect(isServerAnswer(error)).toBe(true);
    expect(onAnswer).toHaveBeenCalledTimes(1);
  });

  // fe#610 polish: a 503 is told by its body (the start gate's code); one whose body never
  // arrived (the read timed out) told nothing, so it is no answer for a reachability check.
  it('counts no answer for a 503 whose body read timed out', async () => {
    const onAnswer = jest.fn();
    globalThis.fetch = jest.fn((_input: RequestInfo | URL, init?: RequestInit) =>
      Promise.resolve({
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
        headers: { get: () => null },
        text: () =>
          new Promise<string>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
            );
          }),
      } as unknown as Response),
    ) as unknown as typeof globalThis.fetch;
    const c = new ApiClient('https://h', 'tok', 10, undefined, onAnswer);
    const error = await c.serverInfo().catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'TimeoutError' });
    expect(isNoAnswerError(error)).toBe(true);
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it('does NOT fire onAnswer when nothing answered (a timeout or a fetch rejection)', async () => {
    const onAnswer = jest.fn();
    installHangingFetch();
    const c = new ApiClient('https://h', 'tok', 10, undefined, onAnswer);
    await expect(c.serverInfo()).rejects.toMatchObject({ name: 'TimeoutError' });
    globalThis.fetch = jest.fn(() =>
      Promise.reject(new TypeError('Network request failed')),
    ) as unknown as typeof globalThis.fetch;
    await expect(c.serverInfo()).rejects.toBeInstanceOf(TypeError);
    expect(onAnswer).not.toHaveBeenCalled();
  });

  // W2 F1: the app's fetch is Expo's, which rejects with a plain `Error` (`FetchError`), so
  // reachability never saw an offline phone as one.
  it('surfaces any fetch rejection as a NetworkError (a TypeError), its cause kept', async () => {
    const fetchError = new Error('fetch failed: Unable to resolve host');
    globalThis.fetch = jest.fn(() => Promise.reject(fetchError)) as unknown as typeof fetch;
    const onAnswer = jest.fn();
    const c = new ApiClient('https://h', 'tok', undefined, undefined, onAnswer);
    const got = await c.serverInfo().catch((e: unknown) => e);
    expect(got).toBeInstanceOf(NetworkError);
    expect(got).toBeInstanceOf(TypeError);
    expect(got).toMatchObject({ name: 'NetworkError', cause: fetchError });
    expect(onAnswer).not.toHaveBeenCalled();
  });

  // iPhone airplane mode: a sent request waited out its timeout, so an offline bookmark said
  // "couldn't add" 20-30 s after the tap and a downloaded book's start waited.
  it('fails a request at once, unsent, while the app has no network', async () => {
    const fetchMock = installFetch(() => ({ status: 201, body: {} }));
    const onAnswer = jest.fn();
    mockNetworkAnswered.mockClear();
    mockDeviceOnline = false;
    const c = new ApiClient('https://h', 'tok', undefined, undefined, onAnswer);
    const got = await c.addBookmark(1, 'a/b', 12).catch((e: unknown) => e);
    expect(got).toBeInstanceOf(NetworkError);
    expect(got).toBeInstanceOf(TypeError); // reachability reads it as no answer
    expect(fetchMock).not.toHaveBeenCalled();
    expect(onAnswer).not.toHaveBeenCalled();
    expect(mockNetworkAnswered).not.toHaveBeenCalled();
    // Unknown permits a real request, and the answer confirms a network.
    mockDeviceOnline = undefined;
    await expect(c.addBookmark(1, 'a/b', 12)).resolves.toBeDefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mockNetworkAnswered).toHaveBeenCalledTimes(1);
  });

  it('leaves the web to the browser (its fetch fails at once offline)', async () => {
    const c = new ApiClient('https://h', 'tok');
    const was = Platform.OS;
    (Platform as { OS: string }).OS = 'web';
    try {
      const fetchMock = installFetch(() => ({ status: 200, body: { version: '1' } }));
      mockDeviceOnline = false;
      await expect(c.serverInfo()).resolves.toBeDefined();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      (Platform as { OS: string }).OS = was;
    }
  });

  it("keeps a caller's cancel as the platform threw it, never a NetworkError", async () => {
    const controller = new AbortController();
    const cancelled = new Error('fetch failed: The operation was aborted.');
    globalThis.fetch = jest.fn(() => {
      controller.abort();
      return Promise.reject(cancelled);
    }) as unknown as typeof fetch;
    const got = await new ApiClient('https://h', 'tok')
      .serverInfo(controller.signal)
      .catch((e: unknown) => e);
    expect(got).toBe(cancelled);
  });

  it('keeps an answer that could not be read as it is (an answer, not a NetworkError)', async () => {
    globalThis.fetch = jest.fn(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        statusText: 'OK',
        text: () => Promise.reject(new Error('body stream broke')),
      } as unknown as Response),
    ) as unknown as typeof fetch;
    const got = await new ApiClient('https://h', 'tok').serverInfo().catch((e: unknown) => e);
    expect(got).not.toBeInstanceOf(NetworkError);
  });

  // --- Client identification header -------------------------------------------
  // Sent on native always; on web only same-origin (a cross-origin custom header would
  // force a CORS preflight that pre-header servers reject). Platform.OS and the page
  // origin are read in the constructor, so each case sets them before building.

  describe('X-AudioSilo-Client and X-AudioSilo-Accepts headers', () => {
    const realOS = Platform.OS;
    const realLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');

    function setPlatform(os: string) {
      (Platform as { OS: string }).OS = os;
    }
    function setPageOrigin(origin: string | undefined) {
      Object.defineProperty(globalThis, 'location', {
        value: origin === undefined ? undefined : { origin },
        configurable: true,
        writable: true,
      });
    }

    afterEach(() => {
      setPlatform(realOS);
      if (realLocation) Object.defineProperty(globalThis, 'location', realLocation);
      else delete (globalThis as { location?: unknown }).location;
    });

    async function sentHeader(
      baseUrl: string,
      token: string | null = 'tok',
      name = 'X-AudioSilo-Client',
    ): Promise<string | undefined> {
      const fetchMock = installFetch(() => ({ status: 200, body: {} }));
      await new ApiClient(baseUrl, token).serverInfo();
      return headerValue(fetchMock.mock.calls[0][1] as RequestInit, name);
    }

    it('sends the client identity on native', async () => {
      setPlatform('ios');
      setPageOrigin(undefined);
      expect(await sentHeader('https://h')).toMatch(/^AudioSilo\/\S+ \(ios\)$/);
    });

    it('sends the client identity from a tokenless (onboarding) client', async () => {
      setPlatform('android');
      expect(await sentHeader('https://h', null)).toMatch(/^AudioSilo\/\S+ \(android\)$/);
    });

    it('sends the client identity on same-origin web', async () => {
      setPlatform('web');
      setPageOrigin('https://h.test');
      expect(await sentHeader('https://h.test')).toMatch(/^AudioSilo\/\S+ \(web\)$/);
    });

    it('omits the client identity on cross-origin web', async () => {
      setPlatform('web');
      setPageOrigin('http://localhost:8081');
      expect(await sentHeader('https://h.test')).toBeUndefined();
    });

    it('lists the gated content it can show beside its identity, and never without it', async () => {
      setPlatform('ios');
      expect(await sentHeader('https://h', 'tok', 'X-AudioSilo-Accepts')).toBe(
        'podcasts,narration-ebooks',
      );
      setPlatform('web');
      setPageOrigin('http://localhost:8081');
      expect(await sentHeader('https://h.test', 'tok', 'X-AudioSilo-Accepts')).toBeUndefined();
    });

    it('keeps the identity out of authHeaders (used by the media layers)', () => {
      setPlatform('ios');
      expect(new ApiClient('https://h', 'tok').authHeaders()).toEqual({
        Authorization: 'Bearer tok',
      });
    });
  });
});

// --- User state & personal stats (Phase 1b) ----------------------------------

/** The URL, method and parsed JSON body of the `i`th request a fetch mock saw. */
function sent(fetchMock: jest.Mock, i = 0) {
  const [url, init] = fetchMock.mock.calls[i] as [string, RequestInit];
  return {
    url: String(url),
    method: init.method,
    body: init.body === undefined ? undefined : JSON.parse(init.body as string),
    contentType: headerValue(init, 'Content-Type'),
  };
}

const book = { id: 9, library_id: 2, rel_path: 'Saga/Book 1', title: 'Book 1' };
const entry = { library_id: 2, path: 'Saga/Book 1', added_at: '2026-10-01T10:00:00Z', book };
const collectionWire = {
  id: 5,
  name: 'Road trip',
  description: '',
  owner: { id: 1, username: 'ann' },
  owned: true,
  shared_with: [{ id: 2, username: 'bob' }],
  item_count: 1,
  preview: [book],
  created_at: '2026-10-01T10:00:00Z',
  updated_at: '2026-10-02T10:00:00Z',
};
const ratingWire = {
  library_id: 2,
  path: 'Saga/Book 1',
  rating: 4,
  note: 'Great',
  created_at: '2026-10-01T10:00:00Z',
  updated_at: '2026-10-02T10:00:00Z',
};

describe('ApiClient.history', () => {
  it('asks for the server default, or up to a limit when given', async () => {
    const fetchMock = installFetch(() => ({ status: 200, body: { history: null } }));
    const c = new ApiClient('https://h', 'tok');
    await expect(c.history(2, 'Saga/Book 1')).resolves.toEqual([]);
    await c.history(2, 'Saga/Book 1', 500);
    expect(sent(fetchMock, 0).url).toBe('https://h/api/v1/libraries/2/history?path=Saga%2FBook+1');
    expect(sent(fetchMock, 1).url).toBe(
      'https://h/api/v1/libraries/2/history?path=Saga%2FBook+1&limit=500',
    );
  });
});

describe('ApiClient.addHistory', () => {
  const span = {
    from_pos: 10,
    to_pos: 55,
    started_at: '2026-10-02T10:00:00Z',
    ended_at: '2026-10-02T10:00:45Z',
  };

  it('posts the span, as a keepalive request only when the page is going (PLAYER-03)', async () => {
    const fetchMock = installFetch(() => ({ status: 204 }));
    const c = new ApiClient('https://h', 'tok');
    await c.addHistory(2, 'Saga/Book 1', span);
    await c.addHistory(2, 'Saga/Book 1', span, { keepalive: true });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://h/api/v1/libraries/2/history?path=Saga%2FBook+1');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual(span);
    expect(init.keepalive).toBeUndefined();
    expect((fetchMock.mock.calls[1] as [string, RequestInit])[1].keepalive).toBe(true);
  });
});

describe('ApiClient user state (Phase 1b)', () => {
  const c = () => new ApiClient('https://h', 'tok');

  describe('Up next', () => {
    it('reads GET /me/queue, unwrapping { queue }', async () => {
      const fetchMock = installFetch(() => ({ status: 200, body: { queue: [entry] } }));
      await expect(c().queue()).resolves.toEqual([entry]);
      expect(sent(fetchMock)).toMatchObject({ url: 'https://h/api/v1/me/queue', method: 'GET' });
    });

    it('replaces the queue with PUT /me/queue { items } and returns the stored queue', async () => {
      const fetchMock = installFetch(() => ({ status: 200, body: { queue: [entry] } }));
      const items = [
        { library_id: 2, path: 'Saga/Book 1' },
        { library_id: 3, path: 'Other' },
      ];
      await expect(c().setQueue(items)).resolves.toEqual([entry]);
      expect(sent(fetchMock)).toEqual({
        url: 'https://h/api/v1/me/queue',
        method: 'PUT',
        body: { items },
        contentType: 'application/json',
      });
    });

    it('sends only {library_id, path} when replaying cached entries as the new order', async () => {
      // The server decodes list bodies strictly: an entry's added_at/book would be a 400.
      const fetchMock = installFetch(() => ({ status: 200, body: { queue: [entry] } }));
      await c().setQueue([entry]);
      await c().setCollectionItems(5, [entry]);
      const bare = { items: [{ library_id: entry.library_id, path: entry.path }] };
      expect(sent(fetchMock, 0).body).toEqual(bare);
      expect(sent(fetchMock, 1).body).toEqual(bare);
    });

    it('adds one book with POST /me/queue, sending position only when given', async () => {
      const fetchMock = installFetch(() => ({ status: 200, body: { queue: [entry] } }));
      await expect(c().addToQueue(2, 'Saga/Book 1')).resolves.toEqual([entry]);
      await c().addToQueue(2, 'Saga/Book 1', 0);
      expect(sent(fetchMock, 0)).toMatchObject({
        url: 'https://h/api/v1/me/queue',
        method: 'POST',
        body: { library_id: 2, path: 'Saga/Book 1' },
      });
      expect(sent(fetchMock, 1).body).toEqual({ library_id: 2, path: 'Saga/Book 1', position: 0 });
    });

    it('surfaces a full queue as a 409 ApiError', async () => {
      installFetch(() => ({ status: 409, body: { error: 'queue is full', code: 'queue_full' } }));
      await expect(c().addToQueue(2, 'Saga/Book 1')).rejects.toMatchObject({
        name: 'ApiError',
        status: 409,
        message: 'queue is full',
      });
    });

    it('removes one book with DELETE /me/queue?library_id=&path=', async () => {
      const fetchMock = installFetch(() => ({ status: 204 }));
      await expect(c().removeFromQueue(2, 'Saga/Book 1')).resolves.toBeUndefined();
      expect(sent(fetchMock)).toMatchObject({
        url: 'https://h/api/v1/me/queue?library_id=2&path=Saga%2FBook+1',
        method: 'DELETE',
        body: undefined,
      });
    });
  });

  describe('Collections', () => {
    it('lists GET /me/collections, unwrapping { collections }', async () => {
      // A viewer's entry has no shared_with at all (the server omits it).
      const { shared_with: _omitted, ...viewer } = { ...collectionWire, id: 6, owned: false };
      const fetchMock = installFetch(() => ({
        status: 200,
        body: { collections: [collectionWire, viewer] },
      }));
      const list = await c().collections();
      expect(sent(fetchMock)).toMatchObject({
        url: 'https://h/api/v1/me/collections',
        method: 'GET',
      });
      expect(list).toEqual([collectionWire, viewer]);
      expect(list[1]).not.toHaveProperty('shared_with');
    });

    it('creates with POST /me/collections and unwraps { collection }', async () => {
      const fetchMock = installFetch(() => ({ status: 201, body: { collection: collectionWire } }));
      await expect(c().createCollection({ name: 'Road trip' })).resolves.toEqual(collectionWire);
      expect(sent(fetchMock)).toMatchObject({
        url: 'https://h/api/v1/me/collections',
        method: 'POST',
        body: { name: 'Road trip' },
      });
    });

    it('sends only name and description, even given a whole cached collection', async () => {
      // The server decodes these bodies strictly: a spread Collection's other fields would
      // make the create or the rename a 400.
      const fetchMock = installFetch(() => ({ status: 200, body: { collection: collectionWire } }));
      await c().createCollection({ ...collectionWire, name: 'Road trip 2' });
      await c().updateCollection(5, { ...collectionWire, name: 'Renamed' });
      expect(sent(fetchMock, 0).body).toEqual({ name: 'Road trip 2', description: '' });
      expect(sent(fetchMock, 1).body).toEqual({ name: 'Renamed', description: '' });
    });

    it('surfaces the collections cap as a 409 ApiError', async () => {
      installFetch(() => ({ status: 409, body: { error: 'too many', code: 'collections_full' } }));
      await expect(c().createCollection({ name: 'x' })).rejects.toMatchObject({ status: 409 });
    });

    it('reads one with GET /me/collections/{id}, returning collection + items', async () => {
      const fetchMock = installFetch(() => ({
        status: 200,
        body: { collection: collectionWire, items: [entry] },
      }));
      await expect(c().collection(5)).resolves.toEqual({
        collection: collectionWire,
        items: [entry],
      });
      expect(sent(fetchMock)).toMatchObject({
        url: 'https://h/api/v1/me/collections/5',
        method: 'GET',
      });
    });

    it("surfaces a stranger's collection as a 404 ApiError", async () => {
      installFetch(() => ({ status: 404, body: { error: 'collection not found' } }));
      await expect(c().collection(99)).rejects.toMatchObject({ name: 'ApiError', status: 404 });
    });

    it('patches with PATCH /me/collections/{id}, sending only the given fields', async () => {
      const fetchMock = installFetch(() => ({ status: 200, body: { collection: collectionWire } }));
      await expect(c().updateCollection(5, { description: 'Long drives' })).resolves.toEqual(
        collectionWire,
      );
      expect(sent(fetchMock)).toMatchObject({
        url: 'https://h/api/v1/me/collections/5',
        method: 'PATCH',
        body: { description: 'Long drives' },
      });
    });

    it("surfaces a viewer's write as a 403 ApiError", async () => {
      installFetch(() => ({ status: 403, body: { error: 'not the owner', code: 'not_owner' } }));
      await expect(c().updateCollection(5, { name: 'x' })).rejects.toMatchObject({ status: 403 });
    });

    it('deletes (or leaves) with DELETE /me/collections/{id}', async () => {
      const fetchMock = installFetch(() => ({ status: 204 }));
      await expect(c().deleteCollection(5)).resolves.toBeUndefined();
      expect(sent(fetchMock)).toMatchObject({
        url: 'https://h/api/v1/me/collections/5',
        method: 'DELETE',
      });
    });

    it('replaces items with PUT /me/collections/{id}/items { items } and returns the detail', async () => {
      const fetchMock = installFetch(() => ({
        status: 200,
        body: { collection: collectionWire, items: [entry] },
      }));
      const items = [{ library_id: 2, path: 'Saga/Book 1' }];
      await expect(c().setCollectionItems(5, items)).resolves.toEqual({
        collection: collectionWire,
        items: [entry],
      });
      expect(sent(fetchMock)).toMatchObject({
        url: 'https://h/api/v1/me/collections/5/items',
        method: 'PUT',
        body: { items },
      });
    });

    it('adds one item with POST /me/collections/{id}/items and returns the detail', async () => {
      const fetchMock = installFetch(() => ({
        status: 200,
        body: { collection: collectionWire, items: [entry] },
      }));
      await expect(c().addCollectionItem(5, 2, 'Saga/Book 1', 3)).resolves.toMatchObject({
        items: [entry],
      });
      expect(sent(fetchMock)).toMatchObject({
        url: 'https://h/api/v1/me/collections/5/items',
        method: 'POST',
        body: { library_id: 2, path: 'Saga/Book 1', position: 3 },
      });
    });

    it('removes one item with DELETE /me/collections/{id}/items?library_id=&path=', async () => {
      const fetchMock = installFetch(() => ({ status: 204 }));
      await expect(c().removeCollectionItem(5, 2, 'Saga/Book 1')).resolves.toBeUndefined();
      expect(sent(fetchMock)).toMatchObject({
        url: 'https://h/api/v1/me/collections/5/items?library_id=2&path=Saga%2FBook+1',
        method: 'DELETE',
      });
    });

    it('replaces shares with PUT /me/collections/{id}/shares { user_ids }', async () => {
      const fetchMock = installFetch(() => ({ status: 200, body: { collection: collectionWire } }));
      await expect(c().setCollectionShares(5, [2, 3])).resolves.toEqual(collectionWire);
      expect(sent(fetchMock)).toMatchObject({
        url: 'https://h/api/v1/me/collections/5/shares',
        method: 'PUT',
        body: { user_ids: [2, 3] },
      });
    });

    it('lists share targets with GET /me/share-targets, unwrapping { users }', async () => {
      const users = [{ id: 2, username: 'bob' }];
      const fetchMock = installFetch(() => ({ status: 200, body: { users } }));
      await expect(c().shareTargets()).resolves.toEqual(users);
      expect(sent(fetchMock)).toMatchObject({
        url: 'https://h/api/v1/me/share-targets',
        method: 'GET',
      });
    });
  });

  describe('Ratings', () => {
    it('reads GET /libraries/{id}/rating?path=, unwrapping a rating or null', async () => {
      const fetchMock = installFetch(() => ({ status: 200, body: { rating: ratingWire } }));
      await expect(c().rating(2, 'Saga/Book 1')).resolves.toEqual(ratingWire);
      expect(sent(fetchMock)).toMatchObject({
        url: 'https://h/api/v1/libraries/2/rating?path=Saga%2FBook+1',
        method: 'GET',
      });
      installFetch(() => ({ status: 200, body: { rating: null } }));
      await expect(c().rating(2, 'Saga/Book 1')).resolves.toBeNull();
    });

    it('rates with PUT /libraries/{id}/rating?path=, sending the note only when given', async () => {
      const fetchMock = installFetch(() => ({ status: 200, body: { rating: ratingWire } }));
      await expect(c().setRating(2, 'Saga/Book 1', 4, 'Great')).resolves.toEqual(ratingWire);
      await c().setRating(2, 'Saga/Book 1', 5);
      expect(sent(fetchMock, 0)).toMatchObject({
        url: 'https://h/api/v1/libraries/2/rating?path=Saga%2FBook+1',
        method: 'PUT',
        body: { rating: 4, note: 'Great' },
      });
      expect(sent(fetchMock, 1).body).toEqual({ rating: 5 });
    });

    it('surfaces an out-of-scope path as a 403 ApiError', async () => {
      installFetch(() => ({ status: 403, body: { error: 'no access to this path' } }));
      await expect(c().setRating(2, 'Hidden', 3)).rejects.toMatchObject({
        status: 403,
        message: 'no access to this path',
      });
    });

    it('removes with DELETE /libraries/{id}/rating?path=', async () => {
      const fetchMock = installFetch(() => ({ status: 204 }));
      await expect(c().deleteRating(2, 'Saga/Book 1')).resolves.toBeUndefined();
      expect(sent(fetchMock)).toMatchObject({
        url: 'https://h/api/v1/libraries/2/rating?path=Saga%2FBook+1',
        method: 'DELETE',
      });
    });

    it('lists GET /me/ratings, unwrapping { ratings } with their books', async () => {
      const ratings = [{ ...ratingWire, book }];
      const fetchMock = installFetch(() => ({ status: 200, body: { ratings } }));
      await expect(c().myRatings()).resolves.toEqual(ratings);
      expect(sent(fetchMock)).toMatchObject({ url: 'https://h/api/v1/me/ratings', method: 'GET' });
    });
  });

  describe('Progress edit', () => {
    const progress = {
      library_id: 2,
      path: 'Saga/Book 1',
      position: 0,
      duration: 100,
      finished: false,
      playback_speed: 1,
      version: 7,
      device_id: '',
      updated_at: '2026-10-06T10:00:00Z',
      started_at: '2026-09-01T08:00:00Z',
    };

    it('edits with PATCH /libraries/{id}/progress?path= and unwraps { progress } with its dates', async () => {
      const fetchMock = installFetch(() => ({ status: 200, body: { progress } }));
      const edit = { finished: false, started_at: '2026-09-01', finished_at: null };
      await expect(c().editProgress(2, 'Saga/Book 1', edit)).resolves.toEqual(progress);
      // null is sent as null (it clears the date); absent fields stay absent.
      expect(sent(fetchMock)).toEqual({
        url: 'https://h/api/v1/libraries/2/progress?path=Saga%2FBook+1',
        method: 'PATCH',
        body: { finished: false, started_at: '2026-09-01', finished_at: null },
        contentType: 'application/json',
      });
    });

    it('sends only the edit fields, even given a whole progress row', async () => {
      const fetchMock = installFetch(() => ({ status: 200, body: { progress } }));
      await c().editProgress(2, 'Saga/Book 1', { ...progress, finished: false });
      expect(sent(fetchMock).body).toEqual({
        finished: false,
        position: 0,
        started_at: '2026-09-01T08:00:00Z',
      });
    });

    it('surfaces a rejected edit (a future date) as a 400 ApiError', async () => {
      installFetch(() => ({ status: 400, body: { error: 'date is in the future' } }));
      await expect(
        c().editProgress(2, 'Saga/Book 1', { finished_at: '2099-01-01' }),
      ).rejects.toMatchObject({ status: 400, message: 'date is in the future' });
    });

    it('passes started_at / finished_at through on the progress reads', async () => {
      const finished = { ...progress, finished: true, finished_at: '2026-10-05T21:00:00Z' };
      installFetch(() => ({ status: 200, body: { progress: [finished] } }));
      await expect(c().allProgress()).resolves.toEqual([finished]);
      installFetch(() => ({ status: 200, body: { progress: finished } }));
      await expect(c().getProgress(2, 'Saga/Book 1')).resolves.toEqual(finished);
    });

    // fe#463: the server's clock before any sync answer measured it.
    it("tells a place read's server clock from its Date header", async () => {
      installFetch(() => ({
        status: 200,
        body: { progress },
        headers: { Date: 'Fri, 18 Dec 2026 12:05:00 GMT' },
      }));
      const onClock = jest.fn();
      await c().getProgress(2, 'Saga/Book 1', undefined, onClock);
      await c().readingProgress(2, 'Saga/Book 1', undefined, onClock);
      expect(onClock).toHaveBeenCalledTimes(2);
      expect(onClock).toHaveBeenLastCalledWith({
        date: Date.parse('2026-12-18T12:05:00Z'),
        sentAt: expect.any(Number),
        answeredAt: expect.any(Number),
      });
      const [{ sentAt, answeredAt }] = onClock.mock.calls[0];
      expect(answeredAt).toBeGreaterThanOrEqual(sentAt);
    });

    it('tells no clock without a readable Date header, nor for a refusal', async () => {
      const onClock = jest.fn();
      installFetch(() => ({ status: 200, body: { progress } }));
      await c().getProgress(2, 'Saga/Book 1', undefined, onClock);
      installFetch(() => ({ status: 200, body: { progress }, headers: { Date: 'soon' } }));
      await c().getProgress(2, 'Saga/Book 1', undefined, onClock);
      installFetch(() => ({
        status: 404,
        body: { error: 'no' },
        headers: { Date: 'Fri, 18 Dec 2026 12:05:00 GMT' },
      }));
      await c()
        .getProgress(2, 'Saga/Book 1', undefined, onClock)
        .catch(() => undefined);
      // A 200 that is not the server's answer (a proxy's sign-in page): another host's clock.
      installFetch(() => ({
        status: 200,
        text: '<html>Sign in</html>',
        headers: { Date: 'Fri, 18 Dec 2026 12:05:00 GMT' },
      }));
      await c()
        .getProgress(2, 'Saga/Book 1', undefined, onClock)
        .catch(() => undefined);
      expect(onClock).not.toHaveBeenCalled();
    });
  });

  describe('Your listening', () => {
    const period = {
      range: '2026',
      from: '2026-01-01T00:00:00Z',
      to: '2026-10-06T10:00:00Z',
      timezone: 'BST',
      utc_offset: 60,
    };
    const totals = { listened: 3600, sessions: 3, books: 2, finished: 1 };
    const stats = {
      ...period,
      totals,
      previous: { listened: 0, sessions: 0, books: 0, finished: 0 },
      estimated: 120,
      days: [{ date: '2026-10-05', listened: 3600 }],
      hour_weekday: Array.from({ length: 7 }, () => Array<number>(24).fill(0)),
      top_books: [
        { library_id: 2, path: 'Saga/Book 1', title: 'Book 1', author: 'A', listened: 3600 },
      ],
      top_authors: [{ name: 'A', listened: 3600, books: 1 }],
      top_narrators: [{ name: 'N', listened: 3600, books: 1 }],
      top_series: [{ name: 'Saga', listened: 3600, books: 1 }],
      finished_books: [
        {
          library_id: 2,
          path: 'Saga/Book 1',
          title: 'Book 1',
          author: 'A',
          finished_at: '2026-10-05T21:00:00Z',
        },
      ],
      playback: [{ transcoded: false, codec: 'aac', listened: 3600, sessions: 3 }],
      clients: [{ app: 'AudioSilo', version: '1.2.0', platform: 'ios', devices: 1 }],
    };

    it('reads GET /me/stats?range= and unwraps { stats } unchanged', async () => {
      const fetchMock = installFetch(() => ({ status: 200, body: { stats } }));
      await expect(c().myStats('year')).resolves.toEqual(stats);
      expect(sent(fetchMock)).toMatchObject({
        url: 'https://h/api/v1/me/stats?range=year',
        method: 'GET',
      });
    });

    it('omits range when not given (the server reads 30d)', async () => {
      const fetchMock = installFetch(() => ({ status: 200, body: { stats } }));
      await expect(c().myStats()).resolves.toEqual(stats);
      expect(sent(fetchMock).url).toBe('https://h/api/v1/me/stats');
    });

    it('surfaces an unknown range as a 400 ApiError', async () => {
      installFetch(() => ({ status: 400, body: { error: 'invalid range' } }));
      await expect(c().myStats('1999')).rejects.toMatchObject({
        status: 400,
        message: 'invalid range',
      });
    });

    it('reads GET /me/listening?range= as is', async () => {
      const body = { ...period, days: [{ date: '2026-10-05', listened: 60 }] };
      const fetchMock = installFetch(() => ({ status: 200, body }));
      await expect(c().myListening('7d')).resolves.toEqual(body);
      expect(sent(fetchMock)).toMatchObject({
        url: 'https://h/api/v1/me/listening?range=7d',
        method: 'GET',
      });
    });

    it('reads GET /me/goal as is (a goal or null)', async () => {
      const body = {
        goal: { books_per_year: 24, updated_at: '2026-01-01T00:00:00Z' },
        year: '2026',
        finished: 9,
      };
      const fetchMock = installFetch(() => ({ status: 200, body }));
      await expect(c().listeningGoal()).resolves.toEqual(body);
      expect(sent(fetchMock)).toMatchObject({ url: 'https://h/api/v1/me/goal', method: 'GET' });
      installFetch(() => ({ status: 200, body: { goal: null, year: '2026', finished: 0 } }));
      await expect(c().listeningGoal()).resolves.toEqual({ goal: null, year: '2026', finished: 0 });
    });

    it('sets the goal with PUT /me/goal { books_per_year }', async () => {
      const body = {
        goal: { books_per_year: 30, updated_at: '2026-10-06T10:00:00Z' },
        year: '2026',
        finished: 9,
      };
      const fetchMock = installFetch(() => ({ status: 200, body }));
      await expect(c().setListeningGoal(30)).resolves.toEqual(body);
      expect(sent(fetchMock)).toMatchObject({
        url: 'https://h/api/v1/me/goal',
        method: 'PUT',
        body: { books_per_year: 30 },
      });
    });

    it('clears the goal with DELETE /me/goal', async () => {
      const fetchMock = installFetch(() => ({ status: 204 }));
      await expect(c().clearListeningGoal()).resolves.toBeUndefined();
      expect(sent(fetchMock)).toMatchObject({ url: 'https://h/api/v1/me/goal', method: 'DELETE' });
    });
  });

  describe('My devices', () => {
    const device = {
      id: 11,
      kind: 'session',
      name: 'iPhone',
      client: { app: 'AudioSilo', version: '1.2.0', platform: 'ios' },
      created_at: '2026-09-01T08:00:00Z',
      last_seen: null,
      last_ip: '',
      current: true,
    };

    it('lists GET /me/devices, unwrapping { devices }', async () => {
      const fetchMock = installFetch(() => ({ status: 200, body: { devices: [device] } }));
      await expect(c().myDevices()).resolves.toEqual([device]);
      expect(sent(fetchMock)).toMatchObject({ url: 'https://h/api/v1/me/devices', method: 'GET' });
    });

    it('revokes with DELETE /me/devices/{id} and returns { current }', async () => {
      const fetchMock = installFetch(() => ({ status: 200, body: { current: true } }));
      await expect(c().revokeMyDevice(11)).resolves.toEqual({ current: true });
      expect(sent(fetchMock)).toMatchObject({
        url: 'https://h/api/v1/me/devices/11',
        method: 'DELETE',
        body: undefined,
      });
    });

    it("surfaces someone else's or a revoked device as a 404 ApiError", async () => {
      installFetch(() => ({ status: 404, body: { error: 'device not found' } }));
      await expect(c().revokeMyDevice(12)).rejects.toMatchObject({
        name: 'ApiError',
        status: 404,
        message: 'device not found',
      });
    });
  });
});

describe('ApiClient addresses', () => {
  it('reads GET /addresses with the token, and {} when the server has neither', async () => {
    const both = { home: 'http://192.168.1.20:8080', away: 'https://books.example.com' };
    let fetchMock = installFetch(() => ({ status: 200, body: both }));
    await expect(new ApiClient('https://h', 'tok').addresses()).resolves.toEqual(both);
    expect(sent(fetchMock)).toMatchObject({ url: 'https://h/api/v1/addresses', method: 'GET' });
    expect(headerValue(fetchMock.mock.calls[0][1] as RequestInit, 'Authorization')).toBe(
      'Bearer tok',
    );
    fetchMock = installFetch(() => ({ status: 200, body: {} }));
    await expect(new ApiClient('https://h', 'tok').addresses()).resolves.toEqual({});
  });

  it('cleans the addresses where they arrive: GET /addresses and the sign-in answers', async () => {
    const raw = { home: 'ftp://nas', away: ' https://books.example.com/ ' };
    const clean = { away: 'https://books.example.com' };
    installFetch(() => ({ status: 200, body: raw }));
    await expect(new ApiClient('https://h', 'tok').addresses()).resolves.toEqual(clean);
    installFetch(() => ({ status: 200, body: { token: 't', server_id: 's', addresses: raw } }));
    expect((await new ApiClient('https://h').exchange('p', 'd')).addresses).toEqual(clean);
    expect((await new ApiClient('https://h').login('u', 'pw', 'd')).addresses).toEqual(clean);
    expect((await new ApiClient('https://h').demoSession('d')).addresses).toEqual(clean);
    expect((await new ApiClient('https://h').redeemCode('c')).addresses).toEqual(clean);
    installFetch(() => ({ status: 200, body: { home: 42 } }));
    await expect(new ApiClient('https://h', 'tok').addresses()).resolves.toEqual({});
  });
});

describe('ApiClient.login and the device id (fe#159)', () => {
  const bodies = (fetchMock: jest.Mock) =>
    fetchMock.mock.calls.map((c) => JSON.parse(String((c[1] as RequestInit).body)));

  it("sends this install's device id, so a sign-in again is no new device", async () => {
    const fetchMock = installFetch(() => ({ status: 200, body: { token: 't', server_id: 's' } }));
    await new ApiClient('https://h').login('u', 'pw', 'Phone', 'dev-1');
    expect(bodies(fetchMock)).toEqual([
      { username: 'u', password: 'pw', device_name: 'Phone', device_id: 'dev-1' },
    ]);
  });

  // A server before 1.17.0 refuses a field it doesn't know.
  it('signs in again without it when the server refuses the field (400)', async () => {
    const fetchMock = installFetch((_url, init) =>
      String(init.body).includes('device_id')
        ? { status: 400, body: { error: 'invalid request' } }
        : { status: 200, body: { token: 't', server_id: 's' } },
    );
    await expect(new ApiClient('https://h').login('u', 'pw', 'Phone', 'dev-1')).resolves.toEqual(
      expect.objectContaining({ token: 't' }),
    );
    expect(bodies(fetchMock)).toEqual([
      { username: 'u', password: 'pw', device_name: 'Phone', device_id: 'dev-1' },
      { username: 'u', password: 'pw', device_name: 'Phone' },
    ]);
  });

  it('asks once only for a refusal that is not about the field', async () => {
    const fetchMock = installFetch(() => ({ status: 401, body: { error: 'invalid credentials' } }));
    await expect(
      new ApiClient('https://h').login('u', 'wrong', 'Phone', 'dev-1'),
    ).rejects.toMatchObject({ status: 401 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const noId = installFetch(() => ({ status: 400, body: { error: 'invalid request' } }));
    await expect(new ApiClient('https://h').login('u', 'pw', 'Phone')).rejects.toMatchObject({
      status: 400,
    });
    expect(bodies(noId)).toEqual([{ username: 'u', password: 'pw', device_name: 'Phone' }]);
  });
});

describe('ApiClient.exchange with a device id', () => {
  const client = new ApiClient('https://h');
  const body = { pairing_token: 'pt', device_name: 'Phone' };

  it('retries a strict older server once without the unknown field', async () => {
    const fetchMock = installFetch((_url, init) =>
      JSON.parse(String(init.body)).device_id
        ? { status: 400, body: { error: 'pairing_token is required' } }
        : { status: 200, body: { token: 'session', server_id: 's' } },
    );
    await expect(client.exchange('pt', 'Phone', 'device-1')).resolves.toMatchObject({
      token: 'session',
    });
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init.body)))).toEqual([
      { ...body, device_id: 'device-1' },
      body,
    ]);
  });

  it('marks only a session an older server gave for the id-less exchange', async () => {
    installFetch((_url, init) =>
      JSON.parse(String(init.body)).device_id
        ? { status: 400, body: { error: 'pairing_token is required' } }
        : { status: 200, body: { token: 'session', server_id: 's' } },
    );
    expect(isIdlessExchange(await client.exchange('pt', 'Phone', 'device-1'))).toBe(true);
    installFetch(() => ({ status: 200, body: { token: 'session', server_id: 's' } }));
    expect(isIdlessExchange(await client.exchange('pt', 'Phone', 'device-1'))).toBe(false);
  });

  it("resends without the field when a proxy's page stands in for the server's 400", async () => {
    const fetchMock = installFetch((_url, init) =>
      JSON.parse(String(init.body)).device_id
        ? { status: 400, text: '<html>Bad Request</html>' }
        : { status: 200, body: { token: 'session', server_id: 's' } },
    );
    await expect(client.exchange('pt', 'Phone', 'device-1')).resolves.toMatchObject({
      token: 'session',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('takes an unreadable answer to the id-less exchange as maybe spent', async () => {
    installFetch((_url, init) =>
      JSON.parse(String(init.body)).device_id
        ? { status: 400, body: { error: 'pairing_token is required' } }
        : { status: 200, text: '<html>portal</html>' },
    );
    await expect(client.exchange('pt', 'Phone', 'device-1')).rejects.toBeInstanceOf(
      LegacyExchangeUnansweredError,
    );
  });

  it('identifies a lost reply to an older server’s id-less exchange', async () => {
    const fetchMock = installFetch((_url, init) =>
      JSON.parse(String(init.body)).device_id
        ? { status: 400, body: { error: 'pairing_token is required' } }
        : { status: 502, text: 'Bad gateway' },
    );
    await expect(client.exchange('pt', 'Phone', 'device-1')).rejects.toBeInstanceOf(
      LegacyExchangeUnansweredError,
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([400, 401, 429, 503])('keeps the device binding on a %i', async (status) => {
    const fetchMock = installFetch(() => ({ status, body: { error: 'refused' } }));
    await expect(client.exchange('pt', 'Phone', 'device-1')).rejects.toMatchObject({ status });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sent(fetchMock).body).toEqual({ ...body, device_id: 'device-1' });
  });
});

describe('ApiClient annotations (Phase 4)', () => {
  const c = () => new ApiClient('https://h', 'tok');
  const bookmarkWire = {
    id: 7,
    library_id: 2,
    path: 'Saga/Book 1',
    position: 61,
    note: 'Here',
    label: 'quote',
    created_at: '2026-10-01T10:00:00Z',
  };
  const noteWire = {
    id: 8,
    library_id: 2,
    path: 'Saga/Book 1',
    position: 30,
    body: 'A thought',
    created_at: '2026-10-01T10:00:00Z',
    updated_at: '2026-10-02T10:00:00Z',
  };
  const span = {
    id: 9,
    library_id: 2,
    path: 'Saga/Book 1',
    from_pos: 0,
    to_pos: 60,
    started_at: '2026-10-01T10:00:00Z',
    ended_at: '2026-10-01T10:01:00Z',
  };

  it('adds a bookmark with POST, sending label only when given', async () => {
    const fetchMock = installFetch(() => ({ status: 201, body: bookmarkWire }));
    await expect(c().addBookmark(2, 'Saga/Book 1', 61, 'Here', 'quote')).resolves.toEqual(
      bookmarkWire,
    );
    await c().addBookmark(2, 'Saga/Book 1', 61);
    expect(sent(fetchMock, 0)).toEqual({
      url: 'https://h/api/v1/libraries/2/bookmarks?path=Saga%2FBook+1',
      method: 'POST',
      body: { position: 61, note: 'Here', label: 'quote' },
      contentType: 'application/json',
    });
    // An older server rejects an unknown field, so no label means no `label` key at all.
    expect(sent(fetchMock, 1).body).toEqual({ position: 61, note: '' });
    // A client_id goes only when given (the caller knows the server takes it).
    await c().addBookmark(2, 'Saga/Book 1', 61, '', undefined, 'k1');
    expect(sent(fetchMock, 2).body).toEqual({ position: 61, note: '', client_id: 'k1' });
  });

  it('edits a bookmark with PATCH /bookmarks/{id}, sending only the given fields', async () => {
    const fetchMock = installFetch(() => ({ status: 200, body: bookmarkWire }));
    await expect(c().updateBookmark(7, { label: 'quote' })).resolves.toEqual(bookmarkWire);
    // A spread cached row carries id/position/...: only note and label go out.
    await c().updateBookmark(7, { ...bookmarkWire, label: '' } as never);
    expect(sent(fetchMock, 0)).toEqual({
      url: 'https://h/api/v1/bookmarks/7',
      method: 'PATCH',
      body: { label: 'quote' },
      contentType: 'application/json',
    });
    expect(sent(fetchMock, 1).body).toEqual({ note: 'Here', label: '' });
  });

  it('edits a note with PATCH /notes/{id}, sending only the given fields', async () => {
    const fetchMock = installFetch(() => ({ status: 200, body: noteWire }));
    await expect(c().updateNote(8, { body: 'A thought' })).resolves.toEqual(noteWire);
    await c().updateNote(8, { ...noteWire, position: 0 } as never);
    expect(sent(fetchMock, 0)).toEqual({
      url: 'https://h/api/v1/notes/8',
      method: 'PATCH',
      body: { body: 'A thought' },
      contentType: 'application/json',
    });
    expect(sent(fetchMock, 1).body).toEqual({ body: 'A thought', position: 0 });
  });

  it("surfaces someone else's bookmark or note as a 404 ApiError", async () => {
    installFetch(() => ({ status: 404, body: { error: 'bookmark not found' } }));
    await expect(c().updateBookmark(99, { note: 'x' })).rejects.toMatchObject({
      name: 'ApiError',
      status: 404,
      message: 'bookmark not found',
    });
  });

  it('pages GET /me/bookmarks into { items, next_cursor }', async () => {
    const row = { ...bookmarkWire, book };
    const fetchMock = installFetch(() => ({
      status: 200,
      body: { bookmarks: [row], next_cursor: 'abc' },
    }));
    await expect(c().myBookmarks({ limit: 50, cursor: 'xyz' })).resolves.toEqual({
      items: [row],
      next_cursor: 'abc',
    });
    await c().myBookmarks();
    expect(sent(fetchMock, 0)).toMatchObject({
      url: 'https://h/api/v1/me/bookmarks?limit=50&cursor=xyz',
      method: 'GET',
    });
    expect(sent(fetchMock, 1).url).toBe('https://h/api/v1/me/bookmarks');
  });

  it('pages GET /me/notes, reading a last page (no cursor, null rows) as none more', async () => {
    const fetchMock = installFetch(() => ({ status: 200, body: { notes: null } }));
    await expect(c().myNotes({ cursor: 'n2' })).resolves.toEqual({ items: [] });
    expect(sent(fetchMock)).toMatchObject({
      url: 'https://h/api/v1/me/notes?cursor=n2',
      method: 'GET',
    });
  });

  it('pages GET /me/history, and reads an older server (no next_cursor) as one page', async () => {
    const fetchMock = installFetch((url) =>
      url.includes('cursor')
        ? { status: 200, body: { history: [{ ...span, book }] } }
        : { status: 200, body: { history: [span], next_cursor: 'h2' } },
    );
    await expect(c().allHistory({ limit: 100 })).resolves.toEqual({
      items: [span],
      next_cursor: 'h2',
    });
    await expect(c().allHistory({ limit: 100, cursor: 'h2' })).resolves.toEqual({
      items: [{ ...span, book }],
    });
    expect(sent(fetchMock, 0)).toMatchObject({
      url: 'https://h/api/v1/me/history?limit=100',
      method: 'GET',
    });
    expect(sent(fetchMock, 1).url).toBe('https://h/api/v1/me/history?limit=100&cursor=h2');
  });
});

describe('ApiClient series books (series_books)', () => {
  /** A server answering GET /libraries/{id}/series/books: per distinct name, one book
   * titled after it and a cursor to its second page. */
  function seriesServer() {
    return installFetch((url) => {
      const names = [...new Set(new URL(url).searchParams.getAll('name'))];
      return {
        status: 200,
        body: {
          series: names.map((name) => ({
            name,
            books: [{ title: name }],
            next_cursor: `${name}-2`,
          })),
        },
      };
    });
  }
  const namesOf = (fetchMock: jest.Mock, i: number) =>
    new URL(sent(fetchMock, i).url).searchParams.getAll('name');

  it('asks for several series at once with the name repeated, the list unwrapped', async () => {
    const fetchMock = installFetch(() => ({
      status: 200,
      body: {
        series: [
          { name: 'A & B', books: null },
          { name: 'C', books: [{ id: 1 }] },
        ],
      },
    }));
    const entries = await new ApiClient('https://h', 'tok').seriesBooks(2, ['A & B', 'C'], {
      limit: 100,
    });
    expect(sent(fetchMock).url).toBe(
      'https://h/api/v1/libraries/2/series/books?name=A+%26+B&name=C&limit=100',
    );
    expect(entries).toEqual([
      { name: 'A & B', books: [] },
      { name: 'C', books: [{ id: 1 }] },
    ]);
  });

  it('answers every series asked for within the window with one request', async () => {
    const fetchMock = seriesServer();
    const c = new ApiClient('https://h', 'tok');
    const pages = await Promise.all([
      c.seriesBooksPage(2, 'Discworld', { limit: 100 }),
      c.seriesBooksPage(2, 'City Watch / Night', { limit: 100 }),
      c.seriesBooksPage(2, 'Discworld', { limit: 100 }),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sent(fetchMock).url).toBe(
      'https://h/api/v1/libraries/2/series/books?name=Discworld&name=City+Watch+%2F+Night&limit=100',
    );
    expect(pages).toEqual([
      { books: [{ title: 'Discworld' }], next_cursor: 'Discworld-2' },
      { books: [{ title: 'City Watch / Night' }], next_cursor: 'City Watch / Night-2' },
      { books: [{ title: 'Discworld' }], next_cursor: 'Discworld-2' },
    ]);
  });

  it('splits more than 50 names into requests of at most 50', async () => {
    const fetchMock = seriesServer();
    const c = new ApiClient('https://h', 'tok');
    const names = Array.from({ length: 51 }, (_, i) => `S${i}`);
    const pages = await Promise.all(names.map((n) => c.seriesBooksPage(2, n)));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(namesOf(fetchMock, 0)).toEqual(names.slice(0, SERIES_BOOKS_MAX_NAMES));
    expect(namesOf(fetchMock, 1)).toEqual(['S50']);
    expect(pages.map((p) => p.books[0].title)).toEqual(names);
  });

  it('keeps each request line short: long names split a batch before 50', async () => {
    const fetchMock = seriesServer();
    const c = new ApiClient('https://h', 'tok');
    // 30 characters of CJK: 270 bytes encoded, so fewer than 50 fit the budget.
    const names = Array.from({ length: 20 }, (_, i) => `${'\u5DE8'.repeat(30)}${i}`);
    const pages = await Promise.all(names.map((n) => c.seriesBooksPage(2, n)));
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
    const sentNames = fetchMock.mock.calls.flatMap((_, i) => namesOf(fetchMock, i));
    expect(sentNames).toEqual(names);
    for (let i = 0; i < fetchMock.mock.calls.length; i++) {
      const query = new URL(sent(fetchMock, i).url).search;
      expect(query.length).toBeLessThan(SERIES_BATCH_MAX_QUERY_BYTES + 100);
    }
    expect(pages.map((p) => p.books[0].title)).toEqual(names);
  });

  it('sends a request per library and per limit', async () => {
    const fetchMock = seriesServer();
    const c = new ApiClient('https://h', 'tok');
    await Promise.all([
      c.seriesBooksPage(2, 'A'),
      c.seriesBooksPage(3, 'B'),
      c.seriesBooksPage(2, 'C', { limit: 20 }),
      c.seriesBooksPage(2, 'D'),
    ]);
    expect(fetchMock.mock.calls.map((call) => String(call[0])).sort()).toEqual([
      'https://h/api/v1/libraries/2/series/books?name=A&name=D',
      'https://h/api/v1/libraries/2/series/books?name=C&limit=20',
      'https://h/api/v1/libraries/3/series/books?name=B',
    ]);
  });

  it('starts a new batch once the window has closed', async () => {
    const fetchMock = seriesServer();
    const c = new ApiClient('https://h', 'tok');
    await c.seriesBooksPage(2, 'A');
    await c.seriesBooksPage(2, 'B');
    expect([namesOf(fetchMock, 0), namesOf(fetchMock, 1)]).toEqual([['A'], ['B']]);
  });

  it('rejects every caller in a failed request, and only those', async () => {
    const fetchMock = installFetch((url) =>
      new URL(url).pathname.includes('/libraries/2/')
        ? { status: 500, body: { error: 'boom' } }
        : { status: 200, body: { series: [{ name: 'C', books: [] }] } },
    );
    const c = new ApiClient('https://h', 'tok');
    const results = await Promise.allSettled([
      c.seriesBooksPage(2, 'A'),
      c.seriesBooksPage(2, 'B'),
      c.seriesBooksPage(3, 'C'),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected', 'fulfilled']);
    expect((results[0] as PromiseRejectedResult).reason).toMatchObject({
      name: 'ApiError',
      status: 500,
    });
  });

  it('rejects a caller whose name the answer leaves out, the others answered', async () => {
    installFetch(() => ({ status: 200, body: { series: [{ name: 'A', books: [] }] } }));
    const c = new ApiClient('https://h', 'tok');
    const [a, b] = await Promise.allSettled([c.seriesBooksPage(2, 'A'), c.seriesBooksPage(2, 'B')]);
    expect(a).toEqual({ status: 'fulfilled', value: { books: [] } });
    expect(b.status).toBe('rejected');
  });

  it('knows a plain series query by having no other key', () => {
    expect(isPlainSeriesQuery({ series: 'A', memberships: true })).toBe(true);
    // The batch always answers with memberships, so a list without them isn't one.
    expect(isPlainSeriesQuery({ series: 'A' })).toBe(false);
    expect(isPlainSeriesQuery({ series: 'A', memberships: false })).toBe(false);
    // An unset or empty filter is no filter.
    const m = { memberships: true };
    expect(isPlainSeriesQuery({ series: 'A', ...m, author: undefined, narrator: '' })).toBe(true);
    expect(isPlainSeriesQuery(m)).toBe(false);
    expect(isPlainSeriesQuery({ series: 'A', ...m, sort: 'title' })).toBe(false);
    expect(isPlainSeriesQuery({ series: 'A', ...m, author: 'X' })).toBe(false);
    // A key BookListQuery doesn't have today is not answered by the batch either.
    expect(isPlainSeriesQuery({ series: 'A', ...m, genre: 'x' } as never)).toBe(false);
  });

  it('gives a batched request the client timeout', async () => {
    installHangingFetch();
    const c = new ApiClient('https://h', 'tok', 10); // 10ms timeout
    await expect(c.seriesBooksPage(2, 'A')).rejects.toMatchObject({ name: 'TimeoutError' });
  });
});

describe('ApiClient upcoming (Track U2)', () => {
  // The server's answer shape (audiosilo-server internal/upcoming list.go, CROSS-REPO §8).
  const body = {
    status: 'ok',
    generated_at: '2026-10-30T04:12:00.000Z',
    window_days: 90,
    items: [
      {
        kind: 'preorder',
        release_date: '2026-11-12',
        first_seen_at: '2026-10-29T04:12:00.000Z',
        work: {
          id: 'w1',
          title: 'Book Ten',
          authors: [{ id: 'a1', name: 'A. Writer' }],
          cover_url: 'https://meta.example/c.jpg',
          web_url: 'https://meta.example/works/w1',
        },
        series: { id: 'the-series', name: 'The Series', position: '10' },
        local: { library_id: 3, series: 'The Series' },
      },
    ],
  };

  it('reads GET /me/upcoming with the bearer token, every field round-tripped', async () => {
    const fetchMock = installFetch(() => ({ status: 200, body }));
    await expect(new ApiClient('https://h', 'tok').upcoming()).resolves.toEqual(body);
    expect(sent(fetchMock)).toMatchObject({ url: 'https://h/api/v1/me/upcoming', method: 'GET' });
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(headerValue(init, 'Authorization')).toBe('Bearer tok');
  });

  it('reads a pending answer (no generated_at, null items) as an empty list', async () => {
    installFetch(() => ({
      status: 200,
      body: { status: 'pending', window_days: 90, items: null },
    }));
    await expect(new ApiClient('https://h', 'tok').upcoming()).resolves.toEqual({
      status: 'pending',
      window_days: 90,
      items: [],
    });
  });

  it('rejects a refusal (404 upcoming_off) as an ApiError', async () => {
    installFetch(() => ({
      status: 404,
      body: { error: 'upcoming releases are turned off', code: 'upcoming_off' },
    }));
    await expect(new ApiClient('https://h', 'tok').upcoming()).rejects.toMatchObject({
      name: 'ApiError',
      status: 404,
    });
  });
});

describe('ApiClient upcoming calendar and covers (Track U3)', () => {
  const c = () => new ApiClient('https://h', 'tok');
  // The server's answers (audiosilo-server internal/api, CROSS-REPO §8 "Upcoming releases").
  const link = {
    path: '/api/v1/me/upcoming/releases.ics?token=feedsecret',
    created_at: '2026-10-30T09:00:00.000Z',
  };

  it('reads GET /me/upcoming/calendar with the bearer token, both answers', async () => {
    let body: unknown = { active: true, created_at: link.created_at };
    const fetchMock = installFetch(() => ({ status: 200, body }));
    await expect(c().upcomingCalendar()).resolves.toEqual(body);
    expect(sent(fetchMock)).toMatchObject({
      url: 'https://h/api/v1/me/upcoming/calendar',
      method: 'GET',
    });
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(headerValue(init, 'Authorization')).toBe('Bearer tok');
    body = { active: false };
    await expect(c().upcomingCalendar()).resolves.toEqual({ active: false });
  });

  it('mints with POST /me/upcoming/calendar (no body), the path round-tripped', async () => {
    const fetchMock = installFetch(() => ({ status: 201, body: link }));
    await expect(c().mintUpcomingCalendar()).resolves.toEqual(link);
    expect(sent(fetchMock)).toMatchObject({
      url: 'https://h/api/v1/me/upcoming/calendar',
      method: 'POST',
      body: undefined,
    });
  });

  it.each([
    [403, 'kid_account'],
    [403, 'demo_account'],
    [404, 'upcoming_off'],
  ])('rejects a refused mint (%i %s) as an ApiError with its code', async (status, code) => {
    installFetch(() => ({ status, body: { error: 'refused', code } }));
    const e = await c()
      .mintUpcomingCalendar()
      .catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect(e).toMatchObject({ status, code });
    expect(apiErrorKind(e)).toBe(status === 404 ? 'not_found' : code);
  });

  it('turns the link off with DELETE /me/upcoming/calendar (204)', async () => {
    const fetchMock = installFetch(() => ({ status: 204 }));
    await expect(c().deleteUpcomingCalendar()).resolves.toBeUndefined();
    expect(sent(fetchMock)).toMatchObject({
      url: 'https://h/api/v1/me/upcoming/calendar',
      method: 'DELETE',
    });
  });

  it('builds the cover URL with the work, the size and the media token', () => {
    expect(c().upcomingCoverUrl('w 1/x', { size: 160 })).toBe(
      'https://h/api/v1/me/upcoming/cover?work=w+1%2Fx&size=160&token=tok',
    );
    // No size: the server's default. No token: none in the URL.
    expect(new ApiClient('https://h').upcomingCoverUrl('w1')).toBe(
      'https://h/api/v1/me/upcoming/cover?work=w1',
    );
  });

  it('appends the version as the cache buster `v`', () => {
    expect(c().upcomingCoverUrl('w1', { size: 320, version: '0a1b2c3d' })).toBe(
      'https://h/api/v1/me/upcoming/cover?work=w1&size=320&v=0a1b2c3d&token=tok',
    );
  });
});

describe('ApiClient person portraits (capability person_portraits)', () => {
  const c = () => new ApiClient('https://h', 'tok');

  it('lists the people with a portrait from GET /people/portraits', async () => {
    const person = {
      name: 'Ursula K. Le Guin',
      role: 'author',
      person_id: 'ursula-k-le-guin',
      portraits: { flat: '1a2b3c4d', engraved: '5e6f7a8b' },
    };
    const fetchMock = installFetch(() => ({ status: 200, body: { people: [person] } }));
    await expect(c().personPortraits()).resolves.toEqual({ people: [person] });
    expect(sent(fetchMock)).toMatchObject({
      url: 'https://h/api/v1/people/portraits',
      method: 'GET',
    });
  });

  it('reads a null list as empty', async () => {
    installFetch(() => ({ status: 200, body: { people: null } }));
    await expect(c().personPortraits()).resolves.toEqual({ people: [] });
  });

  it('builds the portrait URL with the person, style, size, version and media token', () => {
    expect(c().portraitUrl('le guin/1', 'painted', { size: 320, version: '1a2b3c4d' })).toBe(
      'https://h/api/v1/meta/portrait?person=le+guin%2F1&style=painted&size=320&v=1a2b3c4d&token=tok',
    );
    // No size or version: neither in the URL. No token: none in the URL.
    expect(new ApiClient('https://h').portraitUrl('p1', 'flat')).toBe(
      'https://h/api/v1/meta/portrait?person=p1&style=flat',
    );
  });
});

describe('ApiClient person profiles (capability person_descriptions)', () => {
  const c = () => new ApiClient('https://h', 'tok');

  it('asks GET /people/profile for one name in one role', async () => {
    const profile = {
      person_id: 'a-s-byatt',
      name: 'A. S. Byatt',
      role: 'author',
      description: 'An English novelist and critic.',
    };
    const fetchMock = installFetch(() => ({ status: 200, body: profile }));
    await expect(c().personProfile('author', 'A. S. Byatt')).resolves.toEqual(profile);
    expect(sent(fetchMock)).toMatchObject({
      url: 'https://h/api/v1/people/profile?name=A.+S.+Byatt&role=author',
      method: 'GET',
    });
  });

  it("reads the server's own 404 as nothing known, and no other refusal", async () => {
    installFetch(() => ({ status: 404, body: { error: 'no such person' } }));
    await expect(c().personProfile('narrator', 'Nobody')).resolves.toBeNull();
    installFetch(() => ({ status: 500, body: { error: 'could not load the person' } }));
    await expect(c().personProfile('narrator', 'Nobody')).rejects.toMatchObject({ status: 500 });
    // A 404 with no envelope is a proxy's: it says nothing of the person.
    installFetch(() => ({ status: 404, body: 'not found' }));
    await expect(c().personProfile('narrator', 'Nobody')).rejects.toMatchObject({ status: 404 });
  });
});

describe('ApiClient household and cast (Phase 8)', () => {
  const c = () => new ApiClient('https://h', 'tok');
  // The server's exact answers (audiosilo-server internal/api household_test.go).
  const houseRow = {
    user_id: 3,
    username: 'sam',
    library_id: 1,
    path: 'Will Wight/Cradle',
    title: 'Unsouled',
    author: 'Will Wight',
    state: 'playing',
    position: 1234.5,
    duration: 36000,
    chapter: 'Chapter 4',
    chapter_index: 3,
    updated_at: '2026-10-09T19:59:30.000Z',
  };

  it('reads GET /me/household as is', async () => {
    const fetchMock = installFetch(() => ({ status: 200, body: { share_listening: false } }));
    await expect(c().household()).resolves.toEqual({ share_listening: false });
    expect(sent(fetchMock)).toMatchObject({
      url: 'https://h/api/v1/me/household',
      method: 'GET',
      body: undefined,
    });
  });

  it('sets it with PUT /me/household { share_listening } only', async () => {
    const fetchMock = installFetch(() => ({ status: 200, body: { share_listening: true } }));
    await expect(c().setHousehold(true)).resolves.toEqual({ share_listening: true });
    expect(sent(fetchMock)).toEqual({
      url: 'https://h/api/v1/me/household',
      method: 'PUT',
      body: { share_listening: true },
      contentType: 'application/json',
    });
  });

  it("surfaces a demo account's refusal as a 403 ApiError", async () => {
    installFetch(() => ({ status: 403, body: { error: 'not available for demo accounts' } }));
    await expect(c().setHousehold(true)).rejects.toMatchObject({
      name: 'ApiError',
      status: 403,
    });
  });

  it('reads GET /household/listening, every row field round-tripped', async () => {
    const body = {
      sharing: true,
      listening: [
        houseRow,
        {
          ...houseRow,
          user_id: 4,
          author: null,
          duration: null,
          chapter: null,
          chapter_index: null,
          state: 'recent',
        },
      ],
    };
    const fetchMock = installFetch(() => ({ status: 200, body }));
    await expect(c().houseListening()).resolves.toEqual(body);
    expect(sent(fetchMock)).toMatchObject({
      url: 'https://h/api/v1/household/listening',
      method: 'GET',
    });
  });

  it('reads a caller who does not share as { sharing: false, listening: [] }', async () => {
    installFetch(() => ({ status: 200, body: { sharing: false, listening: [] } }));
    await expect(c().houseListening()).resolves.toEqual({ sharing: false, listening: [] });
    installFetch(() => ({ status: 200, body: { sharing: false, listening: null } }));
    await expect(c().houseListening()).resolves.toEqual({ sharing: false, listening: [] });
  });

  it('mints with POST /cast/token { library_id, path } and returns { token, expires_at }', async () => {
    const minted = { token: 'cast-secret', expires_at: '2026-10-10T20:00:00.000Z' };
    const fetchMock = installFetch(() => ({ status: 201, body: minted }));
    await expect(c().castToken(2, 'Saga/Book 1')).resolves.toEqual(minted);
    expect(sent(fetchMock)).toEqual({
      url: 'https://h/api/v1/cast/token',
      method: 'POST',
      body: { library_id: 2, path: 'Saga/Book 1' },
      contentType: 'application/json',
    });
  });

  it("surfaces a book outside the caller's access as a 403 ApiError", async () => {
    installFetch(() => ({ status: 403, body: { error: 'no access to this path' } }));
    await expect(c().castToken(2, 'Other/Book')).rejects.toMatchObject({ status: 403 });
  });

  it("tells an episode's refusal apart by its code (server v2.4.0), and an older one by status", async () => {
    installFetch(() => ({
      status: 403,
      body: { error: 'Only a book can be cast.', code: 'not_a_book' },
    }));
    const e = await c()
      .castToken(3, 'Show/episode.mp3')
      .catch((err: unknown) => err);
    expect(e).toMatchObject({ name: 'ApiError', status: 403, code: 'not_a_book' });
    expect(apiErrorKind(e)).toBe('not_a_book');
    installFetch(() => ({ status: 403, body: { error: 'no access to this library' } }));
    expect(
      apiErrorKind(
        await c()
          .castToken(3, 'Show/episode.mp3')
          .catch((err: unknown) => err),
      ),
    ).toBe('forbidden');
  });
});

describe('ApiClient household members (Phase 8b-1)', () => {
  const c = () => new ApiClient('https://h', 'tok');
  const evie = {
    id: 12,
    name: 'Evie',
    username: 'evie',
    kind: 'kid',
    access: 'collections',
    created_at: '2026-10-13T10:00:00.000Z',
    collections: [{ id: 4, name: "Evie's books", items: 2 }],
    devices: 1,
    last_listened_at: '2026-10-13T18:00:00.000Z',
  };
  const ellis = {
    id: 13,
    name: 'Ellis',
    username: 'ellis',
    kind: 'grownup',
    access: 'all',
    created_at: '2026-10-13T11:00:00.000Z',
    devices: 0,
    last_listened_at: null,
  };
  const session = {
    token: 'member-secret',
    server_id: 'srv',
    user: {
      id: 12,
      username: 'evie',
      role: 'user',
      disabled: false,
      has_password: false,
      has_recovery: false,
      managed_by: { id: 1, username: 'adam' },
      member_kind: 'kid',
    },
    addresses: { home: 'http://192.168.1.5:8080', away: 'nonsense' },
  };
  const device = {
    id: 21,
    kind: 'session',
    name: "Adam's iPhone",
    client: null,
    created_at: '2026-10-13T10:00:00.000Z',
    last_seen: null,
    last_ip: '',
    current: false,
  };

  it('lists GET /me/household/members, every field round-tripped', async () => {
    const body = { allowed: true, max: 6, members: [evie, ellis] };
    const fetchMock = installFetch(() => ({ status: 200, body }));
    await expect(c().members()).resolves.toEqual(body);
    expect(sent(fetchMock)).toEqual({
      url: 'https://h/api/v1/me/household/members',
      method: 'GET',
      body: undefined,
      contentType: undefined,
    });
  });

  it('reads a refusal reason, and a null members list as []', async () => {
    installFetch(() => ({
      status: 200,
      body: { allowed: false, reason: 'member', max: 6, members: null },
    }));
    await expect(c().members()).resolves.toEqual({
      allowed: false,
      reason: 'member',
      max: 6,
      members: [],
    });
  });

  it('adds with POST /me/household/members and the exact body', async () => {
    const fetchMock = installFetch(() => ({ status: 201, body: { member: ellis } }));
    const body = { name: 'Ellis', kind: 'grownup', access: 'all' } as const;
    await expect(c().addMember(body)).resolves.toEqual({ member: ellis });
    expect(sent(fetchMock)).toEqual({
      url: 'https://h/api/v1/me/household/members',
      method: 'POST',
      body,
      contentType: 'application/json',
    });
  });

  it('adds signed in here: sends sign_in_here and collection_ids, cleans the session addresses', async () => {
    const fetchMock = installFetch(() => ({ status: 201, body: { member: evie, session } }));
    const body: AddMemberBody = {
      name: 'Evie',
      kind: 'kid',
      access: 'collections',
      sign_in_here: true,
      collection_ids: [4],
    };
    await expect(c().addMember(body)).resolves.toEqual({
      member: evie,
      session: { ...session, addresses: { home: 'http://192.168.1.5:8080' } },
    });
    expect(sent(fetchMock).body).toEqual(body);
  });

  it('surfaces a refusal to add as a coded ApiError', async () => {
    installFetch(() => ({ status: 409, body: { error: 'member limit reached' } }));
    await expect(c().addMember({ name: 'Evie', kind: 'kid', access: 'all' })).rejects.toMatchObject(
      { name: 'ApiError', status: 409, message: 'member limit reached' },
    );
  });

  it('signs a member in here with POST .../{id}/session (no body), addresses cleaned', async () => {
    const fetchMock = installFetch(() => ({ status: 201, body: session }));
    await expect(c().memberSession(12)).resolves.toEqual({
      ...session,
      addresses: { home: 'http://192.168.1.5:8080' },
    });
    expect(sent(fetchMock)).toEqual({
      url: 'https://h/api/v1/me/household/members/12/session',
      method: 'POST',
      body: undefined,
      contentType: undefined,
    });
  });

  it('mints a pairing with POST .../{id}/pair (no body)', async () => {
    const pairing = {
      server_name: 'Home',
      base_url: 'https://h',
      pairing_token: 'pt',
      uri: 'audiosilo://connect?server=https%3A%2F%2Fh&token=pt',
      web_url: 'https://h/web/connect?token=pt',
      qr_png_data_uri: 'data:image/png;base64,AA',
      links: { web: 'https://h/web', admin: 'https://h/admin' },
    };
    const fetchMock = installFetch(() => ({ status: 200, body: pairing }));
    await expect(c().memberPairing(13)).resolves.toEqual({ ...pairing, addresses: undefined });
    expect(sent(fetchMock)).toEqual({
      url: 'https://h/api/v1/me/household/members/13/pair',
      method: 'POST',
      body: undefined,
      contentType: undefined,
    });
  });

  it("lists a member's devices with GET .../{id}/devices (a bare array)", async () => {
    const fetchMock = installFetch(() => ({ status: 200, body: [device] }));
    await expect(c().memberDevices(12)).resolves.toEqual([device]);
    expect(sent(fetchMock)).toMatchObject({
      url: 'https://h/api/v1/me/household/members/12/devices',
      method: 'GET',
      body: undefined,
    });
    installFetch(() => ({ status: 200, body: null }));
    await expect(c().memberDevices(12)).resolves.toEqual([]);
  });

  it('signs a member out of a device with DELETE .../{id}/devices/{device_id}', async () => {
    const fetchMock = installFetch(() => ({ status: 204 }));
    await expect(c().revokeMemberDevice(12, 21)).resolves.toBeUndefined();
    expect(sent(fetchMock)).toEqual({
      url: 'https://h/api/v1/me/household/members/12/devices/21',
      method: 'DELETE',
      body: undefined,
      contentType: undefined,
    });
  });

  it('changes a member with PATCH .../{id}, only the given fields', async () => {
    const changed = { ...evie, name: 'Evie B', kind: 'grownup' };
    const fetchMock = installFetch(() => ({ status: 200, body: changed }));
    await expect(c().updateMember(12, { name: 'Evie B', kind: 'grownup' })).resolves.toEqual(
      changed,
    );
    expect(sent(fetchMock)).toEqual({
      url: 'https://h/api/v1/me/household/members/12',
      method: 'PATCH',
      body: { name: 'Evie B', kind: 'grownup' },
      contentType: 'application/json',
    });
    const again = installFetch(() => ({ status: 200, body: evie }));
    await c().updateMember(12, { access: 'collections', collection_ids: [] });
    expect(sent(again).body).toEqual({ access: 'collections', collection_ids: [] });
  });

  it('deletes a member with DELETE .../{id}', async () => {
    const fetchMock = installFetch(() => ({ status: 204 }));
    await expect(c().deleteMember(12)).resolves.toBeUndefined();
    expect(sent(fetchMock)).toEqual({
      url: 'https://h/api/v1/me/household/members/12',
      method: 'DELETE',
      body: undefined,
      contentType: undefined,
    });
  });

  it("reads a member's 404 as an ApiError", async () => {
    installFetch(() => ({ status: 404, body: { error: 'member not found' } }));
    await expect(c().deleteMember(99)).rejects.toMatchObject({ name: 'ApiError', status: 404 });
  });

  it('revokes a device with ?also_members=1 only when asked', async () => {
    const answer = { current: false, members_signed_out: 2 };
    const fetchMock = installFetch(() => ({ status: 200, body: answer }));
    await expect(c().revokeMyDevice(11, { alsoMembers: true })).resolves.toEqual(answer);
    expect(sent(fetchMock)).toEqual({
      url: 'https://h/api/v1/me/devices/11?also_members=1',
      method: 'DELETE',
      body: undefined,
      contentType: undefined,
    });
    const off = installFetch(() => ({ status: 200, body: { current: false } }));
    await c().revokeMyDevice(11, { alsoMembers: false });
    await c().revokeMyDevice(11, {});
    await c().revokeMyDevice(11);
    for (const i of [0, 1, 2]) expect(sent(off, i).url).toBe('https://h/api/v1/me/devices/11');
  });

  it('reads member_sign_ins on GET /me/devices', async () => {
    const row = { ...device, current: true, member_sign_ins: [{ id: 12, name: 'Evie' }] };
    installFetch(() => ({ status: 200, body: { devices: [row] } }));
    await expect(c().myDevices()).resolves.toEqual([row]);
  });
});

describe('ApiClient e-reader tokens (capability kosync, v2.8.0 B3)', () => {
  const c = () => new ApiClient('https://h', 'tok');
  const reader = {
    id: 41,
    name: 'Kobo Clara',
    created_at: '2026-12-21T10:00:00Z',
    last_seen: null,
  };
  const paths = { username: 'evie', kosync_path: '/kosync', opds_path: '/opds' };

  it('lists the caller tokens with GET /me/reader-tokens, the paths and username kept', async () => {
    const fetchMock = installFetch(() => ({ status: 200, body: { ...paths, readers: [reader] } }));
    await expect(c().readerTokens()).resolves.toEqual({ ...paths, readers: [reader] });
    expect(sent(fetchMock)).toMatchObject({
      url: 'https://h/api/v1/me/reader-tokens',
      method: 'GET',
      body: undefined,
    });
    // An answer with no list reads as none.
    installFetch(() => ({ status: 200, body: { ...paths, readers: null } }));
    await expect(c().readerTokens()).resolves.toEqual({ ...paths, readers: [] });
  });

  it('makes one with POST /me/reader-tokens {name}, the secret in the answer', async () => {
    const made = { secret: 'abcdefghijklmnopqrst', ...paths, reader };
    const fetchMock = installFetch(() => ({ status: 201, body: made }));
    await expect(c().createReaderToken('Kobo Clara')).resolves.toEqual(made);
    expect(sent(fetchMock)).toEqual({
      url: 'https://h/api/v1/me/reader-tokens',
      method: 'POST',
      body: { name: 'Kobo Clara' },
      contentType: 'application/json',
    });
  });

  it('surfaces the limit as a coded 409 (reader_limit)', async () => {
    installFetch(() => ({
      status: 409,
      body: { error: 'you have the most e-reader tokens', code: 'reader_limit' },
    }));
    const e = await c()
      .createReaderToken('Kindle')
      .catch((err: unknown) => err);
    expect(e).toMatchObject({ name: 'ApiError', status: 409, code: 'reader_limit' });
    expect(apiErrorKind(e)).toBe('reader_limit');
  });

  it('ends one with DELETE /me/reader-tokens/{id}', async () => {
    const fetchMock = installFetch(() => ({ status: 204 }));
    await expect(c().revokeReaderToken(41)).resolves.toBeUndefined();
    expect(sent(fetchMock)).toEqual({
      url: 'https://h/api/v1/me/reader-tokens/41',
      method: 'DELETE',
      body: undefined,
      contentType: undefined,
    });
  });

  it("lists a member's with GET /me/household/members/{id}/reader-tokens", async () => {
    const fetchMock = installFetch(() => ({ status: 200, body: { readers: [reader] } }));
    await expect(c().memberReaderTokens(12)).resolves.toEqual([reader]);
    expect(sent(fetchMock)).toMatchObject({
      url: 'https://h/api/v1/me/household/members/12/reader-tokens',
      method: 'GET',
      body: undefined,
    });
    installFetch(() => ({ status: 200, body: { readers: null } }));
    await expect(c().memberReaderTokens(12)).resolves.toEqual([]);
  });

  it("ends a member's with DELETE .../{id}/reader-tokens/{token_id}", async () => {
    const fetchMock = installFetch(() => ({ status: 204 }));
    await expect(c().revokeMemberReaderToken(12, 41)).resolves.toBeUndefined();
    expect(sent(fetchMock)).toEqual({
      url: 'https://h/api/v1/me/household/members/12/reader-tokens/41',
      method: 'DELETE',
      body: undefined,
      contentType: undefined,
    });
  });
});

describe('ApiClient Bridge (admin, Phase 1a)', () => {
  const c = () => new ApiClient('https://h', 'tok');
  // The server's Job JSON (audiosilo-server internal/bridge jobs.go), every field.
  const job = {
    id: 12,
    kind: 'sidecars.generate',
    library_id: 1,
    path: 'Author/Series/Book 2',
    params: { source: 'auto', contribute: 'local' },
    state: 'running',
    progress: {
      step: 'asr',
      message: 'Transcribing chapter 12 of 40',
      done: 12,
      total: 40,
      stage: 'asr',
      eta_seconds: 5400,
      cost_usd: 3.42,
      source: 'audio',
    },
    result: null,
    error: '',
    requested_by: { id: 1, username: 'admin' },
    priority: 0,
    attempts: 1,
    lease_until: '2026-10-15T10:02:00Z',
    cancel_requested: false,
    created_at: '2026-10-15T09:00:00Z',
    updated_at: '2026-10-15T10:00:00Z',
    claimed_at: '2026-10-15T09:00:05Z',
    finished_at: null,
  };

  it("lists a book's jobs with GET /admin/bridge/jobs?library_id=&path=, unwrapping jobs", async () => {
    const fetchMock = installFetch(() => ({ status: 200, body: { jobs: [job], next_before: 3 } }));
    await expect(c().bridgeJobs(1, 'Author/Series/Book 2')).resolves.toEqual([job]);
    expect(sent(fetchMock)).toMatchObject({
      url: 'https://h/api/v1/admin/bridge/jobs?library_id=1&path=Author%2FSeries%2FBook+2',
      method: 'GET',
      body: undefined,
    });
  });

  it('reads a list without jobs as []', async () => {
    installFetch(() => ({ status: 200, body: { jobs: null } }));
    await expect(c().bridgeJobs(1, 'x')).resolves.toEqual([]);
  });

  it('queues with POST /admin/bridge/jobs { kind, library_id, path, params }', async () => {
    const fetchMock = installFetch(() => ({ status: 201, body: { ...job, state: 'queued' } }));
    const body = {
      kind: 'sidecars.generate',
      library_id: 1,
      path: 'Author/Series/Book 2',
      params: { source: 'auto' as const, contribute: 'local' as const },
    };
    await expect(c().queueBridgeJob(body)).resolves.toMatchObject({ id: 12, state: 'queued' });
    expect(sent(fetchMock)).toEqual({
      url: 'https://h/api/v1/admin/bridge/jobs',
      method: 'POST',
      body,
      contentType: 'application/json',
    });
  });

  it('reads a refusal to queue by its code', async () => {
    installFetch(() => ({
      status: 409,
      body: { error: 'the bridge cannot write this library', code: 'library_not_writable' },
    }));
    const e = await c()
      .queueBridgeJob({ kind: 'sidecars.generate', library_id: 1, path: 'x' })
      .catch((err: unknown) => err);
    expect(e).toMatchObject({ name: 'ApiError', status: 409, code: 'library_not_writable' });
    expect(apiErrorKind(e)).toBe('library_not_writable');
  });

  it('cancels with POST /admin/bridge/jobs/{id}/cancel and answers the job', async () => {
    const fetchMock = installFetch(() => ({
      status: 200,
      body: { ...job, cancel_requested: true },
    }));
    await expect(c().cancelBridgeJob(12)).resolves.toMatchObject({ cancel_requested: true });
    expect(sent(fetchMock)).toEqual({
      url: 'https://h/api/v1/admin/bridge/jobs/12/cancel',
      method: 'POST',
      body: undefined,
      contentType: undefined,
    });
  });

  it('asks for the estimate with GET /admin/bridge/estimate?library_id=&path=&kind=', async () => {
    const estimate = {
      kind: 'sidecars.generate',
      library_id: 1,
      path: 'Author/Series/Book 2',
      source: 'audio',
      duration_seconds: 36000,
      asr_hours: 2.5,
      agent_cost_usd: null,
      subscription: true,
      agent_ready: true,
      figures: true,
      writable: true,
      has: {
        community: { characters: false, recaps: false },
        local: { characters: false, recaps: false },
        community_unknown: true,
      },
      earlier: [
        {
          library_id: 1,
          path: 'Author/Series/Book 1',
          title: 'Book 1',
          series_index: '1',
          asr_hours: 2.25,
          agent_cost_usd: null,
        },
      ],
      open_job: job,
    };
    const fetchMock = installFetch(() => ({ status: 200, body: estimate }));
    await expect(
      c().bridgeEstimate(1, 'Author/Series/Book 2', 'sidecars.generate'),
    ).resolves.toEqual(estimate);
    expect(sent(fetchMock)).toMatchObject({
      url: 'https://h/api/v1/admin/bridge/estimate?library_id=1&path=Author%2FSeries%2FBook+2&kind=sidecars.generate',
      method: 'GET',
    });
  });

  // Bridge 1c: a run says whether it wrote the book's description (or why not), and the
  // estimate says whether the Bridge can describe and who has a description. The player
  // queues no description of its own, but mirrors every field.
  it('passes through what Bridge 1c adds to a result and to the estimate', async () => {
    const result: SidecarsGenerateResult = {
      library_id: 1,
      path: 'Author/Series/Book 2',
      source: 'audio',
      files: ['characters.json', 'recaps.json', 'bridge.json'],
      characters: 12,
      recaps: 30,
      cost_usd: 4.2,
      work_id: '',
      description: false,
      description_error: 'the agent wrote too little',
    };
    installFetch(() => ({ status: 200, body: { jobs: [{ ...job, state: 'done', result }] } }));
    const [done] = await c().bridgeJobs(1, 'Author/Series/Book 2');
    expect(done.result).toEqual(result);
    expect((done.result as SidecarsGenerateResult).description).toBe(false);
    expect((done.result as SidecarsGenerateResult).description_error).toBe(
      'the agent wrote too little',
    );

    const estimate: BridgeEstimate = {
      kind: 'sidecars.generate',
      library_id: 1,
      path: 'Author/Series/Book 2',
      source: 'audio',
      duration_seconds: 36000,
      asr_hours: 2.5,
      agent_cost_usd: 16,
      subscription: false,
      agent_ready: true,
      can_contribute: false,
      figures: true,
      writable: true,
      can_describe: true,
      has: {
        community: { characters: false, recaps: false, description: true },
        local: { characters: true, recaps: true, description: false },
      },
      earlier: [],
    };
    installFetch(() => ({ status: 200, body: estimate }));
    const got = await c().bridgeEstimate(1, 'Author/Series/Book 2', 'sidecars.generate');
    expect(got).toEqual(estimate);
    expect(got.can_describe).toBe(true);
    expect(got.has.community.description).toBe(true);
    expect(got.has.local.description).toBe(false);
  });

  it("surfaces a non-admin's 403 as an ApiError", async () => {
    installFetch(() => ({ status: 403, body: { error: 'admin only' } }));
    await expect(c().bridgeJobs(1, 'x')).rejects.toMatchObject({ name: 'ApiError', status: 403 });
  });
});

describe('ApiClient podcasts (Bridge Phase 2d-1)', () => {
  type Answer = { status: number; body?: unknown; text?: string; headers?: Record<string, string> };

  /** A fake fetch with response headers and raw bodies (an HTML 503, a 1-byte 206). */
  function installAnswers(impl: (url: string, init: RequestInit) => Answer): jest.Mock {
    const mock = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const { status, body, text, headers = {} } = impl(String(input), init ?? {});
      const raw = text ?? (body === undefined ? '' : JSON.stringify(body));
      const lower = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
      return Promise.resolve({
        ok: status >= 200 && status < 300,
        status,
        statusText: `status ${status}`,
        headers: { get: (name: string) => lower.get(name.toLowerCase()) ?? null },
        text: () => Promise.resolve(raw),
      } as unknown as Response);
    });
    globalThis.fetch = mock as unknown as typeof globalThis.fetch;
    return mock;
  }

  const client = () => new ApiClient('https://h', 'tok');
  const call = (m: jest.Mock, i = 0) => ({
    url: String(m.mock.calls[i][0]),
    init: m.mock.calls[i][1] as RequestInit,
  });

  it('unwraps the shows of a podcast library', async () => {
    const show = podcastShow();
    const m = installAnswers(() => ({ status: 200, body: { shows: [show] } }));
    await expect(client().podcastShows(5)).resolves.toEqual([show]);
    expect(call(m).url).toBe('https://h/api/v1/libraries/5/podcasts');
    installAnswers(() => ({ status: 200, body: { shows: null } }));
    await expect(client().podcastShows(5)).resolves.toEqual([]);
  });

  it("asks for a show's episodes by show, order, limit and cursor", async () => {
    const page = { episodes: [podcastEpisode()], next_cursor: 'abc' };
    const m = installAnswers(() => ({ status: 200, body: page }));
    await expect(
      client().podcastEpisodes(5, {
        show: 'The Daily Show',
        order: 'oldest',
        limit: 50,
        cursor: 'xyz',
      }),
    ).resolves.toEqual(page);
    const url = new URL(call(m).url);
    expect(url.pathname).toBe('/api/v1/libraries/5/podcasts/episodes');
    expect(url.searchParams.get('show')).toBe('The Daily Show');
    expect(url.search).toContain('show=The+Daily+Show');
    expect(url.searchParams.get('order')).toBe('oldest');
    expect(url.searchParams.get('limit')).toBe('50');
    expect(url.searchParams.get('cursor')).toBe('xyz');
    // The first page sends no cursor; a last page's null cursor stays null.
    installAnswers(() => ({ status: 200, body: { episodes: null, next_cursor: null } }));
    await expect(client().podcastEpisodes(5, { show: 'S', order: 'newest' })).resolves.toEqual({
      episodes: [],
      next_cursor: null,
    });
  });

  it('reads the followed shows and requests', async () => {
    const m = installAnswers(() => ({
      status: 200,
      body: { shows: [podcastShow()], requests: [] },
    }));
    await expect(client().myPodcasts()).resolves.toEqual({ shows: [podcastShow()], requests: [] });
    expect(call(m).url).toBe('https://h/api/v1/me/podcasts');
  });

  it('follows by path with exactly {library_id, path}, both answer shapes', async () => {
    const m = installAnswers(() => ({
      status: 200,
      body: { state: 'following', show: podcastShow() },
    }));
    await expect(client().followPodcast(5, 'Daily News')).resolves.toEqual({
      state: 'following',
      show: podcastShow(),
    });
    const { url, init } = call(m);
    expect(url).toBe('https://h/api/v1/podcasts/follow');
    expect(init.method).toBe('POST');
    // Never `private` beside a path: the server refuses it.
    expect(JSON.parse(String(init.body))).toEqual({ library_id: 5, path: 'Daily News' });

    const request = {
      id: 3,
      library_id: 5,
      state: 'queued',
      feed: 'https://news.example/...',
      private: false,
      show_path: null,
      error: null,
      created_at: '2026-10-22T10:00:00Z',
      updated_at: '2026-10-22T10:00:00Z',
    };
    installAnswers(() => ({ status: 202, body: { state: 'subscribing', request } }));
    await expect(client().followPodcast(5, 'Daily News')).resolves.toEqual({
      state: 'subscribing',
      request,
    });
  });

  it('unfollows with a DELETE query and resolves undefined on 204', async () => {
    const m = installAnswers(() => ({ status: 204 }));
    await expect(client().unfollowPodcast(5, 'Daily News')).resolves.toBeUndefined();
    const { url, init } = call(m);
    expect(init.method).toBe('DELETE');
    expect(url).toBe('https://h/api/v1/podcasts/follow?library_id=5&path=Daily+News');
    expect(init.body).toBeUndefined();
  });

  it('reads the fetch status by an encoded path', async () => {
    const m = installAnswers(() => ({ status: 200, body: wire2b.status_response }));
    await expect(client().podcastFetchStatus(5, 'Daily News/Ep 1 & 2.mp3')).resolves.toEqual(
      wire2b.status_response,
    );
    const { url, init } = call(m);
    expect(init.method).toBe('GET');
    expect(url).toBe(
      'https://h/api/v1/libraries/5/podcasts/fetch?path=Daily+News%2FEp+1+%26+2.mp3',
    );
  });

  it('retries with a POST whose body is exactly {path}', async () => {
    const m = installAnswers(() => ({ status: 202, body: wire2b.status_response }));
    await expect(client().retryPodcastFetch(5, 'Daily News/E1.mp3')).resolves.toEqual(
      wire2b.status_response,
    );
    const { url, init } = call(m);
    expect(url).toBe('https://h/api/v1/libraries/5/podcasts/fetch');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ path: 'Daily News/E1.mp3' });
  });

  it('probes the stream with one byte, the token in the header and no token= in the URL', async () => {
    const m = installAnswers(() => ({
      status: 206,
      text: 'I',
      headers: { 'Content-Range': 'bytes 0-0/16493' },
    }));
    await expect(client().prepareEpisodeStream(5, 'Daily News/E1.mp3')).resolves.toBeUndefined();
    const { url, init } = call(m);
    expect(url).toBe('https://h/api/v1/libraries/5/stream?path=Daily+News%2FE1.mp3');
    expect(url).not.toContain('token=');
    expect(init.method).toBe('GET');
    expect(headerValue(init, 'Range')).toBe('bytes=0-0');
    expect(headerValue(init, 'Authorization')).toBe('Bearer tok');
  });

  it("decodes a 503 podcast_fetching into PodcastFetchPendingError, from the header and the body's wait", async () => {
    installAnswers(() => ({
      status: 503,
      body: wire2b.stream_response,
      headers: { 'Retry-After': '2' },
    }));
    const fromHeader = await client()
      .prepareEpisodeStream(5, 'Daily News/E1.mp3')
      .catch((e: unknown) => e);
    expect(fromHeader).toBeInstanceOf(PodcastFetchPendingError);
    expect(fromHeader).toBeInstanceOf(ApiError);
    expect(fromHeader).toMatchObject({
      status: 503,
      code: 'podcast_fetching',
      fetch: wire2b.stream_response.fetch,
      retryAfterSeconds: 2,
    });

    // No header (a browser that can't read it cross-origin): the status's own wait.
    installAnswers(() => ({
      status: 503,
      body: { ...wire2b.stream_response, fetch: { ...wire2b.stream_response.fetch } },
    }));
    const fromBody = await client()
      .prepareEpisodeStream(5, 'Daily News/E1.mp3')
      .catch((e: unknown) => e);
    expect(fromBody).toMatchObject({
      code: 'podcast_fetching',
      fetch: wire2b.stream_response.fetch,
      retryAfterSeconds: 2,
    });

    // Neither: two seconds.
    installAnswers(() => ({
      status: 503,
      body: {
        ...wire2b.stream_response,
        fetch: { ...wire2b.stream_response.fetch, retry_after_seconds: 'soon' },
      },
      headers: { 'Retry-After': 'Wed, 21 Oct 2026 07:28:00 GMT' },
    }));
    await expect(client().prepareEpisodeStream(5, 'E')).rejects.toMatchObject({
      retryAfterSeconds: 2,
    });
  });

  it('keeps a proxy HTML 503 a plain ApiError', async () => {
    installAnswers(() => ({ status: 503, text: '<html>Service Unavailable</html>' }));
    const e = await client()
      .prepareEpisodeStream(5, 'Daily News/E1.mp3')
      .catch((err: unknown) => err);
    expect(e).toBeInstanceOf(ApiError);
    expect(e).not.toBeInstanceOf(PodcastFetchPendingError);
    expect((e as ApiError).status).toBe(503);
  });

  it("tells a proxy's 403 from the server's own (fe#280)", async () => {
    const refusal = async (answer: Answer) => {
      installAnswers(() => answer);
      return (await client()
        .prepareEpisodeStream(5, 'E')
        .catch((err: unknown) => err)) as ApiError;
    };
    // The server's: JSON with its `error`.
    const own = await refusal({ status: 403, body: { error: 'no access to this library' } });
    expect(own).toMatchObject({ status: 403, fromProxy: false });
    expect(isProxyRefusal(own)).toBe(false);
    expect(isRefusedForGood(own)).toBe(true);
    expect(isNotInLibraryError(own)).toBe(true);
    // A proxy's page, and a proxy's own JSON with no `error`.
    const page = await refusal({ status: 403, text: '<html>Forbidden</html>' });
    expect(page).toMatchObject({ status: 403, fromProxy: true });
    // The server never saw it: the proxy may let the next one through.
    expect(isProxyRefusal(page)).toBe(true);
    expect(isRefusedForGood(page)).toBe(false);
    expect(isNotInLibraryError(page)).toBe(false);
    expect(await refusal({ status: 403, body: { message: 'denied' } })).toMatchObject({
      status: 403,
      fromProxy: true,
    });
    // Any other status keeps the flag off.
    expect(await refusal({ status: 404, text: '<html>Not Found</html>' })).toMatchObject({
      status: 404,
      fromProxy: false,
    });
  });

  // What each answer says of the proxy (the shell's notice, `noteProxyAnswer`): refused on its
  // own 401 or 403 (the status kept: only a 401 may hide a revoke), let through on any answer
  // the server gave past the token check (a success, or its own error envelope but a 401: the
  // proxy passed that request too and the token was taken). An error that is neither, and the
  // server's 401 (the token refused), says nothing.
  it("tells its owner a proxy's refusal, and that the server itself answered", async () => {
    const heard: (ProxyRefusalStatus | false)[] = [];
    const onAuth = jest.fn();
    const api = new ApiClient('https://h', 'tok', undefined, onAuth, undefined, null, (r) =>
      heard.push(r),
    );
    installAnswers(() => ({ status: 403, text: '<html>Forbidden</html>' }));
    await expect(api.me()).rejects.toMatchObject({ fromProxy: true });
    installAnswers(() => ({ status: 401, text: '' }));
    await expect(api.me()).rejects.toMatchObject({ fromProxy: true });
    expect(heard).toEqual([403, 401]);
    expect(onAuth).not.toHaveBeenCalled();
    // A gateway's page, or no JSON envelope at all: nothing said either way.
    installAnswers(() => ({ status: 502, text: '<html>Bad Gateway</html>' }));
    await expect(api.me()).rejects.toMatchObject({ status: 502, fromServer: false });
    installAnswers(() => ({ status: 404, text: '<html>Not Found</html>' }));
    await expect(api.me()).rejects.toMatchObject({ status: 404, fromServer: false });
    expect(heard).toEqual([403, 401]);
    // The server's own errors: the proxy let each through.
    installAnswers(() => ({ status: 401, body: { error: 'invalid or expired token' } }));
    await expect(api.me()).rejects.toMatchObject({
      status: 401,
      fromProxy: false,
      fromServer: true,
    });
    expect(onAuth).toHaveBeenCalledTimes(1);
    installAnswers(() => ({ status: 404, body: { error: 'not found' } }));
    await expect(api.me()).rejects.toMatchObject({ status: 404, fromServer: true });
    installAnswers(() => ({ status: 500, body: { error: 'internal error' } }));
    await expect(api.me()).rejects.toMatchObject({ status: 500, fromServer: true });
    expect(heard).toEqual([403, 401, false, false]);
    installAnswers(() => ({ status: 200, body: { id: 1, username: 'chris' } }));
    await api.me();
    expect(heard).toEqual([403, 401, false, false, false]);
  });

  // WS-401-MARK: a revoked token behind a proxy that drops the server's 401 mark reads as a
  // refusal on every route that checks the token, while `/server` (public) still answers 200.
  // That answer must not end the episode, or the notice comes and goes and every queue sends
  // again at each end.
  it('ends a refusal only on an answer to a request whose token the server checked', async () => {
    const heard: (ProxyRefusalStatus | false)[] = [];
    const api = new ApiClient('https://h', 'tok', undefined, undefined, undefined, null, (r) =>
      heard.push(r),
    );
    installAnswers(() => ({ status: 401, text: '' }));
    await expect(api.me()).rejects.toMatchObject({ fromProxy: true });
    // Denied: the public routes' answers say nothing of the token.
    installAnswers(() => ({ status: 200, body: { server_name: 'H', capabilities: {} } }));
    await api.serverInfo();
    installAnswers(() => ({ status: 400, body: { error: 'bad code' } }));
    await expect(api.redeemCode('X')).rejects.toMatchObject({ fromServer: true });
    expect(heard).toEqual([401]);
    // A proxy refusing `/server` is still a refusal.
    installAnswers(() => ({ status: 403, text: '<html>Forbidden</html>' }));
    await expect(api.serverInfo()).rejects.toMatchObject({ fromProxy: true });
    expect(heard).toEqual([401, 403]);
    // Denied: the server's 429 and 503 are written before or instead of its token check (the
    // address's rate limit, which a revoked token's 401s fill; a token it could not check).
    installAnswers(() => ({ status: 429, body: { error: 'rate limit exceeded' } }));
    await expect(api.me()).rejects.toMatchObject({ status: 429, fromServer: true });
    installAnswers(() => ({ status: 503, body: { error: 'could not check the token' } }));
    await expect(api.me()).rejects.toMatchObject({ status: 503, fromServer: true });
    expect(heard).toEqual([401, 403]);
    // Allowed: a route that checks the token answered, so the token was taken.
    installAnswers(() => ({ status: 200, body: { id: 1, username: 'chris' } }));
    await api.me();
    expect(heard).toEqual([401, 403, false]);
    // A client with no token carries none to check: its answers say nothing either.
    const bare: (ProxyRefusalStatus | false)[] = [];
    const tokenless = new ApiClient('https://h', null, undefined, undefined, undefined, null, (r) =>
      bare.push(r),
    );
    await tokenless.me();
    expect(bare).toEqual([]);
  });

  it('keeps a JSON 503 without a fetch, or with another code, a plain ApiError', async () => {
    installAnswers(() => ({ status: 503, body: { error: 'down', code: 'podcast_fetching' } }));
    await expect(client().prepareEpisodeStream(5, 'E')).rejects.not.toBeInstanceOf(
      PodcastFetchPendingError,
    );
    installAnswers(() => ({
      status: 503,
      body: { error: 'down', code: 'meta_unavailable', fetch: wire2b.ready },
    }));
    await expect(client().prepareEpisodeStream(5, 'E')).rejects.not.toBeInstanceOf(
      PodcastFetchPendingError,
    );
  });

  it('decodes a JSON route answering 503 with a fetch the same way', async () => {
    installAnswers(() => ({
      status: 503,
      body: {
        error: 'The episode could not be fetched.',
        code: 'podcast_fetch_failed',
        fetch: wire2b.failed,
      },
      headers: { 'Retry-After': '2' },
    }));
    const e = await client()
      .chapters(5, 'Daily News/E1.mp3')
      .catch((err: unknown) => err);
    expect(e).toBeInstanceOf(PodcastFetchPendingError);
    expect(e).toMatchObject({ code: 'podcast_fetch_failed', fetch: wire2b.failed });
  });

  it('tells the podcast refusals apart by code', async () => {
    installAnswers(() => ({
      status: 409,
      body: { error: 'Too many episodes are being fetched.', code: 'fetch_limit' },
    }));
    const e = await client()
      .retryPodcastFetch(5, 'E')
      .catch((err: unknown) => err);
    expect(apiErrorKind(e)).toBe('fetch_limit');
    for (const code of [
      'module_off',
      'bridge_unavailable',
      'identity_changed',
      'show_not_found',
      'kid_account',
      'demo_account',
    ]) {
      expect(apiErrorKind(new ApiError(409, 'x', code))).toBe(code);
    }
  });

  it('flags a dead token on a 401 probe', async () => {
    const onAuthError = jest.fn();
    installAnswers(() => ({ status: 401, body: { error: 'invalid or expired token' } }));
    await expect(
      new ApiClient('https://h', 'tok', 15000, onAuthError).prepareEpisodeStream(5, 'E'),
    ).rejects.toMatchObject({ status: 401 });
    expect(onAuthError).toHaveBeenCalledTimes(1);
  });
});

describe('ApiClient finding shows (Bridge Phase 2d-2)', () => {
  type Answer = { status: number; body?: unknown; text?: string; headers?: Record<string, string> };

  /** A fake fetch with response headers (case-insensitive, like `Headers.get`). */
  function installAnswers(impl: (url: string, init: RequestInit) => Answer): jest.Mock {
    const mock = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const { status, body, text, headers = {} } = impl(String(input), init ?? {});
      const raw = text ?? (body === undefined ? '' : JSON.stringify(body));
      const lower = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
      return Promise.resolve({
        ok: status >= 200 && status < 300,
        status,
        statusText: `status ${status}`,
        headers: { get: (name: string) => lower.get(name.toLowerCase()) ?? null },
        text: () => Promise.resolve(raw),
        arrayBuffer: () => Promise.resolve(new TextEncoder().encode(raw).buffer),
      } as unknown as Response);
    });
    globalThis.fetch = mock as unknown as typeof globalThis.fetch;
    return mock;
  }

  /** Answer every request with one refusal. */
  const refuse = (status: number, code: string, headers?: Record<string, string>) =>
    installAnswers(() => ({ status, body: { error: 'Server English.', code }, headers }));

  const client = () => new ApiClient('https://h', 'tok');
  const call = (m: jest.Mock, i = 0) => ({
    url: new URL(String(m.mock.calls[i][0])),
    init: m.mock.calls[i][1] as RequestInit,
  });
  const failure = (p: Promise<unknown>) =>
    p.then(
      () => {
        throw new Error('resolved');
      },
      (e: unknown) => e as ApiError,
    );

  it('reads the providers', async () => {
    const m = installAnswers(() => ({ status: 200, body: golden2c3.wire.providers }));
    await expect(client().podcastDiscoveryProviders()).resolves.toEqual(golden2c3.wire.providers);
    expect(call(m).url.toString()).toBe('https://h/api/v1/podcasts/discovery/providers');
    expect(headerValue(call(m).init, 'Authorization')).toBe('Bearer tok');
  });

  it('searches iTunes with the country and keeps provider ids as strings', async () => {
    const m = installAnswers(() => ({
      status: 200,
      text: goldenText('providers/itunes-normalized.json'),
    }));
    const r = await client().searchPodcastDirectory({
      q: 'fixture show',
      provider: 'itunes',
      country: 'GB',
      limit: 20,
    });
    expect(r).toEqual(golden2c3.itunes);
    expect(r.results[1].provider_ids.itunes).toBe('9007199254740993');
    const { url } = call(m);
    expect(url.pathname).toBe('/api/v1/podcasts/discovery/search');
    expect([...url.searchParams.entries()]).toEqual([
      ['q', 'fixture show'],
      ['provider', 'itunes'],
      ['limit', '20'],
      ['country', 'GB'],
    ]);
  });

  it('never sends a country to Podcast Index', async () => {
    const m = installAnswers(() => ({
      status: 200,
      text: goldenText('providers/podcast-index-normalized.json'),
    }));
    const r = await client().searchPodcastDirectory({
      q: 'fixture show',
      provider: 'podcast_index',
      country: 'GB',
    });
    expect(r).toEqual(golden2c3.podcastIndex);
    expect(r.country).toBeNull();
    expect(call(m).url.searchParams.has('country')).toBe(false);
    expect(call(m).url.searchParams.get('provider')).toBe('podcast_index');
  });

  it('tells the search refusals apart, with Retry-After when it reads', async () => {
    const unavailable = goldenError('provider_unavailable');
    installAnswers(() => ({ status: unavailable.http_status, body: unavailable.body }));
    const e409 = await failure(
      client().searchPodcastDirectory({ q: 'ab', provider: 'podcast_index' }),
    );
    expect(e409.status).toBe(409);
    expect(apiErrorKind(e409)).toBe('provider_unavailable');

    const limited = goldenError('discovery_rate_limited');
    installAnswers(() => ({
      status: limited.http_status,
      body: limited.body,
      headers: limited.headers,
    }));
    const e429 = await failure(client().searchPodcastDirectory({ q: 'ab', provider: 'itunes' }));
    expect(apiErrorKind(e429)).toBe('discovery_rate_limited');
    expect(e429.retryAfterSeconds).toBe(6);

    // A header the browser can't read (cross-origin) or a date reads as absent.
    installAnswers(() => ({ status: 429, body: limited.body }));
    const noHeader = await failure(
      client().searchPodcastDirectory({ q: 'ab', provider: 'itunes' }),
    );
    expect(noHeader.retryAfterSeconds).toBeUndefined();
    refuse(429, 'provider_rate_limited', { 'Retry-After': 'Wed, 21 Oct 2026 07:28:00 GMT' });
    const dated = await failure(client().searchPodcastDirectory({ q: 'ab', provider: 'itunes' }));
    expect(apiErrorKind(dated)).toBe('provider_rate_limited');
    expect(dated.retryAfterSeconds).toBeUndefined();

    refuse(503, 'discovery_busy', { 'Retry-After': '1' });
    const busy = await failure(client().searchPodcastDirectory({ q: 'ab', provider: 'itunes' }));
    expect(apiErrorKind(busy)).toBe('discovery_busy');
    expect(busy.retryAfterSeconds).toBe(1);

    for (const [status, code] of [
      [404, 'discovery_off'],
      [404, 'module_off'],
      [403, 'kid_account'],
      [403, 'demo_account'],
      [403, 'no_library_access'],
      [400, 'invalid_query'],
      [400, 'invalid_country'],
      [504, 'discovery_timeout'],
      [502, 'provider_rejected'],
      [502, 'discovery_unavailable'],
    ] as const) {
      refuse(status, code);
      const e = await failure(client().searchPodcastDirectory({ q: 'ab', provider: 'itunes' }));
      expect([e.status, apiErrorKind(e)]).toEqual([status, code]);
    }
  });

  it('rebuilds a result artwork URL from its id with the media token', () => {
    const rel = golden2c3.itunes.results[0].artwork_url;
    const url = new URL(client().discoveryArtworkUrl(rel)!);
    expect(url.origin + url.pathname).toBe('https://h/api/v1/podcasts/discovery/artwork');
    expect([...url.searchParams.entries()]).toEqual([
      ['id', '4745a0c5c9b5a0a81f9d9396ab9abcc27c981462c6fdcbb7ab8f117de612d0e6'],
      ['token', 'tok'],
    ]);
    expect(new ApiClient('https://h').discoveryArtworkUrl(rel)).toBe(
      'https://h/api/v1/podcasts/discovery/artwork?id=4745a0c5c9b5a0a81f9d9396ab9abcc27c981462c6fdcbb7ab8f117de612d0e6',
    );
    const id = 'a'.repeat(64);
    for (const bad of [
      null,
      undefined,
      '',
      `https://evil.example/api/v1/podcasts/discovery/artwork?id=${id}`,
      `/api/v1/podcasts/discovery/artwork?id=${'A'.repeat(64)}`,
      `/api/v1/podcasts/discovery/artwork?id=${id.slice(1)}`,
      `/api/v1/podcasts/discovery/artwork?id=${id}&x=1`,
      `/api/v1/libraries/1/cover?id=${id}`,
    ]) {
      expect(client().discoveryArtworkUrl(bad)).toBeNull();
    }
  });

  it('asks a result artwork again with GET, reading the refusal and its Retry-After', async () => {
    const url = client().discoveryArtworkUrl(golden2c3.itunes.results[0].artwork_url)!;
    const m = installAnswers(() => ({ status: 200, text: 'jpeg' }));
    // The image comes back as a data: URI, for the image to show without asking again.
    await expect(client().probeDiscoveryArtwork(url)).resolves.toBe(
      'data:image/jpeg;base64,anBlZw==',
    );
    expect(call(m).url.toString()).toBe(url);
    expect(call(m).init.method).toBe('GET');
    // The token rides in the URL, as the image's does.
    expect(headerValue(call(m).init, 'Authorization')).toBeUndefined();
    refuse(429, 'provider_rate_limited', { 'Retry-After': '9' });
    const e = await failure(client().probeDiscoveryArtwork(url));
    expect([e.status, apiErrorKind(e), e.retryAfterSeconds]).toEqual([
      429,
      'provider_rate_limited',
      9,
    ]);
  });

  it('follows by address with exactly {library_id, feed_url}, private only when asked', async () => {
    const m = installAnswers(() => ({
      status: 200,
      body: { state: 'following', show: podcastShow() },
    }));
    await expect(
      client().followPodcastByUrl(5, 'https://feeds.example.org/one.xml'),
    ).resolves.toEqual({
      state: 'following',
      show: podcastShow(),
    });
    expect(call(m).url.toString()).toBe('https://h/api/v1/podcasts/follow');
    expect(call(m).init.method).toBe('POST');
    expect(JSON.parse(call(m).init.body as string)).toEqual({
      library_id: 5,
      feed_url: 'https://feeds.example.org/one.xml',
    });
    await client().followPodcastByUrl(5, 'https://f/x', { private: false });
    expect(JSON.parse(call(m, 1).init.body as string)).toEqual({
      library_id: 5,
      feed_url: 'https://f/x',
    });
    await client().followPodcastByUrl(5, 'https://f/x', { private: true });
    expect(JSON.parse(call(m, 2).init.body as string)).toEqual({
      library_id: 5,
      feed_url: 'https://f/x',
      private: true,
    });
    // A directory result's name labels the request (v2.7.0); a blank one is not sent.
    await client().followPodcastByUrl(5, 'https://f/x', { title: ' The Show ' });
    expect(JSON.parse(call(m, 3).init.body as string)).toEqual({
      library_id: 5,
      feed_url: 'https://f/x',
      title: 'The Show',
    });
    await client().followPodcastByUrl(5, 'https://f/x', { title: '  ' });
    expect(JSON.parse(call(m, 4).init.body as string)).toEqual({
      library_id: 5,
      feed_url: 'https://f/x',
    });
  });

  it('dismisses a follow request with DELETE /podcasts/requests/{id}', async () => {
    const m = installAnswers(() => ({ status: 204 }));
    await expect(client().dismissPodcastRequest(81)).resolves.toBeUndefined();
    expect(call(m).url.toString()).toBe('https://h/api/v1/podcasts/requests/81');
    expect(call(m).init.method).toBe('DELETE');
    refuse(409, 'request_open');
    const e = await failure(client().dismissPodcastRequest(81));
    expect([e.status, e.code]).toEqual([409, 'request_open']);
    // The server's own 404: the request is gone, as dismissed. A proxy's 404 is not.
    refuse(404, 'request_not_found');
    await expect(client().dismissPodcastRequest(81)).resolves.toBeUndefined();
    // Any other 404 of the server's says nothing of the request.
    refuse(404, 'not_found');
    expect((await failure(client().dismissPodcastRequest(81))).status).toBe(404);
    installAnswers(() => ({ status: 404, body: 'Not Found' }));
    expect((await failure(client().dismissPodcastRequest(81))).status).toBe(404);
  });

  it('decodes a 202 subscribing and the follow-by-address refusals', async () => {
    const request = {
      id: 81,
      library_id: 5,
      state: 'queued',
      feed: 'https://feeds.example.org/...',
      private: false,
      show_path: null,
      error: null,
      created_at: '2026-10-20T08:00:00Z',
      updated_at: '2026-10-20T08:00:00Z',
    };
    installAnswers(() => ({ status: 202, body: { state: 'subscribing', request } }));
    await expect(client().followPodcastByUrl(5, 'https://f/x')).resolves.toEqual({
      state: 'subscribing',
      request,
    });
    for (const [status, code] of [
      [400, 'invalid_feed_url'],
      [409, 'privacy_conflict'],
      [409, 'bridge_unavailable'],
      [409, 'not_podcast_library'],
      [409, 'library_not_writable'],
      [429, 'too_many_requests'],
      [403, 'no_library_access'],
    ] as const) {
      refuse(status, code);
      const e = await failure(client().followPodcastByUrl(5, 'https://f/x'));
      expect([e.status, apiErrorKind(e)]).toEqual([status, code]);
    }
  });

  it('asks a show to check with exactly {library_id, path}', async () => {
    const m = installAnswers(() => ({
      status: 202,
      body: { request: { id: 9, state: 'queued' } },
    }));
    await expect(client().checkPodcast(5, 'Daily News')).resolves.toEqual({
      request: { id: 9, state: 'queued' },
    });
    expect(call(m).url.toString()).toBe('https://h/api/v1/podcasts/check');
    expect(JSON.parse(call(m).init.body as string)).toEqual({ library_id: 5, path: 'Daily News' });
    refuse(429, 'checked_recently');
    expect(apiErrorKind(await failure(client().checkPodcast(5, 'S')))).toBe('checked_recently');
    refuse(404, 'show_not_found');
    expect(apiErrorKind(await failure(client().checkPodcast(5, 'S')))).toBe('show_not_found');
  });

  it('uploads OPML as the raw body with text/x-opml and decodes the rows', async () => {
    const m = installAnswers(() => ({
      status: 200,
      text: goldenText('opml/duplicates-private-expected.json'),
    }));
    const bytes = goldenBytes('opml/queue-cap.opml');
    await expect(client().importOpml(7, bytes)).resolves.toEqual(golden2c3.importRows);
    const { url, init } = call(m);
    expect(url.toString()).toBe('https://h/api/v1/podcasts/opml/import?library_id=7');
    expect(init.method).toBe('POST');
    expect(init.body).toBe(bytes);
    expect(headerValue(init, 'Content-Type')).toBe('text/x-opml');
    expect(headerValue(init, 'Authorization')).toBe('Bearer tok');
    expect(headerValue(init, 'Content-Encoding')).toBeUndefined();
    // A Blob (the web picker's File) goes as it is too, whatever type it carries.
    const blob = new Blob(['<opml/>'], { type: 'application/octet-stream' });
    await client().importOpml(7, blob);
    expect(call(m, 1).init.body).toBe(blob);
    expect(headerValue(call(m, 1).init, 'Content-Type')).toBe('text/x-opml');
  });

  it('keeps a recently failed row (server v2.4.0) as the server sent it', async () => {
    const row = {
      outline_index: 2,
      status: 'error',
      feed: 'https://dead.example/...',
      private: false,
      path: null,
      request_id: 41,
      duplicate_of: null,
      error: { code: 'recently_failed', message: 'This feed could not be followed recently.' },
    };
    installAnswers(() => ({ status: 200, body: { library_id: 7, rows: [row] } }));
    await expect(client().importOpml(7, new Uint8Array([1]))).resolves.toEqual({
      library_id: 7,
      rows: [row],
    });
  });

  it("gives an OPML upload past the server's 5 minute import bound before it times out", async () => {
    jest.useFakeTimers();
    try {
      globalThis.fetch = jest.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
            );
          }),
      ) as unknown as typeof globalThis.fetch;
      expect(OPML_IMPORT_TIMEOUT_MS).toBeGreaterThan(5 * 60_000);
      const p = failure(client().importOpml(7, new Uint8Array([1])));
      jest.advanceTimersByTime(OPML_IMPORT_TIMEOUT_MS - 1_000);
      let settled = false;
      void p.then(() => (settled = true));
      await Promise.resolve();
      expect(settled).toBe(false);
      jest.advanceTimersByTime(1_000);
      expect(await p).toMatchObject({ name: 'TimeoutError', timeoutMs: OPML_IMPORT_TIMEOUT_MS });
    } finally {
      jest.useRealTimers();
    }
  });

  it('tells the import refusals apart, with Retry-After', async () => {
    const invalid = goldenError('invalid_opml');
    installAnswers(() => ({ status: invalid.http_status, body: invalid.body }));
    const e400 = await failure(client().importOpml(7, new Uint8Array()));
    expect([e400.status, apiErrorKind(e400)]).toEqual([400, 'invalid_opml']);
    for (const [status, code] of [
      [413, 'opml_limit'],
      [415, 'unsupported_opml_type'],
      [404, 'module_off'],
      [409, 'not_podcast_library'],
    ] as const) {
      refuse(status, code);
      const e = await failure(client().importOpml(7, new Uint8Array()));
      expect([e.status, apiErrorKind(e)]).toEqual([status, code]);
    }
    refuse(429, 'opml_rate_limited', { 'Retry-After': '29' });
    const limited = await failure(client().importOpml(7, new Uint8Array()));
    expect([apiErrorKind(limited), limited.retryAfterSeconds]).toEqual(['opml_rate_limited', 29]);
    refuse(503, 'opml_busy', { 'Retry-After': '1' });
    const busy = await failure(client().importOpml(7, new Uint8Array()));
    expect([apiErrorKind(busy), busy.retryAfterSeconds]).toEqual(['opml_busy', 1]);
  });

  it('exports with the Authorization header and reads the X-OPML counts in any case', async () => {
    // Go writes the canonical `X-Opml-*` spelling; `Headers.get` matches any case.
    const canonical = Object.fromEntries(
      Object.entries(golden2c3.exportHeaders).map(([k, v]) => [
        k.replace(/^X-OPML-/, 'X-Opml-'),
        v,
      ]),
    );
    const m = installAnswers(() => ({
      status: 200,
      text: goldenText('opml/export-expected.opml'),
      headers: canonical,
    }));
    await expect(client().exportOpml()).resolves.toEqual({
      text: goldenText('opml/export-expected.opml'),
      exported: 1,
      omittedPrivate: 1,
      omittedUnavailable: 1,
    });
    const { url, init } = call(m);
    expect(url.toString()).toBe('https://h/api/v1/podcasts/opml/export');
    expect(url.searchParams.has('token')).toBe(false);
    expect(init.method).toBe('GET');
    expect(headerValue(init, 'Authorization')).toBe('Bearer tok');
  });

  it('reads missing or odd export counts as null', async () => {
    installAnswers(() => ({
      status: 200,
      text: '<opml/>',
      headers: { 'X-OPML-Exported': 'lots', 'X-OPML-Omitted-Private': '-1' },
    }));
    await expect(client().exportOpml()).resolves.toEqual({
      text: '<opml/>',
      exported: null,
      omittedPrivate: null,
      omittedUnavailable: null,
    });
  });

  it('tells the export refusals apart', async () => {
    refuse(413, 'opml_export_limit');
    expect(apiErrorKind(await failure(client().exportOpml()))).toBe('opml_export_limit');
    refuse(429, 'opml_rate_limited', { 'Retry-After': '10' });
    const limited = await failure(client().exportOpml());
    expect([apiErrorKind(limited), limited.retryAfterSeconds]).toEqual(['opml_rate_limited', 10]);
    refuse(403, 'demo_account');
    expect(apiErrorKind(await failure(client().exportOpml()))).toBe('demo_account');
  });
});

/** A 200 whose body the test feeds, failing when the request is aborted, as a real
 * download's body does; `announced` is its Content-Length. */
function installDownload(announced?: number) {
  let feed!: ReadableStreamDefaultController<Uint8Array>;
  globalThis.fetch = jest.fn((_input: RequestInfo | URL, init?: RequestInit) => {
    const body = new ReadableStream<Uint8Array>({ start: (c) => void (feed = c) });
    init?.signal?.addEventListener('abort', () =>
      feed.error(Object.assign(new Error('aborted'), { name: 'AbortError' })),
    );
    const headers = new Headers(
      announced === undefined ? {} : { 'Content-Length': String(announced) },
    );
    return Promise.resolve({ ok: true, status: 200, headers, body } as unknown as Response);
  }) as unknown as typeof globalThis.fetch;
  return {
    piece: (...bytes: number[]) => feed.enqueue(new Uint8Array(bytes)),
    text: (text: string) => feed.enqueue(new TextEncoder().encode(text)),
    end: () => feed.close(),
  };
}

describe('reading (capability ebooks, Bridge Phase 3b)', () => {
  const client = () => new ApiClient('https://h', 'tok');
  const call = (m: jest.Mock) => {
    const [input, init] = m.mock.calls[0] as [string, RequestInit];
    return { url: new URL(input), init };
  };

  it('fetches the ebook bytes by the BOOK path, with the Authorization header and no token in the URL', async () => {
    const bytes = new Uint8Array([0x50, 0x4b, 3, 4]).buffer;
    const m = jest.fn(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        arrayBuffer: () => Promise.resolve(bytes),
        text: () => Promise.resolve(''),
      } as unknown as Response),
    );
    globalThis.fetch = m as unknown as typeof globalThis.fetch;
    await expect(client().ebook(1, 'Author/Book')).resolves.toBe(bytes);
    const { url, init } = call(m);
    expect(url.pathname).toBe('/api/v1/libraries/1/ebook');
    expect(url.searchParams.get('path')).toBe('Author/Book');
    expect(url.searchParams.has('token')).toBe(false);
    expect(init.method).toBe('GET');
    expect(headerValue(init, 'Authorization')).toBe('Bearer tok');
  });

  it('names the ebook request for a download it does not make: the credential in a header, never the URL', () => {
    const { url, headers } = client().ebookRequest(1, 'Author/Book');
    const parsed = new URL(url);
    expect(parsed.pathname).toBe('/api/v1/libraries/1/ebook');
    expect(parsed.searchParams.get('path')).toBe('Author/Book');
    expect(parsed.searchParams.has('token')).toBe(false);
    expect(headers.Authorization).toBe('Bearer tok');
  });

  it('throws the server refusal for an ebook it does not serve', async () => {
    installFetch(() => ({ status: 404, body: { error: 'no ebook' } }));
    await expect(client().ebook(1, 'Author/Book')).rejects.toMatchObject({ status: 404 });
  });

  it('lets a slow ebook download run past the timeout while it keeps arriving', async () => {
    jest.useFakeTimers();
    try {
      const download = installDownload(3);
      const book = client().ebook(1, 'Author/Book');
      for (const byte of [1, 2, 3]) {
        await jest.advanceTimersByTimeAsync(100_000);
        download.piece(byte);
      }
      download.end();
      expect([...new Uint8Array(await book)]).toEqual([1, 2, 3]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('reads the whole ebook, whatever size the server announced', async () => {
    for (const announced of [undefined, 2, 5]) {
      const download = installDownload(announced);
      const book = client().ebook(1, 'Author/Book');
      download.piece(1, 2);
      download.piece(3);
      download.end();
      const bytes = await book;
      expect([...new Uint8Array(bytes)]).toEqual([1, 2, 3]);
      expect(bytes.byteLength).toBe(3);
    }
  });

  it('fails an ebook download that stalls as a timeout', async () => {
    jest.useFakeTimers();
    try {
      const download = installDownload();
      const book = client()
        .ebook(1, 'Author/Book')
        .catch((e: unknown) => e);
      await jest.advanceTimersByTimeAsync(100_000);
      download.piece(1);
      await jest.advanceTimersByTimeAsync(120_000);
      expect(await book).toMatchObject({ name: 'TimeoutError', timeoutMs: 120_000 });
    } finally {
      jest.useRealTimers();
    }
  });

  it('reads the place, null when there is none', async () => {
    const row = {
      library_id: 1,
      path: 'Author/Book',
      cfi: 'epubcfi(/6/4!/4/2/1:0)',
      progression: 0.42,
      version: 3,
      device_id: 'd1',
      device_name: 'Pixel 8',
      updated_at: '2026-10-25T10:00:00Z',
    };
    const m = installFetch(() => ({ status: 200, body: { reading_progress: row } }));
    await expect(client().readingProgress(1, 'Author/Book')).resolves.toEqual(row);
    const { url } = call(m);
    expect(url.pathname).toBe('/api/v1/libraries/1/reading-progress');
    expect(url.searchParams.get('path')).toBe('Author/Book');
    installFetch(() => ({ status: 200, body: { reading_progress: null } }));
    await expect(client().readingProgress(1, 'Author/Book')).resolves.toBeNull();
  });

  it('saves the place with its base_version and returns the kept row and other_place', async () => {
    const answer = {
      reading_progress: {
        library_id: 1,
        path: 'Author/Book',
        cfi: 'epubcfi(/6/10!/4/2/1:0)',
        progression: 0.6,
        version: 7,
        device_id: 'other',
        device_name: 'Pixel 8',
        updated_at: '2026-10-25T10:00:00Z',
      },
      other_place: {
        cfi: 'epubcfi(/6/4!/4/2/1:0)',
        progression: 0.3,
        device_id: 'me',
        device_name: '',
        updated_at: '2026-10-25T11:00:00Z',
      },
    };
    const m = installFetch(() => ({ status: 200, body: answer }));
    const input = {
      cfi: 'epubcfi(/6/4!/4/2/1:0)',
      progression: 0.3,
      device_id: 'me',
      updated_at: '2026-10-25T11:00:00Z',
      base_version: 5,
    };
    await expect(client().saveReadingProgress(1, 'Author/Book', input)).resolves.toEqual(answer);
    const { url, init } = call(m);
    expect(init.method).toBe('PUT');
    expect(url.pathname).toBe('/api/v1/libraries/1/reading-progress');
    expect(url.searchParams.get('path')).toBe('Author/Book');
    expect(JSON.parse(String(init.body))).toEqual(input);
  });
});

describe('listening sync (capability listening_sync, Sync v2)', () => {
  const client = () => new ApiClient('https://h', 'tok');
  const call = (m: jest.Mock) => {
    const [input, init] = m.mock.calls[0] as [string, RequestInit];
    return { url: new URL(input), init };
  };
  const body = {
    device_id: 'lq3x9-ab12cd34',
    sent_at: '2026-10-25T07:41:03.120Z',
    events: [
      {
        id: '8c1e0f6a',
        kind: 'listen' as const,
        library_id: 3,
        path: 'Author/Book',
        from_pos: 14400,
        to_pos: 16800,
        from_file: 'Author/Book/04.mp3',
        from_file_pos: 812.4,
        to_file: 'Author/Book/05.mp3',
        to_file_pos: 1203.9,
        duration: 61200,
        playback_speed: 1.2,
        started_at: '2026-10-25T07:00:12.000Z',
        ended_at: '2026-10-25T07:33:30.000Z',
        start: 'resume' as const,
        base_version: 41,
      },
      {
        id: '9d20',
        kind: 'finish' as const,
        library_id: 3,
        path: 'Author/Book',
        at: '2026-10-25T07:33:30.000Z',
        base_version: 41,
      },
    ],
  };

  it('posts the batch as it is and returns the results and the touched rows', async () => {
    const answer = {
      server_time: '2026-10-25T07:41:03.480Z',
      results: [
        {
          id: '8c1e0f6a',
          status: 'diverged',
          kept: 'stored',
          other_place: {
            position: 16800,
            device_id: 'lq3x9-ab12cd34',
            device_name: "Chris's Watch",
            updated_at: '2026-10-25T07:33:30.000Z',
          },
        },
        { id: '9d20', status: 'rejected', reason: 'duration_mismatch' },
      ],
      progress: [
        {
          library_id: 3,
          path: 'Author/Book',
          position: 18000,
          duration: 61200,
          finished: false,
          playback_speed: 1,
          version: 42,
          device_id: 'other',
          device_name: 'Pixel 8',
          updated_at: '2026-10-25T07:40:00.000Z',
          other_place: {
            position: 16800,
            device_id: 'lq3x9-ab12cd34',
            device_name: "Chris's Watch",
            updated_at: '2026-10-25T07:33:30.000Z',
          },
        },
      ],
    };
    const m = installFetch(() => ({ status: 200, body: answer }));
    await expect(client().syncListening(body)).resolves.toEqual(answer);
    const { url, init } = call(m);
    expect(init.method).toBe('POST');
    expect(url.pathname).toBe('/api/v1/me/listening/sync');
    expect(url.search).toBe('');
    expect(JSON.parse(String(init.body))).toEqual(body);
    expect(init.keepalive).toBeUndefined();
  });

  it('sends keepalive when asked (the web page going)', async () => {
    const m = installFetch(() => ({
      status: 200,
      body: { server_time: '2026-10-25T07:41:03.480Z', results: [], progress: [] },
    }));
    await client().syncListening({ ...body, events: [] }, { keepalive: true });
    expect(call(m).init.keepalive).toBe(true);
  });

  it('rejects with the status on a server without the route (rolled back)', async () => {
    installFetch(() => ({ status: 404, body: { error: 'not found' } }));
    await expect(client().syncListening(body)).rejects.toMatchObject({
      name: 'ApiError',
      status: 404,
    });
  });

  it('carries the batch error code (too_many_events)', async () => {
    installFetch(() => ({
      status: 400,
      body: { error: 'too many events', code: 'too_many_events' },
    }));
    await expect(client().syncListening(body)).rejects.toMatchObject({
      status: 400,
      code: 'too_many_events',
    });
  });
});

describe('read-along (capability readalong, Bridge Phase 3c)', () => {
  const client = () => new ApiClient('https://h', 'tok');
  const map = {
    format: 'audiosilo-readalong/v1',
    ebook: { file: 'Book.epub', sha256: 'a'.repeat(64) },
    audio: { duration: 100, files: [{ path: 'Book.m4b', duration: 100 }] },
    granularity: 'sentence',
    generator: { name: 'audiosilo-bridge', version: '0.5.0' },
    generated_at: '2026-11-02T10:11:12Z',
    coverage: { text: 0.99, audio: 0.95 },
    sections: [
      {
        href: 'Text/ch01.xhtml',
        spans: [
          { cfi: 'epubcfi(/6/4!/4/2,/1:0,/1:10)', start: 1, end: 2 },
          { cfi: 'not a cfi', start: 3, end: 4 },
        ],
        gaps: [{ cfi: 'epubcfi(/6/4!/4/4)', chars: 12 }],
      },
    ],
    audio_gaps: [{ start: 0, end: 1 }],
  };

  it('fetches the map by the BOOK path with the Authorization header and no token, checked span by span', async () => {
    const m = installFetch(() => ({ status: 200, body: map }));
    const got = await client().readalong(1, 'Author/Book');
    const [input, init] = m.mock.calls[0] as [string, RequestInit];
    const url = new URL(input);
    expect(url.pathname).toBe('/api/v1/libraries/1/readalong');
    expect(url.searchParams.get('path')).toBe('Author/Book');
    expect(url.searchParams.has('token')).toBe(false);
    expect(init.method).toBe('GET');
    expect(headerValue(init, 'Authorization')).toBe('Bearer tok');
    expect(got.sections).toEqual([
      {
        href: 'Text/ch01.xhtml',
        spans: [{ cfi: 'epubcfi(/6/4!/4/2,/1:0,/1:10)', start: 1, end: 2 }],
      },
    ]);
    expect(got.dropped).toBe(1);
    expect(got.coverage).toEqual({ text: 0.99, audio: 0.95 });
    expect(got.generated_at).toBe('2026-11-02T10:11:12Z');
  });

  it("names the server's refusals by their codes", async () => {
    installFetch(() => ({ status: 404, body: { error: 'none', code: 'no_readalong' } }));
    const none = await client()
      .readalong(1, 'Author/Book')
      .catch((e: unknown) => e);
    expect(none).toMatchObject({ status: 404, code: 'no_readalong' });
    expect(apiErrorKind(none)).toBe('no_readalong');
    installFetch(() => ({
      status: 409,
      body: { error: 'stale', code: 'readalong_stale', reason: 'ebook_changed' },
    }));
    const stale = await client()
      .readalong(1, 'Author/Book')
      .catch((e: unknown) => e);
    expect(apiErrorKind(stale)).toBe('readalong_stale');
  });

  describe('on the web, where the answer streams (fe#193)', () => {
    const was = Platform.OS;
    // Made before the switch: a web client reads the page's origin, which jest has none of.
    let api!: ApiClient;
    beforeEach(() => {
      api = client();
      Platform.OS = 'web';
      jest.useFakeTimers();
    });
    afterEach(() => {
      jest.useRealTimers();
      Platform.OS = was;
    });

    it('lets a long map on a slow link run past the timeout while it keeps arriving', async () => {
      const download = installDownload();
      const got = api.readalong(1, 'Author/Book');
      const text = JSON.stringify(map);
      const third = Math.ceil(text.length / 3);
      for (let i = 0; i < 3; i++) {
        await jest.advanceTimersByTimeAsync(50_000);
        download.text(text.slice(i * third, (i + 1) * third));
      }
      download.end();
      expect((await got).generated_at).toBe('2026-11-02T10:11:12Z');
    });

    it('fails a map that stalls as a timeout', async () => {
      const download = installDownload();
      const got = api.readalong(1, 'Author/Book').catch((e: unknown) => e);
      download.text('{"format":');
      await jest.advanceTimersByTimeAsync(60_000);
      expect(await got).toMatchObject({ name: 'TimeoutError', timeoutMs: 60_000 });
    });
  });

  it('gives a whole answer that cannot stream (the app) three minutes', async () => {
    jest.useFakeTimers();
    try {
      installHangingFetch();
      const got = client()
        .readalong(1, 'Author/Book')
        .catch((e: unknown) => e);
      await jest.advanceTimersByTimeAsync(179_000);
      await jest.advanceTimersByTimeAsync(1_000);
      expect(await got).toMatchObject({ name: 'TimeoutError', timeoutMs: 180_000 });
    } finally {
      jest.useRealTimers();
    }
  });

  it('rejects an answer that is no read-along map', async () => {
    installFetch(() => ({ status: 200, body: { format: 'something/else', sections: [] } }));
    await expect(client().readalong(1, 'Author/Book')).rejects.toBeInstanceOf(ReadalongMapError);
    // Nor is an answer that is no JSON at all.
    globalThis.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      text: () => Promise.resolve('<html>'),
    })) as unknown as typeof globalThis.fetch;
    await expect(client().readalong(1, 'Author/Book')).rejects.toBeInstanceOf(ReadalongMapError);
  });

  it('asks the Bridge estimate of the readalong.align kind; its refusals have codes', async () => {
    const m = installFetch(() => ({
      status: 200,
      body: {
        kind: 'readalong.align',
        asr_hours: 2,
        figures: true,
        writable: true,
        ebook: { path: 'Author/Book/Book.epub', size: 10 },
        readalong: null,
      },
    }));
    const got = await client().readalongEstimate(1, 'Author/Book');
    const url = new URL((m.mock.calls[0] as [string])[0]);
    expect(url.pathname).toBe('/api/v1/admin/bridge/estimate');
    expect(url.searchParams.get('kind')).toBe('readalong.align');
    expect(url.searchParams.get('library_id')).toBe('1');
    expect(url.searchParams.get('path')).toBe('Author/Book');
    expect(got.asr_hours).toBe(2);
    for (const code of ['readalong_open', 'generate_open', 'no_ebook']) {
      installFetch(() => ({ status: 409, body: { error: 'refused', code } }));
      const e = await client()
        .queueBridgeJob({ kind: 'readalong.align', library_id: 1, path: 'Author/Book', params: {} })
        .catch((x: unknown) => x);
      expect(apiErrorKind(e)).toBe(code);
    }
  });
});

describe('ApiClient Add from LibriVox (LibriVox L6, admin)', () => {
  const c = () => new ApiClient('https://h', 'tok');
  // The server's answers (audiosilo-server internal/api/handlers_librivox.go).
  const hit = {
    work_id: 'johnny-crows-garden',
    title: "Johnny Crow's Garden",
    authors: [{ id: 'l-leslie-brooke', name: 'L. Leslie Brooke' }],
    language: 'en',
    release_date: '',
  };
  const work = {
    work: {
      id: 'johnny-crows-garden',
      title: "Johnny Crow's Garden",
      authors: [{ id: 'l-leslie-brooke', name: 'L. Leslie Brooke' }],
      language: 'en',
    },
    recordings: [
      {
        recording_id: 'johnny-crows-garden-librivox-192',
        librivox_id: 192,
        narrators: [{ id: 'kara', name: 'Kara Shallenberg' }],
        runtime_min: 12,
        chapter_count: 3,
        cover_url: 'https://archive.org/download/x/cover.jpg',
        url: 'https://librivox.org/johnny-crows-garden/',
        in_library: [{ library_id: 3, path: "L. Leslie Brooke/Johnny Crow's Garden" }],
        job: { id: 41, state: 'running' },
      },
    ],
  };
  const job = {
    id: 41,
    kind: 'librivox.fetch',
    library_id: 3,
    path: null,
    params: { librivox_id: 192, work_id: 'johnny-crows-garden', recording_id: 'r', library_id: 3 },
    state: 'queued',
    progress: null,
    result: null,
    error: '',
    requested_by: { id: 1, username: 'admin' },
    priority: 0,
    attempts: 0,
    lease_until: null,
    cancel_requested: false,
    created_at: '2026-11-13T09:00:00Z',
    updated_at: '2026-11-13T09:00:00Z',
    claimed_at: null,
    finished_at: null,
  };

  it('reads the managed modules with GET /admin/modules, none for a null list', async () => {
    const podcasts = {
      id: 'podcasts',
      enabled: true,
      active: false,
      requires_bridge: 'podcast',
      bridge_state: 'offline',
    };
    const fetchMock = installFetch(() => ({ status: 200, body: { modules: [podcasts] } }));
    await expect(c().adminModules()).resolves.toEqual({ modules: [podcasts] });
    expect(sent(fetchMock)).toMatchObject({
      url: 'https://h/api/v1/admin/modules',
      method: 'GET',
    });
    installFetch(() => ({ status: 200, body: { modules: null } }));
    await expect(c().adminModules()).resolves.toEqual({ modules: [] });
  });

  it('searches with GET /admin/librivox/search?q= (no lang or limit)', async () => {
    const fetchMock = installFetch(() => ({ status: 200, body: { results: [hit] } }));
    await expect(c().librivoxSearch("Johnny Crow's")).resolves.toEqual({ results: [hit] });
    expect(sent(fetchMock)).toMatchObject({
      url: 'https://h/api/v1/admin/librivox/search?q=Johnny+Crow%27s',
      method: 'GET',
    });
  });

  it('reads a search without results as none', async () => {
    installFetch(() => ({ status: 200, body: { results: null } }));
    await expect(c().librivoxSearch('x')).resolves.toEqual({ results: [] });
  });

  it("reads a work's recordings with GET /admin/librivox/work?id=", async () => {
    const fetchMock = installFetch(() => ({ status: 200, body: work }));
    await expect(c().librivoxWork('johnny-crows-garden')).resolves.toEqual(work);
    expect(sent(fetchMock)).toMatchObject({
      url: 'https://h/api/v1/admin/librivox/work?id=johnny-crows-garden',
      method: 'GET',
    });
  });

  it('adds with POST /admin/librivox/fetch {library_id, librivox_id}, answering the job', async () => {
    const fetchMock = installFetch(() => ({ status: 202, body: { job } }));
    await expect(c().librivoxFetch(3, 192)).resolves.toEqual({ job });
    expect(sent(fetchMock)).toEqual({
      url: 'https://h/api/v1/admin/librivox/fetch',
      method: 'POST',
      body: { library_id: 3, librivox_id: 192 },
      contentType: 'application/json',
    });
  });

  it.each([
    [409, 'in_library', { library_id: 3, path: 'A/B' }],
    [409, 'kind_unavailable', {}],
    [409, 'not_book_library', {}],
    [409, 'library_not_writable', {}],
    [404, 'metadata_off', {}],
  ])('reads a %i %s refusal by its code', async (status, code, extra) => {
    installFetch(() => ({ status, body: { error: 'English', code, ...extra } }));
    const e = await c()
      .librivoxFetch(3, 192)
      .catch((err: unknown) => err);
    expect(e).toMatchObject({ name: 'ApiError', status, code });
    expect(apiErrorKind(e)).toBe(code);
  });

  it('reads a search refused while metadata is off by its code', async () => {
    installFetch(() => ({ status: 404, body: { error: 'off', code: 'metadata_off' } }));
    const e = await c()
      .librivoxSearch('crow')
      .catch((err: unknown) => err);
    expect(apiErrorKind(e)).toBe('metadata_off');
  });

  it('reads a project the metadata does not know, and a missing library, as not found', async () => {
    installFetch(() => ({ status: 404, body: { error: 'no such project', code: 'not_found' } }));
    expect(
      apiErrorKind(
        await c()
          .librivoxFetch(3, 9)
          .catch((e: unknown) => e),
      ),
    ).toBe('not_found');
    installFetch(() => ({ status: 404, body: { error: 'library not found' } }));
    expect(
      apiErrorKind(
        await c()
          .librivoxFetch(99, 9)
          .catch((e: unknown) => e),
      ),
    ).toBe('not_found');
  });

  it('follows a job with GET /admin/bridge/jobs/{id}', async () => {
    const fetchMock = installFetch(() => ({ status: 200, body: job }));
    await expect(c().bridgeJob(41)).resolves.toEqual(job);
    expect(sent(fetchMock)).toMatchObject({
      url: 'https://h/api/v1/admin/bridge/jobs/41',
      method: 'GET',
    });
  });
});

// --- Proxy headers (fe#167) ---------------------------------------------------------
// A connection behind an auth proxy sends its custom headers on every request it makes to
// the one origin they were entered for, and on no request to another; on the web only
// same-origin.

describe('proxy headers', () => {
  const realOS = Platform.OS;
  const realLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const SET = {
    origin: 'https://away.example',
    headers: [
      { name: 'CF-Access-Client-Id', value: 'id.access' },
      { name: 'CF-Access-Client-Secret', value: 'proxy-secret' },
    ],
  };
  const PROXY = { 'CF-Access-Client-Id': 'id.access', 'CF-Access-Client-Secret': 'proxy-secret' };

  function setPlatform(os: string) {
    (Platform as { OS: string }).OS = os;
  }
  function setPageOrigin(origin: string | undefined) {
    Object.defineProperty(globalThis, 'location', {
      value: origin === undefined ? undefined : { origin },
      configurable: true,
      writable: true,
    });
  }
  afterEach(() => {
    setPlatform(realOS);
    if (realLocation) Object.defineProperty(globalThis, 'location', realLocation);
    else delete (globalThis as { location?: unknown }).location;
  });

  const client = (base: string, token: string | null = 'tok') =>
    new ApiClient(base, token, undefined, undefined, undefined, SET);

  it('sends them on every request to their origin, beside the token and identity', async () => {
    setPlatform('ios');
    const fetchMock = installFetch(() => ({ status: 200, body: {} }));
    await client('https://away.example').serverInfo();
    await client('https://away.example', null).exchange('pt', 'Phone');
    for (const call of fetchMock.mock.calls) {
      const init = call[1] as RequestInit;
      expect(headerValue(init, 'CF-Access-Client-Id')).toBe('id.access');
      expect(headerValue(init, 'CF-Access-Client-Secret')).toBe('proxy-secret');
    }
    const first = fetchMock.mock.calls[0][1] as RequestInit;
    expect(headerValue(first, 'Authorization')).toBe('Bearer tok');
    expect(headerValue(first, 'X-AudioSilo-Client')).toMatch(/^AudioSilo\//);
  });

  it('sends none from a client on any other address (home, an http fallback, another port)', async () => {
    setPlatform('android');
    for (const base of [
      'http://192.168.1.5:8080',
      'http://away.example',
      'https://away.example:8443',
    ]) {
      const fetchMock = installFetch(() => ({ status: 200, body: {} }));
      const c = client(base);
      await c.serverInfo();
      const init = fetchMock.mock.calls[0][1] as RequestInit;
      expect(headerValue(init, 'CF-Access-Client-Id')).toBeUndefined();
      expect(c.authHeaders()).toEqual({ Authorization: 'Bearer tok' });
    }
  });

  it('carries them on the hand-built requests too (the ebook, OPML, episode trigger)', async () => {
    setPlatform('ios');
    const c = client('https://away.example');
    expect(c.ebookRequest(1, 'B/book.epub').headers).toMatchObject(PROXY);
    const fetchMock = installFetch(() => ({ status: 200, body: {} }));
    await c.prepareEpisodeStream(1, 'Show/ep.mp3');
    expect(fetchMock.mock.calls[0][1].headers).toMatchObject({ ...PROXY, Range: 'bytes=0-0' });
  });

  it('hands them to the media layers with the token, and alone for a URL on their origin', () => {
    setPlatform('ios');
    const c = client('https://away.example');
    expect(c.authHeaders()).toEqual({ ...PROXY, Authorization: 'Bearer tok' });
    expect(c.proxyHeadersFor(c.coverUrl(1, 'B'))).toEqual(PROXY);
    expect(c.proxyHeadersFor(c.streamUrl(1, 'B/1.mp3'))).toEqual(PROXY);
    expect(c.proxyHeadersFor('https://meta.audiosilo.app/cover.jpg')).toBeUndefined();
    expect(c.proxyHeadersFor('http://away.example/api/v1/cover')).toBeUndefined();
    // The URLs never carry them.
    expect(c.coverUrl(1, 'B')).not.toMatch(/proxy-secret|id\.access/);
  });

  it('on the web, only same-origin with the page (cross-origin would need the server CORS)', async () => {
    setPlatform('web');
    setPageOrigin('https://away.example');
    const same = installFetch(() => ({ status: 200, body: {} }));
    await client('https://away.example').serverInfo();
    expect(headerValue(same.mock.calls[0][1] as RequestInit, 'CF-Access-Client-Secret')).toBe(
      'proxy-secret',
    );

    setPageOrigin('http://localhost:8081');
    const cross = installFetch(() => ({ status: 200, body: {} }));
    const c = client('https://away.example');
    await c.serverInfo();
    expect(headerValue(cross.mock.calls[0][1] as RequestInit, 'CF-Access-Client-Secret')).toBe(
      undefined,
    );
    expect(c.proxyHeadersFor(c.coverUrl(1, 'B'))).toBeUndefined();
  });

  it('a client built without them sends none (the cast client, a bare probe)', async () => {
    setPlatform('ios');
    const fetchMock = installFetch(() => ({ status: 200, body: {} }));
    const c = new ApiClient('https://away.example', 'cast-token');
    await c.serverInfo();
    expect(headerValue(fetchMock.mock.calls[0][1] as RequestInit, 'CF-Access-Client-Id')).toBe(
      undefined,
    );
    expect(c.proxyHeadersFor(c.coverUrl(1, 'B'))).toBeUndefined();
  });
});

// A busy server's own 503 says busy; a gateway's 502 / 504 is away, and an episode still on
// its way (its own coded 503) is neither.
describe('isServerBusyError', () => {
  it('is a 503 of the server, not a gateway nor an episode being fetched', () => {
    expect(isServerBusyError(new ApiError(503, 'busy'))).toBe(true);
    expect(isServerBusyError(new ApiError(502, 'bad gateway'))).toBe(false);
    expect(isServerBusyError(new ApiError(504, 'gateway timeout'))).toBe(false);
    expect(isServerBusyError(new NetworkError('offline'))).toBe(false);
    const fetching = new PodcastFetchPendingError('fetching', 'podcast_fetching', {} as never, 2);
    expect(isServerBusyError(fetching)).toBe(false);
  });
});

// WS-401-MARK: the server marks every 401 of its own (`X-AudioSilo-Unauthorized`, the body's
// code or `unauthorized`). The mark decides first, then a body exactly the server's (a server
// before the mark, CROSS-REPO §15); else a 401 is an auth proxy's when the request carried
// proxy headers there, and otherwise the body decides as before (fe#295).
describe("the server's 401 mark (WS-401-MARK)", () => {
  const realOS = Platform.OS;
  afterEach(() => {
    (Platform as { OS: string }).OS = realOS;
  });
  const SET = {
    origin: 'https://away.example',
    headers: [{ name: 'CF-Access-Client-Id', value: 'id.access' }],
  };

  function answer401(text: string, mark?: string) {
    installFetch(() => ({
      status: 401,
      text,
      headers: mark === undefined ? undefined : { [UNAUTHORIZED_HEADER]: mark },
    }));
  }
  const serverBody = JSON.stringify({ error: 'invalid or expired token' });

  /** A client on `base` with the proxy set (on away.example) and the three callbacks. */
  function client(base: string) {
    (Platform as { OS: string }).OS = 'ios';
    const onAuthError = jest.fn();
    const heard: (ProxyRefusalStatus | false)[] = [];
    const c = new ApiClient(base, 'tok', undefined, onAuthError, undefined, SET, (r) =>
      heard.push(r),
    );
    return { c, onAuthError, heard };
  }

  it("reads a marked 401 as the server's, behind a proxy too, with the mark's code", async () => {
    // The proxy rewrote the server's body into a page: the mark still names the server and
    // its code.
    answer401('<html>Unauthorized</html>', 'invite_used');
    const { c, onAuthError, heard } = client('https://away.example');
    const e = await c.me().catch((err: unknown) => err);
    expect(e).toMatchObject({
      status: 401,
      code: 'invite_used',
      fromProxy: false,
      fromServer: true,
    });
    expect(isSignedOutError(e)).toBe(true);
    expect(isProxyRefusal(e)).toBe(false);
    expect(onAuthError).toHaveBeenCalledTimes(1);
    expect(heard).toEqual([]);
  });

  it("keeps the body's code over the mark, and no code for the plain mark", async () => {
    answer401(JSON.stringify({ error: 'nope', code: 'oidc_no_sign_in' }), 'oidc_no_sign_in');
    const { c } = client('https://away.example');
    await expect(c.me()).rejects.toMatchObject({ code: 'oidc_no_sign_in', fromProxy: false });
    answer401(serverBody, 'unauthorized');
    const e = await c.me().catch((err: unknown) => err);
    expect(e).toMatchObject({ status: 401, fromProxy: false });
    expect((e as ApiError).code).toBeUndefined();
  });

  it('reads a wrong current password as no sign-out, by the body or by the mark alone', async () => {
    // The session token was taken: only the typed password was wrong, so the connection
    // stays signed in and the form asks again. The server's own answer all the same.
    answer401(
      JSON.stringify({
        error: 'current password is incorrect',
        code: 'current_password_incorrect',
      }),
      'current_password_incorrect',
    );
    const { c, onAuthError, heard } = client('https://away.example');
    const e = await c.setPassword('newpass12', 'wrong').catch((err: unknown) => err);
    expect(e).toMatchObject({
      status: 401,
      code: 'current_password_incorrect',
      fromProxy: false,
      fromServer: true,
    });
    expect(isSignedOutError(e)).toBe(false);
    expect(isProxyRefusal(e)).toBe(false);
    expect(isRefusedForGood(e)).toBe(true);
    // A proxy rewrote the body into a page: the mark still names the code.
    answer401('<html>Unauthorized</html>', 'current_password_incorrect');
    const marked = await c.setPassword('newpass12', 'wrong').catch((err: unknown) => err);
    expect(marked).toMatchObject({ status: 401, code: 'current_password_incorrect' });
    expect(isSignedOutError(marked)).toBe(false);
    // A server before the mark, behind the proxy: its exact body.
    answer401(
      JSON.stringify({
        error: 'current password is incorrect',
        code: 'current_password_incorrect',
      }),
    );
    const older = await c.setPassword('newpass12', 'wrong').catch((err: unknown) => err);
    expect(older).toMatchObject({ status: 401, fromProxy: false });
    expect(isSignedOutError(older)).toBe(false);
    expect(onAuthError).not.toHaveBeenCalled();
    expect(heard).toEqual([]);
  });

  it("reads an older server's 401 behind a proxy as the server's by its exact body", async () => {
    // No mark (a server before it, or a proxy that passed the body on and dropped the
    // header): the server's own body is still its revoke, a sign-out.
    answer401(serverBody);
    const { c, onAuthError, heard } = client('https://away.example');
    const e = await c.me().catch((err: unknown) => err);
    expect(e).toMatchObject({ status: 401, fromProxy: false, fromServer: true });
    expect(isSignedOutError(e)).toBe(true);
    expect(isProxyRefusal(e)).toBe(false);
    expect(onAuthError).toHaveBeenCalledTimes(1);
    expect(heard).toEqual([]);
    // With one of its 401 codes too.
    answer401(JSON.stringify({ error: 'invite has expired', code: 'invite_expired' }));
    await expect(c.me()).rejects.toMatchObject({
      status: 401,
      code: 'invite_expired',
      fromProxy: false,
    });
  });

  it.each([
    ['another JSON shape', JSON.stringify({ error: 'Unauthorized', status: 401 })],
    ['a code the server never sent', JSON.stringify({ error: 'no', code: 'access_denied' })],
    ['an empty error', JSON.stringify({ error: '' })],
    ['a page', '<html>Sign in</html>'],
    ['an empty body', ''],
  ])("reads an unmarked 401 behind a proxy with %s as the proxy's", async (_, text) => {
    // Denied: neither the mark nor the server's exact body, to an address the request
    // carried proxy headers to, is never a sign-out.
    answer401(text);
    const { c, onAuthError, heard } = client('https://away.example');
    const e = await c.me().catch((err: unknown) => err);
    expect(e).toMatchObject({ status: 401, fromProxy: true, fromServer: false });
    expect(isSignedOutError(e)).toBe(false);
    expect(isProxyRefusal(e)).toBe(true);
    expect(isRefusedForGood(e)).toBe(false);
    expect(onAuthError).not.toHaveBeenCalled();
    expect(heard).toEqual([401]);
  });

  it('reads it so on a hand-built request too (the ebook)', async () => {
    answer401(JSON.stringify({ error: 'Unauthorized', status: 401 }));
    const { c, onAuthError } = client('https://away.example');
    await expect(c.ebook(1, 'B')).rejects.toMatchObject({ status: 401, fromProxy: true });
    expect(onAuthError).not.toHaveBeenCalled();
  });

  it('falls back to the body with no mark and no proxy set for the address', async () => {
    // The home address: the set is for away.example, so this request carried none.
    answer401(serverBody);
    const home = client('http://192.168.1.10:8080');
    const own = await home.c.me().catch((err: unknown) => err);
    expect(own).toMatchObject({ status: 401, fromProxy: false, fromServer: true });
    expect(isSignedOutError(own)).toBe(true);
    expect(home.onAuthError).toHaveBeenCalledTimes(1);
    // Another JSON with an `error` is the server's too with no proxy set (as before).
    answer401(JSON.stringify({ error: 'Unauthorized', status: 401 }));
    await expect(home.c.me()).rejects.toMatchObject({ status: 401, fromProxy: false });
    expect(home.onAuthError).toHaveBeenCalledTimes(2);
    // An older server's 401 without its `error` is still the proxy's.
    answer401('<html>Sign in</html>');
    const page = await home.c.me().catch((err: unknown) => err);
    expect(page).toMatchObject({ status: 401, fromProxy: true });
    expect(home.onAuthError).toHaveBeenCalledTimes(2);
  });

  it("leaves a 403 to its body: the server's own behind a proxy is still its own", async () => {
    installFetch(() => ({ status: 403, body: { error: 'no access to this path' } }));
    const { c } = client('https://away.example');
    await expect(c.me()).rejects.toMatchObject({ status: 403, fromProxy: false, fromServer: true });
  });

  // Capability `unauthorized_mark`: a server known to mark its 401s never sends one without
  // the mark, so its exact body on an unmarked 401 is somebody else's.
  describe('a server known to mark its 401s (`unauthorized_mark`)', () => {
    /** As `client`, on a server whose marking is `known` (read when a 401 arrives). */
    function marking(base: string, known: boolean | undefined) {
      (Platform as { OS: string }).OS = 'ios';
      const onAuthError = jest.fn();
      const heard: (ProxyRefusalStatus | false)[] = [];
      const marks = jest.fn(() => known);
      const c = new ApiClient(
        base,
        'tok',
        undefined,
        onAuthError,
        undefined,
        SET,
        (r) => heard.push(r),
        marks,
      );
      return { c, onAuthError, heard, marks };
    }

    // The cases both watches read too (fe#499): a request without proxy headers (home is not the
    // set's origin), as a watch sends.
    it.each(unauthorizedOrigins)('reads whose a 401 is as the watches do: $name', async (v) => {
      answer401(v.body, v.mark ?? undefined);
      const { c, onAuthError } = marking('https://home.example', v.marks ?? undefined);
      const e = await c.me().catch((err: unknown) => err);
      expect(e).toMatchObject({ status: 401, fromProxy: !v.servers, fromServer: v.servers });
      expect(onAuthError).toHaveBeenCalledTimes(v.servers ? 1 : 0);
    });

    it("reads an unmarked 401 in the server's exact body as the proxy's: no sign-out", async () => {
      // Denied: a proxy answering exactly `{"error": "..."}` can't sign the listener out.
      answer401(serverBody);
      const { c, onAuthError, heard } = marking('https://away.example', true);
      const e = await c.me().catch((err: unknown) => err);
      expect(e).toMatchObject({ status: 401, fromProxy: true, fromServer: false });
      expect(isSignedOutError(e)).toBe(false);
      expect(isProxyRefusal(e)).toBe(true);
      expect(isRefusedForGood(e)).toBe(false);
      expect(onAuthError).not.toHaveBeenCalled();
      expect(heard).toEqual([401]);
      // With one of the server's 401 codes too.
      answer401(JSON.stringify({ error: 'invite has expired', code: 'invite_expired' }));
      await expect(c.me()).rejects.toMatchObject({ status: 401, fromProxy: true });
      expect(onAuthError).not.toHaveBeenCalled();
    });

    it("still reads a marked 401 as the server's: the sign-out", async () => {
      // Allowed: the server's own revoke carries the mark.
      answer401(serverBody, 'unauthorized');
      const { c, onAuthError, heard } = marking('https://away.example', true);
      const e = await c.me().catch((err: unknown) => err);
      expect(e).toMatchObject({ status: 401, fromProxy: false, fromServer: true });
      expect(isSignedOutError(e)).toBe(true);
      expect(onAuthError).toHaveBeenCalledTimes(1);
      expect(heard).toEqual([]);
    });

    it.each([
      ['not known yet', undefined],
      ['an older server', false],
    ])("keeps the exact body as the server's while the mark is %s", async (_, known) => {
      answer401(serverBody);
      const { c, onAuthError } = marking('https://away.example', known);
      const e = await c.me().catch((err: unknown) => err);
      expect(e).toMatchObject({ status: 401, fromProxy: false, fromServer: true });
      expect(onAuthError).toHaveBeenCalledTimes(1);
    });

    // The sign-in's bare client (no token), told the flag by the sign-in step: a wrong
    // password is the server's marked 401; an unmarked one, even in the server's exact body,
    // is something in front of it refusing (the sign-in words it so, not a wrong password).
    it("reads a sign-in's unmarked 401 as a refusal once the server marks its own", async () => {
      const bare = (known: boolean | undefined) =>
        new ApiClient(
          'https://away.example',
          null,
          undefined,
          undefined,
          undefined,
          null,
          undefined,
          () => known,
        );
      answer401(JSON.stringify({ error: 'invalid credentials' }));
      const refused = await bare(true)
        .login('chris', 'nope', 'Test device')
        .catch((err: unknown) => err);
      expect(refused).toMatchObject({ status: 401, fromProxy: true });
      expect(isProxyRefusal(refused)).toBe(true);
      // Allowed: the server's own wrong password carries the mark.
      answer401(JSON.stringify({ error: 'invalid credentials' }), 'unauthorized');
      const wrong = await bare(true)
        .login('chris', 'nope', 'Test device')
        .catch((err: unknown) => err);
      expect(wrong).toMatchObject({ status: 401, fromProxy: false, fromServer: true });
      // Not known (or an older server): the body decides, as before.
      answer401(JSON.stringify({ error: 'invalid credentials' }));
      const before = await bare(undefined)
        .login('chris', 'nope', 'Test device')
        .catch((err: unknown) => err);
      expect(before).toMatchObject({ status: 401, fromProxy: false, fromServer: true });
    });

    it('reads an unmarked 401 to a request without proxy headers as a refusal too: no sign-out', async () => {
      // Denied: the home address, where no proxy set goes; something in front of the server
      // answering with any JSON `error` still can't sign the listener out.
      answer401(JSON.stringify({ error: 'x' }));
      const { c, onAuthError, heard } = marking('http://192.168.1.10:8080', true);
      const e = await c.me().catch((err: unknown) => err);
      expect(e).toMatchObject({ status: 401, fromProxy: true, fromServer: false });
      expect(isSignedOutError(e)).toBe(false);
      expect(onAuthError).not.toHaveBeenCalled();
      expect(heard).toEqual([401]);
      // Allowed: the server's own marked 401 there is still the sign-out.
      answer401(JSON.stringify({ error: 'x' }), 'unauthorized');
      await expect(c.me()).rejects.toMatchObject({ status: 401, fromProxy: false });
      expect(onAuthError).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['not known yet', undefined],
      ['an older server', false],
    ])(
      'leaves a request without proxy headers to its body while the mark is %s',
      async (_, known) => {
        answer401(JSON.stringify({ error: 'x' }));
        const { c, onAuthError } = marking('http://192.168.1.10:8080', known);
        await expect(c.me()).rejects.toMatchObject({ status: 401, fromProxy: false });
        expect(onAuthError).toHaveBeenCalledTimes(1);
      },
    );

    it('asks what is known only when a 401 arrives, and sends no request for it', async () => {
      const fetchMock = installFetch(() => ({ status: 200, body: { id: 1 } }));
      const { c, marks } = marking('https://away.example', true);
      await c.me();
      installFetch(() => ({ status: 403, body: { error: 'no access to this path' } }));
      await expect(c.me()).rejects.toMatchObject({ status: 403, fromProxy: false });
      expect(marks).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const refused = installFetch(() => ({ status: 401, text: serverBody }));
      await expect(c.me()).rejects.toMatchObject({ status: 401, fromProxy: true });
      expect(marks).toHaveBeenCalledTimes(1);
      expect(refused).toHaveBeenCalledTimes(1);
    });
  });
});
