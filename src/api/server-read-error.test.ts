import { ApiError } from './client';
import { refusedRead, refusedServer } from './server-read-error';

describe('refusedServer', () => {
  it("names a 401 the server's own as a sign-in to renew", () => {
    expect(refusedServer('c', new ApiError(401, 'invalid or expired token'))).toEqual({
      connectionId: 'c',
      proxy: false,
    });
  });

  it("names a proxy's 401 as the proxy's", () => {
    const error = new ApiError(401, 'Unauthorized', undefined, undefined, true);
    expect(refusedServer('c', error)).toEqual({ connectionId: 'c', proxy: true });
  });

  // /server is public: a 403 with a server-shaped body is a gateway's, not a dead sign-in.
  it('names every 403 on /server as something in front of the server', () => {
    expect(refusedServer('c', new ApiError(403, 'blocked'))).toEqual({
      connectionId: 'c',
      proxy: true,
    });
  });

  it('is no refusal for any other failure', () => {
    expect(refusedServer('c', new ApiError(502, 'bad gateway'))).toBeUndefined();
    expect(refusedServer('c', new Error('offline'))).toBeUndefined();
  });
});

// fe#461: a revoked token on a list's own read says sign in again, as the shell does.
describe('refusedRead', () => {
  it("names the server's own 401 as a sign-in to renew", () => {
    expect(refusedRead('c', new ApiError(401, 'invalid or expired token'))).toEqual({
      connectionId: 'c',
      proxy: false,
    });
  });

  it("names a proxy's own 401 or 403 as the proxy's", () => {
    for (const status of [401, 403]) {
      const error = new ApiError(status, 'Refused', undefined, undefined, true);
      expect(refusedRead('c', error)).toEqual({ connectionId: 'c', proxy: true });
    }
  });

  it("leaves the server's 403 (a scope refusal), a 5xx and no answer to the read", () => {
    expect(refusedRead('c', new ApiError(403, 'forbidden'))).toBeUndefined();
    expect(refusedRead('c', new ApiError(500, 'db'))).toBeUndefined();
    expect(refusedRead('c', new TypeError('offline'))).toBeUndefined();
    expect(refusedRead('c', null)).toBeUndefined();
  });
});
