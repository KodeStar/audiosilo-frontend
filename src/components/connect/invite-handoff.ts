import { router } from 'expo-router';
import { useEffect, useState } from 'react';

import type { LegacyExchangeUnansweredError } from '@/api/client';
import type { PairingPayload } from '@/api/types';
import { type InviteScan, inviteKey } from '@/lib/pairing';
import { type ConnectBook, connectBookParams } from '@/lib/paths';
import { toHex } from '@/lib/random';
import { sameUrl } from '@/lib/server-address';
import { sha256, utf8 } from '@/lib/sha256';
import { useSession } from '@/stores/session';

/** The invite a scan or a pasted link is handing to the sign-in step (memory only). */
let held: InviteScan | null = null;

/**
 * Hand an invite link's code to the sign-in step (#98: a scanned or pasted invite signs in
 * in one step). In memory, never in the route: a code in the address would stay in the
 * browser's history.
 */
export function holdInvite(invite: InviteScan): void {
  held = invite;
}

/** Start an invite's sign-in (a scanned QR or a pasted link): hold its code, make its
 * server the pending one, then `go` to the sign-in step. */
export function beginInviteSignIn(invite: InviteScan, go: () => void): void {
  // The sign-in route can still be loading when Connect is pressed again. One held
  // invite opens one step, which takes it on mount.
  const pending = peekInviteCode(invite.base);
  if (pending !== undefined && inviteKey(pending) === inviteKey(invite.code)) return;
  holdInvite(invite);
  void useSession
    .getState()
    .setPendingServerUrl(invite.base)
    .then(() => {
      if (held === invite) go();
    });
}

/**
 * A hand-off a screen reads as it renders (`peek`) and takes (`take`, given what was read)
 * only once it is on screen: a render can be thrown away and run again before it shows (the
 * web's route chunk still loading), and a take in that render would leave the screen that
 * shows without it. Every screen that takes a hand-off comes through here.
 */
export function useHandoff<T>(peek: () => T, take: (read: T) => void): T {
  const [read] = useState(peek);
  useEffect(() => {
    take(read);
    // Once, as the screen opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return read;
}

/** The held invite code for `server` (the sign-in step's server), left held (`useHandoff`). */
export function peekInviteCode(server: string): string | undefined {
  return held && sameUrl(held.base, server) ? held.code : undefined;
}

/** The held invite code for `server`, taken once: a later visit to the sign-in step starts
 * with an empty field. `null`: a step with no server, which drops it. */
export function takeInviteCode(server: string | null): string | undefined {
  const code = server ? peekInviteCode(server) : undefined;
  held = null;
  return code;
}

/** What an invite's exchange that got no answer left to retry with: its pairing token, or
 * an old server's unanswered exchange, which ends the retries. */
export type UnansweredInvite = PairingPayload | LegacyExchangeUnansweredError;

/** The invite codes redeemed whose exchange got no answer, by server and code (memory only,
 * `unansweredKey`). */
const unanswered = new Map<string, UnansweredInvite>();

/** One invite at one server: the address as `sameUrl` reads it, the code as the server does. */
const unansweredKey = (server: string, code: string) =>
  `${server.replace(/\/+$/, '')}\n${inviteKey(code)}`;

/**
 * Keep what an invite's lost exchange left (`code` at `server`), so a later sign-in step for
 * the same invite retries the exchange instead of redeeming the code again, which could spend
 * another of its uses: a step left by Back and opened again by the same link or code too, not
 * only the one that sent it, and after another code's own lost exchange. Leaving the connect
 * flow drops them all (`dropConnectHandoffs`).
 */
export function keepUnansweredInvite(server: string, code: string, kept: UnansweredInvite): void {
  unanswered.set(unansweredKey(server, code), kept);
}

/** What `keepUnansweredInvite` kept for `code` at `server`, if anything. */
export function unansweredInvite(server: string, code: string): UnansweredInvite | null {
  return unanswered.get(unansweredKey(server, code)) ?? null;
}

/** The kept invite (`code` at `server`) signed in: its token is spent, nothing is left to
 * retry. */
export function forgetUnansweredInvite(server: string, code: string): void {
  unanswered.delete(unansweredKey(server, code));
}

/** The connection the scanner was opened to re-pair (memory only). */
let scanFor: string | undefined;

/**
 * Open the QR scanner (`/connect/scan`). `reconnectId`: the connection the reconnect's
 * sign-in step it is opened from re-pairs. In memory, never in the scanner's params, for
 * the reason `holdScanReconnect` gives: a link opens that route too
 * (`audiosilo://connect/scan`), and a link must not name a connection to re-pair. Every way
 * into the scanner comes through here, so one that names no reconnect clears what an
 * earlier one left. `book`: the book the sign-in step was heading to (a signed-out visit's),
 * in the scanner's params as a link carries it, so the scan still ends on it (fe#299).
 */
export function openScanner(reconnectId?: string, book?: ConnectBook): void {
  scanFor = reconnectId;
  router.push(
    book ? { pathname: '/connect/scan', params: connectBookParams(book) } : '/connect/scan',
  );
}

/** The reconnect the scanner was opened for, left held (`useHandoff`). */
export function peekScanFor(): string | undefined {
  return scanFor;
}

/** The reconnect the scanner was opened for (`openScanner`), taken once as it opens: a
 * scanner a link opened finds none. */
export function takeScanFor(): string | undefined {
  const id = scanFor;
  scanFor = undefined;
  return id;
}

/** The reconnect a scanned pairing code continues (memory only), by the code's token. */
let scanned: { token: string; reconnectId: string } | null = null;

/**
 * A pairing QR scanned from a reconnect's sign-in step ("No password? Scan a QR code
 * instead"): the scanner replaces itself with a new `/connect`, which must still know the
 * connection it re-pairs (`finishConnect`'s `reconnectId`: a server that was reset keeps
 * its person only through it). In memory and by the code's token, never in `/connect`'s
 * params: a link opens that route, and a link must not name a connection to re-pair.
 */
export function holdScanReconnect(token: string, reconnectId: string): void {
  scanned = { token, reconnectId };
}

/** The reconnect held for the pairing code `token`, left held (`useHandoff`). */
export function peekScanReconnect(token: string): string | undefined {
  return scanned?.token === token ? scanned.reconnectId : undefined;
}

/** The reconnect held for the pairing code `token`, taken once. */
export function takeScanReconnect(token: string): string | undefined {
  const id = peekScanReconnect(token);
  scanned = null;
  return id;
}

/** The reconnect the sign-in step for `server` re-pairs (memory only). */
let reconnecting: { server: string; reconnectId: string } | null = null;

/**
 * Open the sign-in step to re-pair the connection `reconnectId` through `server` (the
 * reconnect banner, a scanned code that continues a reconnect: fe#298). In memory and by
 * the server it signs in through, never in the sign-in step's params: a link opens that
 * route (`audiosilo://connect/sign-in?reconnect=`), and a link must not name the connection
 * a sign-in replaces. `server` must already be the pending one.
 */
export function holdReconnect(server: string, reconnectId: string): void {
  reconnecting = { server, reconnectId };
}

/** The reconnect held for the sign-in step at `server`, taken once as the step opens (one
 * with no server too, which goes back to the first step): a sign-in step a link opened, or
 * one for another server, finds none, and a later one in the same flow finds none either. */
export function takeReconnect(server: string | null): string | undefined {
  const id = peekReconnect(server);
  reconnecting = null;
  return id;
}

/** The reconnect held for the sign-in step at `server`, left held (`useHandoff`). */
export function peekReconnect(server: string | null): string | undefined {
  return reconnecting && server && sameUrl(reconnecting.server, server)
    ? reconnecting.reconnectId
    : undefined;
}

/**
 * The pairing tokens the connect flow's steps held when a first run ended (`endConnect`):
 * spent, exchanged or kept for a retry. On the web the steps that ending popped stay as
 * Forward entries, and a move through the history (or a reload, then one) mounts them again:
 * their `/connect` takes such a token for no link (`connect/index.tsx`), so it is never
 * exchanged again (fe#357). Kept past the flow (`dropConnectHandoffs` leaves them: the
 * entries outlive it), as SHA-256 digests only, never the token: in memory, and on the web in
 * this tab's `sessionStorage` too, so a page load of one of the tab's entries finds it.
 */
const endedTokens = new Set<string>();
const ENDED_KEY = 'audiosilo.endedLinkTokens';
/** The digests kept in the tab, newest last: a tab ends few first runs. */
const ENDED_KEEP = 20;
let endedLoaded = false;

function endedStore(): Storage | null {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    // A browser that refuses storage (some private modes) keeps them in memory only.
    return null;
  }
}

function tokenDigest(token: string): string {
  return toHex(sha256(utf8(token)));
}

function loadEndedTokens(): void {
  if (endedLoaded) return;
  endedLoaded = true;
  try {
    const kept: unknown = JSON.parse(endedStore()?.getItem(ENDED_KEY) ?? '[]');
    if (Array.isArray(kept)) {
      for (const digest of kept) if (typeof digest === 'string') endedTokens.add(digest);
    }
  } catch {
    // Unreadable: nothing was kept.
  }
}

/** A first run ended with these pairing tokens on its steps (`endedTokens`). */
export function endLinkTokens(tokens: Iterable<string>): void {
  loadEndedTokens();
  let added = false;
  for (const token of tokens) {
    const digest = tokenDigest(token);
    endedTokens.delete(digest);
    endedTokens.add(digest);
    added = true;
  }
  if (!added) return;
  try {
    endedStore()?.setItem(ENDED_KEY, JSON.stringify([...endedTokens].slice(-ENDED_KEEP)));
  } catch {
    // Full or refused: memory still has them for this page.
  }
}

/** Whether pairing token `token` was on a step of a first run that has ended. */
export function linkTokenEnded(token: string | undefined): boolean {
  if (!token) return false;
  loadEndedTokens();
  return endedTokens.has(tokenDigest(token));
}

/** Tests: forget the ended tokens, in memory and in the tab. */
export function resetEndedLinkTokensForTests(): void {
  endedTokens.clear();
  endedLoaded = false;
  try {
    endedStore()?.removeItem(ENDED_KEY);
  } catch {
    // Refused storage holds nothing.
  }
}

/** The connect flow was left (its layout's cleanup): a reconnect a scanner or the sign-in
 * step was opened for, a scanned code or an invite's code held, and nothing took, goes with
 * it, so none waits for a later flow (a scanner or a sign-in step a link opens, the same
 * code again). */
export function dropConnectHandoffs(): void {
  held = null;
  unanswered.clear();
  scanFor = undefined;
  scanned = null;
  reconnecting = null;
}
