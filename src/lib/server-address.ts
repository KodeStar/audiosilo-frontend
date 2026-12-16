import type { ServerAddresses } from '@/api/types';
import { serverIdOf } from '@/lib/connection-id';
import { looksLikeHomeAddress, urlEndpoint } from '@/lib/url-host';

/**
 * Home and away addresses (capability `addresses`): which of a server's addresses the
 * player talks to right now. Pure, so every rule is tested here;
 * the store and the runner that apply it are `src/api/address-route.ts` and
 * `src/api/address-runner.ts`.
 *
 * - Automatic address switching leaves the saved `serverUrl` alone.
 * - With no `home`, the player uses `serverUrl`.
 * - With a `home`, the player asks `GET <home>/api/v1/server` WITHOUT a token and uses
 *   `home` only when it answers with this connection's server's `server_id`. Another box at
 *   the same private IP on someone else's network must never receive the token.
 *   Otherwise it uses `away`, else `serverUrl`. An HTTP away address also needs a
 *   matching probe before it can take requests off a paired HTTPS URL.
 */

/** Which of a connection's addresses a URL is: its home or away address, or neither
 * (its saved `serverUrl`). */
export type AddressKind = 'home' | 'away' | 'paired';

/** The part of a connection the address rules read. */
export type AddressedConnection = {
  /** The connection id (`<server_id>.<user_id>`, or a legacy bare `server_id`). */
  id: string;
  /** The server's `server_id` (`serverIdOf` reads the id when it is absent). */
  serverId?: string;
  serverUrl: string;
  addresses?: ServerAddresses;
};

/** A probe's answer when the address reached a server at its start gate (503
 * `server_starting`, while its database opens or migrates): the address answers, but the
 * answer names no server. */
export const PROBE_STARTING = Symbol('server starting');

/** What a probe resolves: the `server_id` the address answered, `PROBE_STARTING`, or null. */
type ProbeAnswer = string | null | typeof PROBE_STARTING;

/** Asks `GET <url>/api/v1/server` with no token and resolves the `server_id` it
 * answered, `PROBE_STARTING` at a server's start gate, or null when nothing answered
 * (unreachable, timed out, not a server). It never rejects. It carries the proxy headers
 * kept for `url`'s origin, if any (`connectProxyHeaders`). */
export type ServerIdProbe = (url: string) => Promise<ProbeAnswer>;

const trimSlashes = (url: string) => url.replace(/\/+$/, '');

/** Two addresses are the same address (stored URLs are normalised already; a trailing
 * slash must not tell them apart). */
export function sameUrl(a: string, b: string): boolean {
  return trimSlashes(a) === trimSlashes(b);
}

/** Whether switching from one server address to the other upgrades HTTP to HTTPS. */
export function isHttpsUpgrade(from: string, to: string): boolean {
  return urlEndpoint(from)?.scheme === 'http' && urlEndpoint(to)?.scheme === 'https';
}

/**
 * The URL another person's connection, the remembered server or a reset (`lenderUrl`, its
 * paired URL) gives a sign-in at `url`: its HTTP URL to an HTTPS sign-in only when the
 * account signed in at that URL itself (a link's HTTP fallback), never through its HTTPS
 * home or away address, where the new account's token would go to an HTTP URL it never
 * reached. Else `url`. The signer's own connection follows `savedUrlAfterSignIn`.
 */
export function lentUrlAfterSignIn(lenderUrl: string, url: string, signedInAt = url): string {
  return isHttpsUpgrade(lenderUrl, url) && sameUrl(signedInAt, lenderUrl) ? lenderUrl : url;
}

/**
 * A saved HTTPS URL survives an HTTP sign-in. Upgrade a saved HTTP URL only when the
 * account actually signed in at the proposed HTTPS address and neither the saved routes
 * nor the current answer name it as home. A home can be unreachable when away.
 */
export function savedUrlAfterSignIn(
  c: Pick<AddressedConnection, 'serverUrl' | 'addresses'>,
  url: string,
  answer?: ServerAddresses,
  signedInAt = url,
): string {
  if (isHttpsUpgrade(url, c.serverUrl)) return c.serverUrl;
  if (!isHttpsUpgrade(c.serverUrl, url)) return url;
  const atHome = addressKind(url, c.addresses) === 'home' || addressKind(url, answer) === 'home';
  return atHome || !sameUrl(url, signedInAt) ? c.serverUrl : url;
}

/**
 * The addresses a connection keeps once its saved HTTP URL `http` moved to `https`: the
 * HTTP URL stays the way in at home when the server named no home, as a home address by
 * the server's own rule for one, so it is used only once it answers as this server. A
 * public HTTP URL is dropped (it would answer from anywhere), and so is any HTTP URL when
 * the HTTPS one is on the home network itself (it answers there, and the HTTP one would
 * only carry the token in the clear).
 */
export function addressesAfterUpgrade(
  addresses: ServerAddresses | undefined,
  http: string,
  https: string,
): ServerAddresses | undefined {
  if (addresses?.home || !looksLikeHomeAddress(http) || looksLikeHomeAddress(https)) {
    return addresses;
  }
  return { ...addresses, home: http };
}

/** Two address pairs say the same. */
export function sameAddresses(
  a: ServerAddresses | undefined,
  b: ServerAddresses | undefined,
): boolean {
  return (a?.home ?? '') === (b?.home ?? '') && (a?.away ?? '') === (b?.away ?? '');
}

/**
 * What the device keeps after the server told it `fresh`, given what
 * it kept before. `undefined` fresh = nothing was said (a pairing without the field):
 * keep `prior`. Otherwise `away` is the server's configuration and the answer is
 * authoritative (absent = none), while `home` falls back to `prior`: when no home
 * address is configured the server derives it from the request, so an answer read
 * through the away address (or a pairing link made outside the home network) simply
 * cannot know it.
 */
export function mergeAddresses(
  prior: ServerAddresses | undefined,
  fresh: ServerAddresses | undefined,
): ServerAddresses | undefined {
  if (!fresh) return prior;
  const away = fresh.away;
  let home = fresh.home ?? prior?.home;
  if (home && away && sameUrl(home, away)) home = undefined;
  if (!home && !away) return undefined;
  return { ...(home ? { home } : {}), ...(away ? { away } : {}) };
}

/** Whether `url` is one of the connection's own addresses (its paired URL, home or
 * away): a pick that no longer is (the addresses changed) is ignored. */
export function isOwnAddress(
  url: string,
  c: Pick<AddressedConnection, 'serverUrl' | 'addresses'>,
): boolean {
  return (
    sameUrl(url, c.serverUrl) ||
    (!!c.addresses?.home && sameUrl(url, c.addresses.home)) ||
    (!!c.addresses?.away && sameUrl(url, c.addresses.away))
  );
}

/** The fallback that can be used immediately, including on a network change. An HTTP
 * away address needs its own identity check before leaving a paired HTTPS URL. */
export function fallbackAddress(c: AddressedConnection): string {
  const away = c.addresses?.away;
  return away && !isHttpsUpgrade(away, c.serverUrl) ? away : c.serverUrl;
}

/**
 * The pick rule, given what the home address answered (`homeServerId`: the
 * `server_id` it answered, or null for no answer). Home only on the connection's own
 * server's `server_id` (`serverIdOf`, never the connection id, which also names the
 * user); no home at all keeps the paired URL.
 */
export function chooseAddress(c: AddressedConnection, homeServerId: string | null): string {
  const home = c.addresses?.home;
  if (!home) return c.serverUrl;
  if (homeServerId !== null && homeServerId === serverIdOf(c)) return home;
  return fallbackAddress(c);
}

/** Probe home when present. If it fails, leaving a paired HTTPS URL for HTTP away
 * requires that away address to answer as this server too.
 *
 * `current` is the address the connection uses now, given only when a probe proved it on
 * this network (the runner's `proven`, forgotten on any network event; never the paired URL
 * at launch or as the fallback). An address that answered at its start gate
 * (`PROBE_STARTING`) was reached, but its answer names no server, so it never earns a pick;
 * `current` keeps it, though: leaving it would strand the connection on an away address that
 * may not loop back in, until the next home check. */
export async function pickAddress(
  c: AddressedConnection,
  probe: ServerIdProbe,
  current?: string,
): Promise<string> {
  const { home, away } = c.addresses ?? {};
  if (!home) return c.serverUrl;
  const isCurrent = (url: string) => current !== undefined && sameUrl(url, current);
  const homeAnswer = await probe(home);
  if (homeAnswer === PROBE_STARTING && isCurrent(home)) return home;
  const homeId = homeAnswer === PROBE_STARTING ? null : homeAnswer;
  const serverId = serverIdOf(c);
  if (homeId !== serverId && away && isHttpsUpgrade(away, c.serverUrl) && !sameUrl(home, away)) {
    const awayAnswer = await probe(away);
    if (awayAnswer === serverId || (awayAnswer === PROBE_STARTING && isCurrent(away))) return away;
  }
  return chooseAddress(c, homeId);
}

/** Which of `addresses` `url` is ('paired': neither). Home wins over away when the
 * server reports one URL as both (it never should). */
export function addressKind(url: string, addresses: ServerAddresses | undefined): AddressKind {
  if (addresses?.home && sameUrl(url, addresses.home)) return 'home';
  if (addresses?.away && sameUrl(url, addresses.away)) return 'away';
  return 'paired';
}

/**
 * A server-relative link (`path`) on the address something outside this app should reach the
 * server at: a calendar app's feed (Track U3), KOReader's sync server and the OPDS catalog
 * (v2.8.0 B3). That is the server's away address (capability `addresses`: the public one that
 * works from anywhere) when it has one, else the address this device reaches it at now
 * (`baseUrl`, which may be a home address only the house can reach).
 */
export function serverLinkUrl(
  path: string,
  addresses: { away?: string } | undefined,
  baseUrl: string,
): string {
  const base = trimSlashes(addresses?.away || baseUrl);
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}

/** The server base a streamed track URL was built on (`<base>/api/v1/...`), or null
 * for anything else (a downloaded file). The runner compares it with the connection's
 * address now to tell a playing book still streaming from the previous address. */
export function streamBase(trackUrl: string): string | null {
  if (!/^https?:\/\//i.test(trackUrl)) return null;
  const at = trackUrl.indexOf('/api/v1/');
  return at > 0 ? trackUrl.slice(0, at) : null;
}
