import { act, render, screen } from '@testing-library/react-native';
import { Suspense } from 'react';

import type { User } from '@/api/types';
import { useSession } from '@/stores/session';

let mockParams: Record<string, string> = {};
// The last focus effect: calling it again is the screen coming back on top.
let mockRefocus: (() => void) | null = null;
const mockLeave = jest.fn();
jest.mock('expo-router', () => ({
  useLocalSearchParams: () => mockParams,
  useFocusEffect: (cb: () => void) => {
    const { useEffect } = jest.requireActual('react');
    useEffect(() => {
      mockRefocus = cb;
      cb();
    }, [cb]);
  },
  Redirect: ({ href }: { href: string }) => {
    const { Text: T } = jest.requireActual('react-native');
    return <T>{`redirect ${href}`}</T>;
  },
}));
jest.mock('@/components/shell/leave-onboarding', () => ({
  leaveOnboarding: () => mockLeave(),
  LeaveOnboarding: () => {
    const { Text: T } = jest.requireActual('react-native');
    return <T>left onboarding</T>;
  },
}));
jest.mock('@/components/connect/connect-start', () => ({
  ConnectStart: () => {
    const { Text: T } = jest.requireActual('react-native');
    return <T>first step</T>;
  },
}));
jest.mock('@/components/connect/sign-in-step', () => ({
  SignInStep: ({
    server,
    reconnectId,
    initialCode,
  }: {
    server: string;
    reconnectId?: string;
    initialCode?: string;
  }) => {
    const { Text: T } = jest.requireActual('react-native');
    return (
      <T>{`sign in ${server} ${reconnectId ?? ''}${initialCode ? ` code ${initialCode}` : ''}`}</T>
    );
  },
}));
jest.mock('@/components/connect/ready-screen', () => ({
  ReadyScreen: ({ name }: { name: string }) => {
    const { Text: T } = jest.requireActual('react-native');
    return <T>{`ready ${name}`}</T>;
  },
}));
// The page's own server (`productionWebOrigin`): null in the app and under Metro.
let mockServed: string | null = null;
jest.mock('@/lib/base-url', () => ({
  ...jest.requireActual('@/lib/base-url'),
  productionWebOrigin: () => mockServed,
}));
jest.mock('@/api/provider', () => ({
  ConnectionScope: ({ children }: { children: unknown }) => children,
  useCid: (id?: string) => id ?? '',
}));

/* eslint-disable import/first */
import ConnectRoute from '@/app/connect/index';
import ReadyRoute from '@/app/connect/ready';
import SignInRoute from '@/app/connect/sign-in';
import {
  endLinkTokens,
  holdInvite,
  holdReconnect,
  takeInviteCode,
} from '@/components/connect/invite-handoff';
/* eslint-enable import/first */

const user = { id: 1, username: 'u', role: 'user' } as User;
const signedIn = (pending: string | null = null) =>
  useSession.setState({
    status: 'authenticated',
    connections: [{ id: 'c1', serverUrl: 'https://a', name: 'Hearthside', token: 't', user }],
    defaultConnectionId: 'c1',
    pendingServerUrl: pending,
    user,
  });
const signedOut = (pending: string | null = null) =>
  useSession.setState({
    status: 'unauthenticated',
    connections: [],
    defaultConnectionId: null,
    pendingServerUrl: pending,
    user: null,
  });

beforeEach(() => {
  mockParams = {};
  mockServed = null;
  mockLeave.mockClear();
});

describe('/connect', () => {
  it('bounces a signed-in listener with nothing to add', async () => {
    signedIn();
    await render(<ConnectRoute />);
    expect(screen.getByText('left onboarding')).toBeTruthy();
  });

  it('stays for ?add=1, a pairing token, or a sign-in mid-flow', async () => {
    signedIn();
    mockParams = { add: '1' };
    await render(<ConnectRoute />);
    expect(screen.getByText('first step')).toBeTruthy();
    mockParams = { token: 't' };
    await render(<ConnectRoute />);
    expect(screen.getByText('first step')).toBeTruthy();
    mockParams = {};
    await act(async () => signedIn('https://b'));
    await render(<ConnectRoute />);
    expect(screen.getByText('first step')).toBeTruthy();
  });

  it('does not bounce when a sign-in finishes on top of it (the flow goes on to "ready")', async () => {
    signedOut('https://a');
    await render(<ConnectRoute />);
    await act(async () => signedIn(null));
    expect(screen.getByText('first step')).toBeTruthy();
    expect(mockLeave).not.toHaveBeenCalled();
  });

  it('back on top while signed in with nothing to add (back from "ready"): leaves', async () => {
    signedOut('https://a');
    await render(<ConnectRoute />);
    expect(mockLeave).not.toHaveBeenCalled();
    await act(async () => signedIn(null));
    await act(async () => mockRefocus?.());
    expect(mockLeave).toHaveBeenCalledTimes(1);
  });

  // CONNECT-14: a dead link's token leaves the params; the screen stays to say why.
  it('stays signed in after a pairing link drops its dead token', async () => {
    signedIn();
    mockParams = { token: 'used' };
    const r = await render(<ConnectRoute />);
    mockParams = {};
    await r.rerender(<ConnectRoute />);
    await act(async () => mockRefocus?.());
    expect(screen.getByText('first step')).toBeTruthy();
    expect(mockLeave).not.toHaveBeenCalled();
  });

  // fe#357: a first run's dead link, then a sign-in on the next step: "Your library is ready."
  // sits over this screen, and Back from it onto this screen leaves the flow.
  it.each<Record<string, string>>([{ token: 'used' }, { oidc: '1' }])(
    'leaves on Back from "ready" when a first run signed in after its link (%o) went',
    async (link) => {
      signedOut();
      mockServed = 'https://a';
      mockParams = link;
      const r = await render(<ConnectRoute />);
      mockParams = {};
      await r.rerender(<ConnectRoute />);
      await act(async () => signedIn(null));
      expect(mockLeave).not.toHaveBeenCalled();
      await act(async () => mockRefocus?.());
      expect(mockLeave).toHaveBeenCalledTimes(1);
    },
  );

  // fe#357: the web's Forward from "ready" mounts a first run's spent step again (its
  // history snapshot); its token opens no link, so it is never exchanged a second time.
  it("bounces a step mounted again with a first run's spent token", async () => {
    endLinkTokens(['spent']);
    signedIn();
    mockParams = { token: 'spent' };
    await render(<ConnectRoute />);
    expect(screen.getByText('left onboarding')).toBeTruthy();
    mockParams = { token: 'fresh' };
    await render(<ConnectRoute />);
    expect(screen.getByText('first step')).toBeTruthy();
  });

  it('keeps the step on screen as the first run ends where it is', async () => {
    signedOut();
    mockParams = { token: 'pairing' };
    const r = await render(<ConnectRoute />);
    endLinkTokens(['pairing']);
    await act(async () => signedIn(null));
    await r.rerender(<ConnectRoute />);
    expect(screen.getByText('first step')).toBeTruthy();
    expect(mockLeave).not.toHaveBeenCalled();
  });

  // server#235: a single sign-on's return (?oidc=1) for another account, whose param
  // leaves the address as the finish starts; the screen stays to finish or say why.
  it("stays signed in for a single sign-on's return, after ?oidc=1 leaves too", async () => {
    signedIn();
    mockServed = 'https://a';
    mockParams = { oidc: '1' };
    const r = await render(<ConnectRoute />);
    expect(screen.getByText('first step')).toBeTruthy();
    mockParams = {};
    await r.rerender(<ConnectRoute />);
    await act(async () => mockRefocus?.());
    expect(screen.getByText('first step')).toBeTruthy();
    expect(mockLeave).not.toHaveBeenCalled();
  });

  it('bounces ?oidc=1 on a page no single sign-on returns to (the app, Metro)', async () => {
    signedIn();
    mockParams = { oidc: '1' };
    await render(<ConnectRoute />);
    expect(screen.getByText('left onboarding')).toBeTruthy();
  });

  it('back on top mid-way through adding a server: stays', async () => {
    signedIn('https://b');
    await render(<ConnectRoute />);
    await act(async () => mockRefocus?.());
    expect(mockLeave).not.toHaveBeenCalled();
  });
});

describe('/connect/sign-in', () => {
  it('reads the pending address once: signing in clears it without a bounce', async () => {
    signedOut('https://a');
    holdReconnect('https://a', 'c1');
    await render(<SignInRoute />);
    expect(screen.getByText('sign in https://a c1')).toBeTruthy();
    await act(async () => signedIn(null));
    expect(screen.getByText('sign in https://a c1')).toBeTruthy();
  });

  it('re-pairs the reconnect held in memory for its server, once (fe#298)', async () => {
    signedOut('https://a');
    holdReconnect('https://a', 'c1');
    const first = await render(<SignInRoute />);
    expect(screen.getByText('sign in https://a c1')).toBeTruthy();
    await first.unmount();
    // Taken once: the step opened again (a link, Back and forward) re-pairs nothing.
    await render(<SignInRoute />);
    expect(screen.getByText('sign in https://a')).toBeTruthy();
  });

  it('never re-pairs from the route: a `?reconnect=` link names no connection (fe#298)', async () => {
    signedOut('https://a');
    mockParams = { reconnect: 'c1' };
    await render(<SignInRoute />);
    expect(screen.getByText('sign in https://a')).toBeTruthy();
  });

  it("never hands a reconnect held for another server to this one's sign-in", async () => {
    signedOut('https://b');
    holdReconnect('https://a', 'c1');
    await render(<SignInRoute />);
    expect(screen.getByText('sign in https://b')).toBeTruthy();
  });

  it("hands a held invite's code to the step for its server (#98)", async () => {
    signedOut('https://a');
    holdInvite({ base: 'https://a', code: 'ABCD-1234' });
    await render(<SignInRoute />);
    expect(screen.getByText('sign in https://a  code ABCD-1234')).toBeTruthy();
  });

  // A render thrown away before it shows (on the web, the route's chunk still loading) runs
  // the screen's first render again: the step that shows still has the pasted invite's code,
  // and only the step on screen takes it.
  it("keeps the invite's code through a first render that is run again", async () => {
    signedOut('https://a');
    holdInvite({ base: 'https://a', code: 'ABCD-1234' });
    let ready = false;
    let open = () => {};
    const loading = new Promise<void>((resolve) => {
      open = () => {
        ready = true;
        resolve();
      };
    });
    const Loading = () => {
      if (!ready) throw loading;
      return null;
    };
    await render(
      <Suspense fallback={null}>
        <SignInRoute />
        <Loading />
      </Suspense>,
    );
    expect(screen.queryByText(/sign in/)).toBeNull();
    await act(async () => open());
    expect(screen.getByText('sign in https://a  code ABCD-1234')).toBeTruthy();
    expect(takeInviteCode('https://a')).toBeUndefined();
  });

  it('goes back to the first step with no server to sign in to', async () => {
    signedOut(null);
    await render(<SignInRoute />);
    expect(screen.getByText('redirect /connect')).toBeTruthy();
  });
});

describe('/connect/ready', () => {
  it('shows the ready screen for the connection', async () => {
    signedIn();
    mockParams = { connection: 'c1' };
    await render(<ReadyRoute />);
    expect(screen.getByText('ready Hearthside')).toBeTruthy();
  });

  it('goes to the app for an unknown connection', async () => {
    signedIn();
    mockParams = { connection: 'gone' };
    await render(<ReadyRoute />);
    expect(screen.getByText('left onboarding')).toBeTruthy();
  });
});
