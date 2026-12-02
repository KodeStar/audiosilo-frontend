import { ApiError, TimeoutError } from '@/api/client';
import type { PeopleList, Progress, ServerAddresses } from '@/api/types';
import { priorConnection, sameUser, serverIdOf } from '@/lib/connection-id';
import type { KnownServer } from '@/lib/known-servers';
import { normalizeUrl, type PairingScan } from '@/lib/pairing';
import { type ProxyHeaders, proxyOriginChoices, type ProxySets } from '@/lib/proxy-headers';
import {
  type AddressedConnection,
  isHttpsUpgrade,
  isOwnAddress,
  mergeAddresses,
  pickAddress,
  sameUrl,
  type ServerIdProbe,
} from '@/lib/server-address';
import { connectBookParams } from '@/lib/paths';
import { isInProgress } from '@/lib/progress-view';
import { looksLikeHomeAddress, urlEndpoint } from '@/lib/url-host';

/**
 * The connect flow's rules (onboarding: connect, sign in, "Your library is ready."),
 * pure so each is tested. The screens are `src/app/connect/*`; their pieces live beside
 * this file.
 */

/** The onboarding steps the step indicator counts (profiles, "Who's listening?", arrive
 * with households). */
export const CONNECT_STEPS = 3;
export type ConnectStep = 0 | 1 | 2;

/** The part of a connection a re-pair reads. */
export type RepairConnection = AddressedConnection & {
  needsReconnect?: string;
  user?: { id?: number; username?: string };
};

/**
 * What a sign-in stores, given the address it signed in through (`pending`), the
 * `server_id` that answered, the device's connections, and the connection a reconnect
 * was started for (`reconnectId`, from the reconnect banner):
 *
 * Connections are matched to the answering server by `serverIdOf` (a connection id also
 * names its user). `userId` (who signed in) picks that user's connection when the device
 * has several on the server, else any of them: what is read here is server-level.
 *
 * - **The same connection again**: upgrade its saved HTTP URL when the account signs in
 *   over HTTPS (a home-network HTTP URL becomes its home address when it has none and the
 *   HTTPS address is not on the home network itself). A link that only answered at its
 *   HTTP home, or a sign-in at the connection's own home address, keeps the saved URL.
 *   Signing in over HTTP keeps a saved HTTPS URL. Within one scheme, keep the paired URL
 *   for a known address and accept a newly entered address.
 * - **A server that was reset** (the banner's connection, reached through one of its own
 *   addresses, answered with a NEW `server_id`): store the old connection's `serverUrl`,
 *   so the session store retires the dead identity (it drops a connection to another
 *   `server_id` at the same `serverUrl`), and carry its addresses over (the home address is
 *   probed against the new `server_id` before it is used, so this never sends a token to
 *   another box).
 * - **A remembered server signed in to again** (`known`, the known-servers entry with the
 *   answering `server_id`, reached through one of its addresses: a "Reconnect to <server>"
 *   row signs in through the home address when it answers as that server): keep the
 *   `serverUrl` it was paired with, so a sign-in at home never turns the home address into
 *   the connection's paired one (away from home that would be the fallback).
 * - Anything else: the address signed in through, as typed or linked.
 *
 * `addresses` is what to hand `setSession` (it merges with what the connection kept).
 */
export function repairPlan(input: {
  pending: string;
  answeredAt?: string;
  serverId: string;
  connections: readonly RepairConnection[];
  reconnectId?: string;
  answer?: ServerAddresses;
  known?: KnownServer;
  userId?: number;
  username?: string;
}): { serverUrl: string; addresses: ServerAddresses | undefined } {
  const { pending, serverId, connections, reconnectId, answer, known, userId, username } = input;
  // `prior`: the account's own connection (any on the server without a `userId`). `same`
  // falls back to another user's: the addresses read below are the server's own.
  const onServer = connections.find((c) => serverIdOf(c) === serverId);
  const prior =
    userId === undefined ? onServer : priorConnection(connections, serverId, userId, username);
  if (prior) {
    // A sign-in at the connection's own home address keeps the saved URL (below), whatever
    // its scheme: the home address never becomes the one used when home is not an option.
    const atHome = !!prior.addresses?.home && sameUrl(pending, prior.addresses.home);
    if (!atHome && isHttpsUpgrade(prior.serverUrl, pending)) {
      // Only when the HTTPS address itself answered, never a link's HTTP fallback.
      const viaFallback = !!input.answeredAt && !sameUrl(input.answeredAt, pending);
      if (viaFallback) return { serverUrl: prior.serverUrl, addresses: answer };
      // The HTTP URL stays the way in at home when the server named no home: as a home
      // address, by the server's own rule for one, so it is used only once it answers as
      // this server. A public HTTP URL is dropped (it would answer from anywhere), and so is
      // any HTTP URL when the HTTPS one is on the home network itself (it answers there, and
      // the HTTP one would only carry the token in the clear).
      const kept = mergeAddresses(prior.addresses, answer);
      const home =
        !kept?.home && looksLikeHomeAddress(prior.serverUrl) && !looksLikeHomeAddress(pending)
          ? prior.serverUrl
          : null;
      return { serverUrl: pending, addresses: home ? { ...kept, home } : answer };
    }
    // `setSession` enforces this against the stored list too (a sign-in finishing meanwhile).
    if (isHttpsUpgrade(pending, prior.serverUrl)) {
      return { serverUrl: prior.serverUrl, addresses: answer };
    }
  }
  const same = prior ?? onServer;
  if (same && isOwnAddress(pending, same)) {
    return { serverUrl: same.serverUrl, addresses: answer };
  }
  if (
    !same &&
    known?.serverId === serverId &&
    isOwnAddress(pending, {
      id: serverId,
      serverId,
      serverUrl: known.serverUrl,
      addresses: known.addresses,
    })
  ) {
    return { serverUrl: known.serverUrl, addresses: answer };
  }
  const target = reconnectId ? connections.find((c) => c.id === reconnectId) : undefined;
  if (!same && target && isOwnAddress(pending, target)) {
    return {
      serverUrl: target.serverUrl,
      addresses: mergeAddresses(target.addresses, answer),
    };
  }
  return { serverUrl: pending, addresses: answer };
}

/**
 * Whether a sign-in started by the reconnect banner for `reconnectId` (the in-memory hand-off,
 * never a link's) still re-pairs that connection, decided once the server answered by WHO
 * answered and as whom (fe#298), not by the reconnect alone:
 * - the connection's own server (the same `server_id`): yes, through any of its addresses.
 *   Whose connection the sign-in then updates is `priorConnection`'s (the person who signed
 *   in): another person on the same server is a connection of their own, and the
 *   reconnect's stays as it was.
 * - another `server_id`: only as that server reset, reached through the connection's paired
 *   or away address (`scanReconnect`'s rule: never one it only knows as its home address,
 *   where another box can answer on another network) and signed in to as the same person
 *   (`sameUser`: the username the connection kept, when both are known). Then the reset
 *   server's connection takes its place.
 * Anything else is no reconnect (undefined): a connection of its own, which retires nothing
 * on the reconnect's account and takes none of its addresses.
 */
export function reconnectFor(
  reconnectId: string | undefined,
  answer: { serverId: string; username?: string; base: string },
  connections: readonly RepairConnection[],
): string | undefined {
  const target = reconnectId ? connections.find((c) => c.id === reconnectId) : undefined;
  if (!target) return undefined;
  if (serverIdOf(target) === answer.serverId) return target.id;
  const reset =
    scanReconnect(target.id, answer.base, connections) !== undefined &&
    sameUser(target.user?.username, answer.username);
  return reset ? target.id : undefined;
}

/**
 * The proxy header sets (fe#295) that go with a remembered server the listener forgets: the
 * ones kept for its addresses (`entry`) that nobody reaches any more, neither a signed-in
 * connection nor another remembered server (`others`). A set outlives every sign-out so that
 * signing in again needs no typing; once its server is forgotten too, nothing on the device
 * would show it or remove it (the Account card needs a connection).
 */
export function proxyOriginsToForget(
  entry: Pick<KnownServer, 'serverUrl' | 'addresses'>,
  sets: ProxySets,
  others: readonly Pick<KnownServer, 'serverUrl' | 'addresses'>[],
): string[] {
  return proxyOriginChoices(entry).filter((o) => !!unusedProxySet(o, sets, others));
}

/**
 * The set kept for `origin` (fe#295) when no signed-in connection reaches that address, null
 * otherwise: the one the connect screen shows and can remove. A set outlives every sign-out,
 * so once nobody is signed in through it the Account page (which needs a connection) no
 * longer shows it. One someone is signed in through is theirs to manage there, never here.
 */
export function unusedProxySet(
  origin: string | null,
  sets: ProxySets,
  connections: readonly Pick<KnownServer, 'serverUrl' | 'addresses'>[],
): ProxyHeaders | null {
  const set = origin ? sets[origin] : undefined;
  if (!origin || !set) return null;
  return connections.some((c) => proxyOriginChoices(c).includes(origin)) ? null : set;
}

/**
 * The connection a code scanned from a reconnect's sign-in step re-pairs: the reconnect's
 * (`reconnectId`), when the code is for that connection's paired address or its away
 * address (`base`: the pairing or invite code's server), as a sign-in typed there is. A
 * code for any other server is a new connection, as one scanned from the first step:
 * undefined. So is one for a home address the connection only knows of (`addresses.home`,
 * not the one it was paired at): another box can answer at the same private address on
 * another network, and its code scanned here would read as this server reset and retire
 * the connection. A sign-in typed on that step never goes to an unprobed home address
 * either (`effectiveUrl`).
 */
export function scanReconnect(
  reconnectId: string | undefined,
  base: string,
  connections: readonly AddressedConnection[],
): string | undefined {
  const target = reconnectId ? connections.find((c) => c.id === reconnectId) : undefined;
  if (!target) return undefined;
  const away = target.addresses?.away;
  return sameUrl(base, target.serverUrl) || (!!away && sameUrl(base, away)) ? target.id : undefined;
}

/**
 * The connection already signed in as `userId` on the server `serverId`, its token not
 * refused in this runtime (no `needsReconnect`, which is never stored: `useLinkPairing`
 * also asks the server), or undefined. A link that names both (the console's "Listen in
 * player": `sid` + `uid`) then needs no exchange: its unused token expires by itself, and
 * no second session (or "new device" notice) is made at each press. Only one saved with
 * this user's id: one saved before user ids were kept (`priorConnection`'s fallback) can't
 * be told to be theirs.
 */
export function signedInAs<
  C extends {
    id: string;
    serverId?: string;
    user?: { id?: unknown } | null;
    needsReconnect?: unknown;
  },
>(connections: readonly C[], serverId: string, userId: number): C | undefined {
  return connections.find(
    (c) => serverIdOf(c) === serverId && c.user?.id === userId && !c.needsReconnect,
  );
}

/** Whether a sign-in is the device's first: no connection before it. Only then does the
 * flow end on "Your library is ready."; an added server goes straight back. */
export function isFirstConnection(connections: readonly unknown[]): boolean {
  return connections.length === 0;
}

/**
 * The plain-http address to try once when the listener typed an address WITHOUT a
 * scheme and its https probe (`normalizeUrl` adds https) could not connect: a server at
 * home often answers plain http only ("mac-studio.local:18571"). Null when a scheme
 * was typed (the listener said which) or the address is not valid.
 */
export function httpFallback(typed: string): string | null {
  const raw = typed.trim();
  if (!raw || /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return null;
  return normalizeUrl(`http://${raw}`) || null;
}

/**
 * Where to exchange a pairing link's token when its base could not connect during
 * discovery: its `home` address, or null to give up.
 * A server on its own (self-signed) certificate, which the device can't trust, also
 * answers plain http to home-network devices on the same port, and its links carry that
 * as `home=http://<host:port>` with its `sid=<server_id>`. The token would cross the
 * network in the clear, so only to that server:
 * - the base is https and the home address plain http on the base's own host and port
 *   (no host the link's base didn't name);
 * - the link names the server (`serverId`; an older server's link doesn't, and such a
 *   server serves no home http anyway), and home, asked with no token (`probe`), answers
 *   as exactly that server (another box can sit at the same address on another network);
 * - not after a timeout: a host that never answered would only time out again on http.
 */
export async function pairingFallback(
  scan: PairingScan,
  error: unknown,
  probe: ServerIdProbe,
): Promise<string | null> {
  const home = scan.addresses?.home;
  if (!home || !scan.serverId || error instanceof TimeoutError) return null;
  const base = urlEndpoint(scan.base);
  const at = urlEndpoint(home);
  if (base?.scheme !== 'https' || at?.scheme !== 'http') return null;
  if (at.host !== base.host || at.port !== base.port) return null;
  return (await probe(home)) === scan.serverId ? home : null;
}

/**
 * Whether a certificate the device can't trust (a server on its own, self-signed one) may
 * be why `base` could not connect: an https address that failed without its server
 * answering and without timing out, on native. Not on the web (`web`), where the browser
 * judges the certificate and an https page can't call http.
 */
export function selfSignedMayBeWhy(base: string, error: unknown, web: boolean): boolean {
  return (
    !web &&
    /^https:\/\//i.test(base) &&
    !(error instanceof ApiError) &&
    !(error instanceof TimeoutError)
  );
}

/** The remembered servers the connect screen offers to reconnect to: those this device
 * is not signed in to now. `serverIds` are the signed-in connections' servers
 * (`serverIdOf`), never their connection ids. */
export function knownToOffer(
  known: readonly KnownServer[],
  serverIds: readonly string[],
): KnownServer[] {
  return known.filter((k) => !serverIds.includes(k.serverId));
}

/**
 * The address a "Reconnect to <server>" row signs in through. On the web, the address it
 * remembered (the served player stays same-origin). On native, a remembered server with
 * a home address is asked who it is there first (`pickAddress`: no token, home only on
 * the server's own `server_id`, so a password never goes to another box at the same
 * private IP), else its away address, else the remembered one.
 */
export function reconnectAddress(
  entry: KnownServer,
  probe: ServerIdProbe,
  web: boolean,
): Promise<string> {
  if (web) return Promise.resolve(entry.serverUrl);
  return pickAddress(
    {
      id: entry.serverId,
      serverId: entry.serverId,
      serverUrl: entry.serverUrl,
      addresses: entry.addresses,
    },
    probe,
  );
}

/**
 * Where to scroll so a focused field shows above the keyboard, or null when it already
 * does: the field's top and bottom in the scroll content, the content offset now, and
 * the visible height (the scroll view, already shortened by the keyboard). Keeps
 * `margin` clear below the field; a field taller than the view aligns its top.
 */
export function revealOffset(input: {
  fieldTop: number;
  fieldBottom: number;
  scrollY: number;
  viewport: number;
  margin?: number;
}): number | null {
  const { fieldTop, fieldBottom, scrollY, viewport } = input;
  const margin = input.margin ?? 24;
  if (viewport <= 0) return null;
  if (fieldTop >= scrollY && fieldBottom + margin <= scrollY + viewport) return null;
  if (fieldTop < scrollY) return Math.max(0, fieldTop - margin);
  const target = fieldBottom + margin - viewport;
  return Math.max(0, Math.min(target, fieldTop - margin));
}

/** A box in the connect column's content, top and bottom. */
export type Span = { top: number; bottom: number };

/**
 * What a reveal brings into view: the focused field with whatever is showing under it to
 * keep in view too (the probe's notice, `ConnectReveal`), from the field's top to the
 * lowest bottom. `revealOffset` never scrolls past the span's top, so the field stays in
 * view first. Without a field, the shown boxes alone; null with nothing.
 */
export function revealSpan(field: Span | null, shown: readonly Span[]): Span | null {
  if (!field && !shown.length) return null;
  const top = field ? field.top : Math.min(...shown.map((s) => s.top));
  const bottom = Math.max(field?.bottom ?? -Infinity, ...shown.map((s) => s.bottom));
  return { top, bottom };
}

/**
 * The number of books across a server's libraries, from each library's authors list
 * (capability `browse_people`): every book is counted once, under its one author value
 * or as `unknown`. Null until every list has loaded (a partial sum would undercount).
 */
export function bookTotal(lists: readonly (PeopleList | undefined)[]): number | null {
  let total = 0;
  for (const l of lists) {
    if (!l) return null;
    total += l.unknown + l.people.reduce((n, p) => n + p.books, 0);
  }
  return total;
}

/** The book the listener was last on (newest saved progress that is started and not
 * finished): "Your place in <book> came with you". */
export function latestPlace(rows: readonly Progress[] | undefined): Progress | undefined {
  let best: Progress | undefined;
  for (const p of rows ?? []) {
    if (!isInProgress(p)) continue;
    if (!best || p.updated_at > best.updated_at) best = p;
  }
  return best;
}

/** How many library names the ready screen lists before it gives a count instead. */
export const LISTED_LIBRARIES = 4;

/** What the ready screen says about the library (`onboarding.ready.<kind>`). */
export type ReadyLine =
  | { kind: 'booksIn'; books: number; names: string[] }
  | { kind: 'booksAcross'; books: number; libraries: number }
  | { kind: 'librariesIn'; libraries: number; names: string[] }
  | { kind: 'librariesCount'; libraries: number }
  | { kind: 'empty' };

/**
 * The ready screen's sentence about the library, from the library names (undefined while
 * loading or after an error) and the book count (undefined while counting, null when the
 * server can't count them: no `browse_people`, or a list failed). Null: nothing to say
 * yet. A few libraries are named, more are counted.
 */
export function readyLine(input: {
  libraries: readonly string[] | undefined;
  books: number | null | undefined;
}): ReadyLine | null {
  const { libraries, books } = input;
  if (!libraries || books === undefined) return null;
  if (libraries.length === 0 || books === 0) return { kind: 'empty' };
  const named = libraries.length <= LISTED_LIBRARIES;
  if (books !== null) {
    return named
      ? { kind: 'booksIn', books, names: [...libraries] }
      : { kind: 'booksAcross', books, libraries: libraries.length };
  }
  return named
    ? { kind: 'librariesIn', libraries: libraries.length, names: [...libraries] }
    : { kind: 'librariesCount', libraries: libraries.length };
}

/** A scanned pairing code as `/connect` route params: its server, token, and the
 * server's home and away addresses, its id (`sid`), the user (`uid`) and the book (`book`,
 * `path`) when the code carries them. */
export function scanParams(scan: PairingScan): Record<string, string> {
  return {
    server: scan.base,
    token: scan.token,
    ...(scan.addresses?.home ? { home: scan.addresses.home } : {}),
    ...(scan.addresses?.away ? { away: scan.addresses.away } : {}),
    ...(scan.serverId ? { sid: scan.serverId } : {}),
    ...(scan.userId ? { uid: String(scan.userId) } : {}),
    ...(scan.book ? connectBookParams(scan.book) : {}),
  };
}
