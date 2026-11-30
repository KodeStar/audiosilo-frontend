import { useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';

import { ConnectStart } from '@/components/connect/connect-start';
import { linkTokenEnded } from '@/components/connect/invite-handoff';
import { oidcReturnOrigin } from '@/components/connect/oidc-sign-in';
import { setConnectForNewProfile } from '@/components/profiles/connect-intent';
import { LeaveOnboarding, leaveOnboarding } from '@/components/shell/leave-onboarding';
import { useRouteParams } from '@/lib/route-params';
import { useSession } from '@/stores/session';

/**
 * `/connect`, the first step. An authenticated user can still reach it to ADD another
 * server: the entry point passes ?add=1, a QR/invite carries ?token=, the server's return
 * from a single sign-on carries ?oidc= (server#235), and the sign-in step is mid-flow
 * (pendingServerUrl set). Otherwise they're bounced home. Decided here,
 * from this route's own params (see the note in `_layout.tsx`):
 *
 * - when the screen opens, and
 * - when it is back on top (back from "Your library is ready.", or from a sign-in that
 *   finished), never while another screen of the flow is over it: a sign-in finishing
 *   on top makes the session authenticated and clears the pending address, and a bounce
 *   then would leave onboarding before the flow reaches "Your library is ready.".
 */
export default function ConnectRoute() {
  const status = useSession((s) => s.status);
  const pendingServerUrl = useSession((s) => s.pendingServerUrl);
  const { add, token, profile, oidc } = useRouteParams<{
    add?: string;
    token?: string;
    profile?: string;
    oidc?: string;
  }>();
  // "Add someone" (`profile=new`): the connection this flow makes is a new person's. The
  // intent is the whole flow's, not this screen's params: the QR scan replaces its own
  // screen with another /connect that carries only the link, and "Use another server"
  // comes back here with no params, so neither may clear it. An explicit "Add a server"
  // (`add=1` without it) does, and so does leaving the flow (`connect/_layout.tsx`).
  useEffect(() => {
    if (profile === 'new') setConnectForNewProfile(true);
    else if (add === '1') setConnectForNewProfile(false);
  }, [add, profile]);
  // A token a first run's steps held as it ended (`linkTokenEnded`) is spent: the web's
  // history can mount its step again (Forward from "Your library is ready."), and it opens no
  // link there, so it is never exchanged again (fe#357). Read as the screen opens: the step
  // on screen as the run ends must not change course while it leaves.
  const [spent] = useState(() => (linkTokenEnded(token) ? token : undefined));
  const liveToken = token === spent ? undefined : token;
  // Opened by a link: a pairing token, or the served player's return from a single sign-on.
  const link = !!liveToken || oidcReturnOrigin(oidc) !== null;
  const [bounce] = useState(() => status === 'authenticated' && !add && !link && !pendingServerUrl);
  // A pairing link's flow stays one after its dead token leaves the address (CONNECT-14),
  // and a single sign-on's after `?oidc=1` does (it leaves as the finish starts): the
  // screen must not bounce home while it says why the sign-in failed.
  const [linked, setLinked] = useState(link);
  if (link && !linked) setLinked(true);
  // Only for a listener signed in as the screen opened (adding a server): a first run signed
  // in since, on a later step, has ended, and Back from "Your library is ready." onto this
  // screen leaves the flow as from any other first step (`endConnect`, fe#357).
  const [signedInAtOpen] = useState(status === 'authenticated');
  const holdsLink = linked && signedInAtOpen;
  const shown = useRef(false);
  useFocusEffect(
    useCallback(() => {
      const s = useSession.getState();
      if (
        shown.current &&
        s.status === 'authenticated' &&
        !add &&
        !liveToken &&
        !holdsLink &&
        !s.pendingServerUrl
      ) {
        leaveOnboarding();
      }
      shown.current = true;
    }, [add, liveToken, holdsLink]),
  );
  if (bounce) return <LeaveOnboarding />;
  return <ConnectStart />;
}
