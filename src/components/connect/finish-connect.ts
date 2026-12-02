import { router } from 'expo-router';

import { setAddressPick, useAddressRoute } from '@/api/address-route';
import { keptSetRefused } from '@/api/connect-client';
import type { AuthSession, ServerAddresses } from '@/api/types';
import { KIDS_PATH } from '@/components/kids/kids-model';
import { connectForNewProfile, mayAddPerson } from '@/components/profiles/connect-intent';
import { leaveOnboarding } from '@/components/shell/leave-onboarding';
import i18n from '@/i18n';
import { isKidAccount } from '@/lib/account';
import { connectionIdOf, priorConnection } from '@/lib/connection-id';
import { knownServer } from '@/lib/known-servers';
import { bookHref, type ConnectBook } from '@/lib/paths';
import { currentNavState, type NavRoute, popTabToRoot, stackRoutesOf } from '@/lib/root-stack';
import { type ProxyHeaders, proxyOriginChoices, sameProxyHeaders } from '@/lib/proxy-headers';
import { isHttpsUpgrade, mergeAddresses } from '@/lib/server-address';
import {
  activeProfile,
  DEFAULT_BEDTIME,
  isKidsAccount,
  placeConnection,
  profileOf,
  setProfileKids,
  staleToRetire,
  switchProfile,
  useProfiles,
} from '@/stores/profiles';
import { sessionHydrateFailed, staleIdentities, useSession } from '@/stores/session';

import { isFirstConnection, reconnectFor, repairPlan } from './connect-model';
import { endLinkTokens } from './invite-handoff';

/** The "Your library is ready." route for a connection. */
export function readyHref(connectionId: string) {
  return { pathname: '/connect/ready', params: { connection: connectionId } } as const;
}

/**
 * The end of every way into a server (a pairing link or QR, an invite code, a password,
 * single sign-on, the demo): store the connection, then show "Your library is ready." when it is the
 * device's first (not for a kid's account, which goes straight to kids mode), else go
 * straight back to the app (`leaveOnboarding`).
 *
 * `serverUrl` is the address the sign-in started at. `repairPlan` chooses the saved URL
 * using the account and the address that answered. `linkAddresses`
 * is what the pairing link (`parsePairingScan`) or the redeem payload carried; merged
 * here with the session's own (`mergeAddresses`: the answer's `away` wins, a `home` only
 * the link knew is kept, since an answer read through the away address cannot know it).
 * Both arrive cleaned (the pairing parser, the client). `name` is the server's own
 * name when the flow knows it (the probe, the redeem payload), so a connection made by a
 * link is not named after its host. `reconnectId` is the connection the reconnect banner
 * started this for: it still counts only when the server that answered is that
 * connection's, or that server reset (`reconnectFor`, fe#298). `answeredAt` is one of the
 * connection's own addresses that answered
 * for this sign-in when it isn't `serverUrl` (a pairing link's plain-http home, after its
 * https base could not connect): it becomes the connection's address pick before anything
 * else is sent, so the first requests go where the server answers; the address runner
 * checks it as for any home pick (and leaves it on another network). It becomes the
 * connection's `serverUrl`, the address used when home is not an option, only as the paired
 * URL another person's connection, the remembered server or a reset lends
 * (`lentUrlAfterSignIn`); the signer's own connection keeps the one it saved (`repairPlan`).
 * `book` is the book the link asked to open (the admin console's "Listen in player"): the
 * flow ends on its page instead, first connection or not. `carried` is the proxy headers set (fe#167) the
 * successful exchange or sign-in went out with (`connectClientFor`): kept as its origin's
 * set only when it is the one typed on the connect screen (`pendingProxyHeaders`), never a
 * kept set written back, and never over a set a full account here reaches when the sign-in is
 * a demo or a kid's account (`setSession` decides, `mayReplaceProxySet`). A kid's account in
 * that place has the kept set probed first (`keptSetRefused`): one the proxy refuses leaves
 * the kid on the typed set for this sign-in, and kids mode and the shell ask a grown-up to
 * update the address's set (`useProxyNotice`).
 */
export async function finishConnect(input: {
  serverUrl: string;
  session: AuthSession;
  linkAddresses?: ServerAddresses;
  name?: string;
  reconnectId?: string;
  answeredAt?: string;
  book?: ConnectBook;
  carried?: ProxyHeaders;
}): Promise<string> {
  const serverId = input.session.server_id;
  // The connections first, when they never loaded (a failed session read leaves the
  // connect screen up): whose sign-in this is is read from them, and an unread list would
  // take a re-pair for a new connection (`placeConnection` would pull it out of its
  // person's profile, their PIN with it, into the one listening).
  if (sessionHydrateFailed()) await useSession.getState().hydrate();
  // The remembered server, for a sign-in again after signing out (`repairPlan`).
  const known = await knownServer(serverId);
  const { connections, setSession } = useSession.getState();
  const first = isFirstConnection(connections);
  // Still a reconnect of the banner's connection? Decided by the server that answered, not
  // the address (fe#298).
  const signedInAt = input.answeredAt ?? input.serverUrl;
  const reconnectId = reconnectFor(
    input.reconnectId,
    { serverId, username: input.session.user.username, base: signedInAt },
    connections,
  );
  const answer = mergeAddresses(input.linkAddresses, input.session.addresses);
  const plan = repairPlan({
    pending: input.serverUrl,
    answeredAt: input.answeredAt,
    serverId,
    connections,
    reconnectId,
    answer,
    known,
    userId: input.session.user.id,
    username: input.session.user.username,
  });
  const newPerson = connectForNewProfile();
  // A connection the device already had (a re-pair) keeps its person; read before the
  // session adds a new one (the profiles reconcile places it at once).
  const existing = priorConnection(
    connections,
    serverId,
    input.session.user.id,
    input.session.user.username,
  );
  // A server that was reset (another server_id at this address): only the stale identity
  // of the person signing in is retired, and the new connection takes its place in their
  // profile; anyone else's stays for them (`staleToRetire`). At a home-network address only
  // the reconnect's own is (`staleIdentities`: another box can answer there). A reconnect
  // `reconnectFor` declined (another server, as someone else) retires nothing (fe#298).
  const declined = input.reconnectId !== undefined && reconnectId === undefined;
  const retire =
    existing || declined
      ? []
      : staleToRetire(
          staleIdentities(
            connections,
            serverId,
            plan.staleAt ? [plan.serverUrl, plan.staleAt] : plan.serverUrl,
            reconnectId !== undefined ? [reconnectId] : [],
          ).map((c) => c.id),
          useProfiles.getState(),
          { reconnectId, newPerson },
        );
  const replaced = retire[0];
  const hadProfile = existing
    ? profileOf(existing.id)
    : replaced !== undefined
      ? profileOf(replaced)
      : null;
  // Kids mode signs in again only as a connection this device has (a re-pair, or the
  // child's own identity on a server that was reset, keeps its person): anyone or anything
  // new would join or replace the child's profile without a grown-up (`mayAddPerson`;
  // "Who's listening?" disables "Add someone" the same way).
  if ((newPerson || (!existing && replaced === undefined)) && !mayAddPerson()) {
    throw new Error(i18n.t('profiles.add.chooseAdult'));
  }
  // The address that answered is the pick BEFORE the session is stored: storing it tells
  // every store at once (and the screens render), so nothing goes to `serverUrl` first.
  // Under the id `setSession` gives the connection (the prior one's, else `connectionIdOf`).
  const pickId = existing?.id ?? connectionIdOf(serverId, input.session.user.id);
  // The proxy headers this sign-in may keep (fe#167), only ever a set typed on the connect
  // screen: the one the sign-in got in with, else one typed for another of this server's
  // addresses (typed for its away address, signed in at home). There is one set per origin on
  // the device (fe#295): a kept one that carried the sign-in is kept already, and is never
  // written back (it may have been removed or changed on purpose while the sign-in was on its
  // way). Whether it replaces a kept set is `setSession`'s to decide, against the list as
  // stored (another tab's full account counts): a typed one that was never sent proved
  // nothing, and a demo or a kid's account never replaces one a full account here reaches
  // (`mayReplaceProxySet`). A sign-in never removes one.
  const { pendingProxyHeaders: typed, proxySets } = useSession.getState();
  const gotIn = sameProxyHeaders(input.carried, typed);
  const proxyHeaders =
    typed && (gotIn || proxyOriginChoices(plan, input.serverUrl).includes(typed.origin))
      ? typed
      : undefined;
  // A kid's set that got in where another set is kept: the kept one is asked of the proxy
  // first, so a stale one does not leave the kid on headers the proxy turns away. Asked even
  // where this tab sees no full account reaching the address: whether the kid may replace the
  // set is `setSession`'s to decide, against the list as stored (another tab's sign-in
  // counts), so its answer must be in hand by then.
  const kept = proxyHeaders ? proxySets[proxyHeaders.origin] : undefined;
  const keptRefused =
    proxyHeaders &&
    kept &&
    gotIn &&
    isKidAccount(input.session.user) &&
    !sameProxyHeaders(kept, proxyHeaders) &&
    (await keptSetRefused(kept))
      ? kept
      : undefined;
  // A sign-in at an HTTPS home can keep an HTTP paired URL. Start at the address
  // that just authenticated this account. An old HTTP pick also yields to that HTTPS
  // sign-in until the runner checks it for the new session.
  const previousPick = useAddressRoute.getState().picks[pickId];
  const upgradesPick =
    isHttpsUpgrade(plan.serverUrl, signedInAt) ||
    (!!previousPick && isHttpsUpgrade(previousPick, signedInAt));
  const firstPick = input.answeredAt ?? (upgradesPick ? signedInAt : undefined);
  if (firstPick) setAddressPick(pickId, firstPick);
  const id = await setSession({
    serverUrl: plan.serverUrl,
    serverId,
    token: input.session.token,
    user: input.session.user,
    ...(input.name ? { name: input.name } : {}),
    addresses: answer,
    signedInAt,
    resetFrom: plan.resetFrom,
    staleAt: plan.staleAt,
    retire,
    ...(proxyHeaders ? { proxyHeaders, proxyUnsent: !gotIn } : {}),
    ...(keptRefused ? { proxyKeptRefused: keptRefused } : {}),
  }).catch((e: unknown) => {
    // Nothing was stored: a new connection's pick goes with it, and a re-pair's goes
    // back to the one it had. Not over one the runner made meanwhile: after a network move
    // the old pick was checked on the network the device left.
    if (firstPick && useAddressRoute.getState().picks[pickId] === firstPick) {
      setAddressPick(pickId, (existing && previousPick) || null);
    }
    throw e;
  });
  await placeSignedIn(id, hadProfile?.id ?? null, newPerson);
  // A kid's account signed in for the first time on this device starts in kids mode (a
  // re-pair, or a sign-in again after a server reset, keeps what its person had).
  if (!existing && replaced === undefined) kidsOnForKidAccount(id);
  endConnect(id, input.book, first);
  return id;
}

/**
 * Where the connect flow ends for the connection `connectionId` (`finishConnect`, and a
 * link whose user is already signed in here, `useLinkPairing`): the book a link named
 * (`book`, a `dismissTo` of `bookHref`), else "Your library is ready." for the device's
 * `first` connection, else straight back to the app. "Your library is ready." is a
 * grown-up's first run (8b-1, D9): a kid's account (or anyone signing in while kids mode
 * listens) goes straight to kids mode, before any of them.
 */
export function endConnect(connectionId: string, book?: ConnectBook, first = false): void {
  if (activeProfile()?.kids) router.dismissTo(KIDS_PATH);
  else if (book) router.dismissTo(bookHref(connectionId, book.libraryId, book.path));
  else if (first) {
    // Over the flow's first step only: the steps the sign-in took on the way (the sign-in
    // step, and a scan's `/connect` over it) are spent, so Back never returns to one
    // (fe#299). A first step that is spent itself (`firstStepSpent`) is replaced too, so the
    // ready screen is the flow's only step and Back leaves the flow (fe#357). The web keeps
    // the steps a pop leaves as Forward entries, so their tokens are spent too
    // (`endLinkTokens`): Forward onto one exchanges nothing.
    const state = currentNavState();
    const steps = stackRoutesOf('connect', state);
    endLinkTokens(steps.map(tokenOf).filter((token) => token !== null));
    if (popTabToRoot('connect', state) && !firstStepSpent(steps[0])) {
      router.push(readyHref(connectionId));
    } else router.replace(readyHref(connectionId));
  } else leaveOnboarding();
}

/** A connect step's pairing token, as its route holds it, or null. */
function tokenOf(step: NavRoute): string | null {
  const token = (step.params as { token?: unknown } | undefined)?.token;
  return typeof token === 'string' && token ? token : null;
}

/**
 * Whether the connect flow's first step (`root`) is one Back must not return to once a
 * sign-in has finished: any step but `/connect` itself (a link opened the flow on the sign-in
 * step, whose code or reconnect is spent), or a pairing link's `/connect` still holding its
 * token (a link that failed for a reason that can pass keeps it for a reload, which would
 * exchange it again). `/connect` as the listener opened it, or once a dead link's token has
 * left its address, still works: Back there leaves the flow (`connect/index.tsx`).
 */
function firstStepSpent(root: NavRoute | undefined): boolean {
  return !!root && (root.name !== 'index' || tokenOf(root) !== null);
}

/**
 * The profile the connection just signed in belongs to (Phase 8, `src/stores/profiles.ts`):
 * - a NEW connection goes into the active profile, unless that profile already has this
 *   server (another user on it is another person) or the flow was "Add someone": then a
 *   profile of its own, which becomes active (`placeConnection`);
 * - a re-pair keeps the person it had; "Add someone" signing in as a person already on
 *   this device switches to them.
 * A change of person goes through `switchProfile` (the previous person's book unloads).
 */
async function placeSignedIn(
  id: string,
  hadProfileId: string | null,
  newPerson: boolean,
): Promise<void> {
  const before = activeProfile()?.id ?? null;
  const target = hadProfileId
    ? newPerson
      ? hadProfileId
      : null
    : placeConnection(id, { newProfile: newPerson });
  if (target && target !== before) await switchProfile(target);
}

/**
 * Kids mode on for a kid's account at its first placement on this device (Phase 8b-1: the
 * server says `user.member_kind === 'kid'`, a household member): the profile holding
 * `connectionId` turns kids mode on (the first library the account lists, the default
 * bedtime) when it has no kids settings yet and every account it holds is a kid's
 * (`isKidsAccount`: a grown-up's profile that a kid's sign-in joined is never put in kids
 * mode). Allowed with no grown-up on the device (`mayTurnOnKids`' exception: a kid's own
 * phone). A no-op for anyone else, and on a server without household members.
 */
export function kidsOnForKidAccount(connectionId: string): void {
  const { connections } = useSession.getState();
  const conn = connections.find((c) => c.id === connectionId);
  if (!isKidAccount(conn?.user)) return;
  const profile = profileOf(connectionId);
  if (!profile || profile.kids || !isKidsAccount(profile, connections)) return;
  setProfileKids(profile.id, { bedtime: DEFAULT_BEDTIME });
}
