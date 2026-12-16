import { ApiError } from '@/api/client';
import i18n from '@/i18n';
import {
  EREADER_NAME_MAX,
  ereaderDetail,
  ereaderErrorKind,
  ereaderSeen,
  ereadersShown,
  ereaderUrls,
  validEreaderName,
} from '@/lib/ereader';

const t = i18n.t.bind(i18n);
const PATHS = { kosync_path: '/kosync', opds_path: '/opds' };

describe('ereadersShown', () => {
  it('is the kosync flag, for any account but a demo one (a kid keeps it)', () => {
    expect(ereadersShown({ kosync: true }, {})).toBe(true);
    expect(ereadersShown({ kosync: true }, { is_demo: false })).toBe(true);
    expect(ereadersShown({ kosync: true }, undefined)).toBe(true);
    expect(ereadersShown({ kosync: true }, { is_demo: true })).toBe(false);
    expect(ereadersShown({ kosync: false }, {})).toBe(false);
    expect(ereadersShown({}, {})).toBe(false);
    expect(ereadersShown(undefined, {})).toBe(false);
  });
});

describe('validEreaderName', () => {
  it('takes 1 to 100 characters once trimmed, counted as code points', () => {
    expect(validEreaderName('Kobo Clara')).toBe(true);
    expect(validEreaderName('  ')).toBe(false);
    expect(validEreaderName('')).toBe(false);
    expect(validEreaderName('x'.repeat(EREADER_NAME_MAX))).toBe(true);
    expect(validEreaderName(` ${'x'.repeat(EREADER_NAME_MAX)} `)).toBe(true);
    expect(validEreaderName('x'.repeat(EREADER_NAME_MAX + 1))).toBe(false);
    // An emoji is two UTF-16 units but one character, as the server counts it.
    expect(validEreaderName('\u{1F4DA}'.repeat(EREADER_NAME_MAX))).toBe(true);
  });
});

describe('ereaderUrls', () => {
  it('puts both paths on the away address when the server has one', () => {
    expect(
      ereaderUrls(PATHS, { away: 'http://10.0.2.2:8080/' }, 'http://192.168.1.5', true),
    ).toEqual({ sync: 'http://10.0.2.2:8080/kosync', opds: 'http://10.0.2.2:8080/opds' });
  });

  it('else on the address this device reaches the server at', () => {
    expect(ereaderUrls(PATHS, undefined, 'https://books.example', true)).toEqual({
      sync: 'https://books.example/kosync',
      opds: 'https://books.example/opds',
    });
  });

  it('has no catalog address on a server without opds', () => {
    expect(ereaderUrls(PATHS, undefined, 'https://h', false)).toEqual({
      sync: 'https://h/kosync',
      opds: null,
    });
  });
});

describe('ereaderErrorKind', () => {
  it('names the limit, a token gone, the limiter and anything else', () => {
    expect(ereaderErrorKind(new ApiError(409, 'x', 'reader_limit'))).toBe('limit');
    // An answer without the code: the mint's only 409 is the limit.
    expect(ereaderErrorKind(new ApiError(409, 'x'))).toBe('limit');
    expect(ereaderErrorKind(new ApiError(404, 'e-reader token not found'))).toBe('gone');
    expect(ereaderErrorKind(new ApiError(429, 'slow down'))).toBe('tooMany');
    expect(ereaderErrorKind(new ApiError(403, 'x', 'demo_account'))).toBe('failed');
    expect(ereaderErrorKind(new ApiError(500, 'x'))).toBe('failed');
    expect(ereaderErrorKind(new TypeError('Network request failed'))).toBe('failed');
  });
});

describe('ereaderDetail and ereaderSeen', () => {
  const now = Date.parse('2026-12-22T10:10:00Z');

  it('says when it was made and last synced', () => {
    const r = { created_at: '2026-12-21T10:00:00Z', last_seen: '2026-12-22T08:10:00Z' };
    expect(ereaderSeen(r, t, now, 'en')).toBe('Last synced 2 hours ago');
    expect(ereaderDetail(r, t, now, 'en')).toBe('Made Dec 21 · Last synced 2 hours ago');
  });

  it('says a token never used is not used yet', () => {
    const r = { created_at: '2025-03-01T10:00:00Z', last_seen: null };
    expect(ereaderSeen(r, t, now, 'en')).toBe('Not used yet');
    expect(ereaderDetail(r, t, now, 'en')).toBe('Made Mar 1, 2025 · Not used yet');
  });

  it('leaves out a made date it cannot read', () => {
    expect(ereaderDetail({ created_at: 'soon', last_seen: null }, t, now, 'en')).toBe(
      'Not used yet',
    );
  });
});
