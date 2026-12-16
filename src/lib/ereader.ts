import type { TFunction } from 'i18next';

import { apiErrorKind } from '@/api/client';
import type { Capabilities, ReaderToken, ReaderTokenCreated, User } from '@/api/types';
import { formatRecordDate, formatRelative } from '@/lib/format';
import { serverLinkUrl } from '@/lib/server-address';

/**
 * E-readers (capability `kosync`, v2.8.0 B3): the pure rules behind the Account page's
 * E-readers card and the e-reader rows of a household member's card. An e-reader token is
 * the credential KOReader signs in to the server's sync (and the OPDS catalog) with; its
 * secret is shown once, when it is made, and never kept on this device.
 */

/** The most e-reader tokens one person can have (the server's `auth.MaxReaderTokens`). */
export const MAX_EREADERS = 10;

/** The longest e-reader name, in characters (the server's limit, as an API key's label). */
export const EREADER_NAME_MAX = 100;

/** Whether the account page shows the E-readers card: the server is a KOReader sync server
 * and the account is not a demo one (the server refuses a demo account; a kid's account
 * has its own tokens, which reach only its books). */
export function ereadersShown(
  caps: Pick<Capabilities, 'kosync'> | undefined,
  user: Pick<User, 'is_demo'> | null | undefined,
): boolean {
  return caps?.kosync === true && !user?.is_demo;
}

/** Whether `name` (as typed) can name an e-reader token: 1 to 100 characters once trimmed,
 * counted as the server counts them (code points, not UTF-16 units). */
export function validEreaderName(name: string): boolean {
  const n = [...name.trim()].length;
  return n > 0 && n <= EREADER_NAME_MAX;
}

/** What KOReader is set up with, the addresses full: the sync server, and the OPDS
 * catalog when the server has one (`opds`), else null. */
export type EreaderUrls = { sync: string; opds: string | null };

/** The sync server's and the catalog's full addresses: each server-relative path on the
 * address an e-reader away from this device should reach the server at
 * ({@link serverLinkUrl}: the away address, else the one this device uses now). */
export function ereaderUrls(
  paths: Pick<ReaderTokenCreated, 'kosync_path' | 'opds_path'>,
  addresses: { away?: string } | undefined,
  baseUrl: string,
  opds: boolean,
): EreaderUrls {
  return {
    sync: serverLinkUrl(paths.kosync_path, addresses, baseUrl),
    opds: opds ? serverLinkUrl(paths.opds_path, addresses, baseUrl) : null,
  };
}

/** Why a write about an e-reader token failed, in the app's terms:
 * - `limit`: the most one person can have (409 `reader_limit`, or a bare 409);
 * - `gone`: it was ended already (404), so there is nothing left to end;
 * - `tooMany`: the server's limiter (429);
 * - `failed`: anything else, no answer included. */
export type EreaderErrorKind = 'limit' | 'gone' | 'tooMany' | 'failed';

export function ereaderErrorKind(e: unknown): EreaderErrorKind {
  switch (apiErrorKind(e)) {
    case 'reader_limit':
    case 'conflict':
      return 'limit';
    case 'not_found':
      return 'gone';
    case 'too_many':
      return 'tooMany';
    default:
      return 'failed';
  }
}

/** When a token last synced: "Last synced 2 hours ago", or "Not used yet". */
export function ereaderSeen(
  r: Pick<ReaderToken, 'last_seen'>,
  t: TFunction,
  now: number,
  locale?: string,
): string {
  const seen = r.last_seen ? formatRelative(r.last_seen, locale, now) : '';
  return seen ? t('account.ereaders.lastSynced', { when: seen }) : t('account.ereaders.unused');
}

/** A row's caption: "Made 21 Dec · Last synced 2 hours ago", or "· Not used yet". */
export function ereaderDetail(
  r: Pick<ReaderToken, 'created_at' | 'last_seen'>,
  t: TFunction,
  now: number,
  locale?: string,
): string {
  const made = new Date(r.created_at);
  const seen = ereaderSeen(r, t, now, locale);
  if (Number.isNaN(made.getTime())) return seen;
  const date = formatRecordDate(made, new Date(now), locale);
  return `${t('account.ereaders.made', { date })} · ${seen}`;
}
