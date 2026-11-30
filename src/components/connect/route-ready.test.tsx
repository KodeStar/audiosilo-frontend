import { renderRouter } from 'expo-router/testing-library';

import { endConnect } from '@/components/connect/finish-connect';
import {
  nav,
  realRouteTree,
  rootRoutes,
  routeInfo,
  router,
  stackRoutes,
} from '@/testing/route-tree';

// Its own file: each test starts cold (see route-tree-cold.test.tsx).
const connectRoutes = () => stackRoutes('connect');

const mount = (url: string) =>
  renderRouter(realRouteTree(), { initialUrl: url }) as unknown as Promise<unknown>;

it('the first sign-in replaces itself with the ready screen, inside onboarding', async () => {
  await mount('/connect');
  await nav(() => router.push('/connect/sign-in'));
  await nav(() => router.replace({ pathname: '/connect/ready', params: { connection: 'c' } }));
  expect(rootRoutes()).toEqual(['(app)', 'connect']);
  expect(connectRoutes()).toEqual(['index', 'ready']);
  expect(routeInfo().params).toMatchObject({ connection: 'c' });
});

// fe#299: a scan from the first sign-in step replaced the scanner with a `/connect` of its
// own over that step; "Your library is ready." keeps only the first step under it, so Back
// never returns to the spent sign-in step.
it.each([
  ['a sign-in', ['/connect/sign-in']],
  [
    "a scan from the sign-in step (the scanner replaced by the code's /connect)",
    ['/connect/sign-in', '/connect/scan'],
  ],
])('ends the first run over the first step only, after %s', async (_, steps) => {
  await mount('/connect');
  for (const step of steps) await nav(() => router.push(step));
  if (steps.length > 1) {
    await nav(() => router.replace({ pathname: '/connect', params: { token: 't' } }));
  }
  await nav(() => endConnect('c', undefined, true));
  expect(connectRoutes()).toEqual(['index', 'ready']);
  expect(routeInfo().params).toMatchObject({ connection: 'c' });
});

it('ends a first run a link opened on the sign-in step on the ready screen alone', async () => {
  await mount('/connect/sign-in');
  await nav(() => endConnect('c', undefined, true));
  expect(connectRoutes()).toEqual(['ready']);
});

// fe#357: a first step that is spent itself is no step to go Back to. The flow opened on the
// sign-in step (its code or reconnect spent), or on a pairing link's /connect still holding
// the token a reload would exchange again: the ready screen is the flow's only step, and Back
// leaves the flow.
it.each([
  [
    'a link opened the sign-in step, then a scan from it',
    '/connect/sign-in',
    ['/connect/scan'],
    { pathname: '/connect', params: { token: 't' } },
  ],
  [
    "a pairing link's /connect kept its token, then the sign-in step",
    '/connect?token=t',
    ['/connect/sign-in'],
    null,
  ],
] as const)(
  'ends the first run on the ready screen alone when %s',
  async (_, url, steps, replace) => {
    await mount(url);
    for (const step of steps) await nav(() => router.push(step));
    if (replace) await nav(() => router.replace(replace));
    await nav(() => endConnect('c', undefined, true));
    expect(connectRoutes()).toEqual(['ready']);
    expect(routeInfo().params).toMatchObject({ connection: 'c' });
    await nav(() => router.back());
    expect(rootRoutes()).toEqual(['(app)']);
  },
);

// A dead link's token has left the address (`router.setParams`): that /connect still works,
// so the ready screen sits over it, as over a /connect the listener opened.
it("ends the first run over a pairing link's /connect once its token has gone", async () => {
  await mount('/connect?token=t');
  await nav(() => router.setParams({ token: undefined }));
  await nav(() => router.push('/connect/sign-in'));
  await nav(() => endConnect('c', undefined, true));
  expect(connectRoutes()).toEqual(['index', 'ready']);
});

it('"Browse the library" leaves ONE (app) under the stack, on the Library', async () => {
  await mount('/connect');
  await nav(() => router.replace({ pathname: '/connect/ready', params: { connection: 'c' } }));
  await nav(() => router.dismissTo('/library'));
  expect(rootRoutes()).toEqual(['(app)']);
  expect(routeInfo().pathname).toBe('/library');
});

it('"Another server" from a reconnect sign-in opened over the app lands on the first step', async () => {
  await mount('/');
  await nav(() => router.push('/connect/sign-in'));
  await nav(() => router.dismissTo('/connect'));
  expect(rootRoutes()).toEqual(['(app)', 'connect']);
  expect(connectRoutes()).toEqual(['index']);
  expect(routeInfo().pathname).toBe('/connect');
});
