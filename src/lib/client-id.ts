import { sameOrigin } from '@/lib/same-origin';

/**
 * Client identification: every API request tells the server which app made it and which
 * gated content it can show, so the server can record both against the session token. Pure
 * helpers; `ApiClient` decides when to attach the headers.
 */

/** Request header carrying the client identity. */
export const CLIENT_HEADER = 'X-AudioSilo-Client';

/** Request header listing the gated content kinds this player can show. */
export const ACCEPTS_HEADER = 'X-AudioSilo-Accepts';

/**
 * The content kinds the server hides from a client that can't show them
 * (`auth.ContentKinds`, `ServerInfo.accepts`), each of which this player shows: podcast
 * libraries, and a book's EPUB made from its narration. The server still lets a released
 * player through by its version, so nothing here depends on the list yet; a kind gated
 * later may have no version rule and then shows only once it is listed here. A server that
 * doesn't know a kind (or the header) ignores it.
 */
export const ACCEPTED_KINDS = ['podcasts', 'narration-ebooks'] as const;

/**
 * The header value, e.g. `AudioSilo/1.4.2 (ios)`. An empty version (Constants
 * unavailable) falls back to `dev`.
 */
export function clientIdentity(version: string, platform: string): string {
  return `AudioSilo/${version || 'dev'} (${platform})`;
}

/** Both headers, for a request `shouldIdentify` lets carry them. */
export function identityHeaders(version: string, platform: string): Record<string, string> {
  return {
    [CLIENT_HEADER]: clientIdentity(version, platform),
    [ACCEPTS_HEADER]: ACCEPTED_KINDS.join(','),
  };
}

/**
 * The cross-origin dev loop's opt-in (`npm run web` on :8081 against a server elsewhere):
 * a development build with `EXPO_PUBLIC_IDENTIFY_CROSS_ORIGIN=1` identifies itself
 * cross-origin too, so a server that shows podcasts only to a player new enough for them
 * (Bridge Phase 2d-1, `auth.PodcastPlayerMinVersion`) shows them there. The server's CORS
 * allows both headers (`ACCEPTS_HEADER` from 2.8.0); an older one would fail the
 * preflight, which is why it is opt-in. Never in a production build, whatever the
 * environment says.
 */
function identifiesCrossOrigin(): boolean {
  return __DEV__ && process.env.EXPO_PUBLIC_IDENTIFY_CROSS_ORIGIN === '1';
}

/**
 * Whether to attach `identityHeaders`. Always on native (no CORS there). On web only
 * when the API base URL is same-origin with the page: a custom header makes a
 * cross-origin request non-simple, so the browser sends a CORS preflight, and
 * servers released before one of these headers existed don't list it in
 * `Access-Control-Allow-Headers` - every cross-origin call from a newer web build
 * would then fail against an older server. The embedded player at `/web` is always
 * same-origin, so it still identifies itself. False when the base URL can't be
 * parsed or there is no page origin. A development build can opt in cross-origin
 * (`identifiesCrossOrigin`).
 */
export function shouldIdentify(
  baseUrl: string,
  platform: string,
  pageOrigin: string | null,
): boolean {
  if (platform !== 'web') return true;
  if (identifiesCrossOrigin()) return true;
  return sameOrigin(baseUrl, pageOrigin ? { origin: pageOrigin } : null);
}
