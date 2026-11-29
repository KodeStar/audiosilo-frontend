import { renderRouter } from 'expo-router/testing-library';
import { screen } from '@testing-library/react-native';
import type { ComponentType } from 'react';
import { Text } from 'react-native';

import { useWatchDownloadLink } from '@/components/downloads/use-watch-download-link';

import { openDownloads, openJournal, openSettings, openYou, pushInShell } from '@/lib/open';
import { accountHref, playerHref } from '@/lib/paths';
import { popTabToRoot, pressActiveTab } from '@/lib/root-stack';
import {
  nav,
  navigationRef,
  realRouteTree,
  rootRoutes,
  routeInfo,
  router,
  tabStack,
} from '@/testing/route-tree';

// The You hub is the Me tab's ROOT: every way in (the palette, the profile menu, a book
// section's journal link, from over the full player) lands on that root with the asked
// section, never a second copy of it pushed on the Me stack or on another tab. Settings is
// a page pushed on the current tab.

const mount = (initialUrl: string, routes: Record<string, ComponentType> = {}) =>
  renderRouter({ ...realRouteTree(), ...routes }, { initialUrl }) as unknown as Promise<unknown>;

it('opens the hub from another tab on its root, keeping that tab as it was', async () => {
  await mount('/library');
  await nav(() => router.push('/book/1?connection=c&path=x'));
  await nav(() => openJournal('notes'));
  expect(routeInfo().segments).toEqual(['(app)', '(me)', 'you']);
  expect(routeInfo().params).toEqual({ section: 'journal', tab: 'notes' });
  expect(tabStack('(me)')).toEqual(['you']);
  expect(tabStack('(library)')).toEqual(['library/index', 'book/[libraryId]']);
});

it('moves the hub to a section in place, and pops pages pushed over it', async () => {
  await mount('/you');
  await nav(() => openYou('year'));
  expect(routeInfo().params).toEqual({ section: 'year' });
  expect(tabStack('(me)')).toEqual(['you']);

  await nav(() => router.push('/account?connection=c'));
  await nav(() => openJournal());
  expect(routeInfo().pathname).toBe('/you');
  expect(routeInfo().params).toEqual({ section: 'journal' });
  expect(tabStack('(me)')).toEqual(['you']);
});

it("pops the Me tab's pages when opened from another tab too", async () => {
  await mount('/you');
  await nav(() => router.push('/account?connection=c'));
  await nav(() => navigationRef.dispatch({ type: 'JUMP_TO', payload: { name: '(home)' } }));
  await nav(() => openYou('stats'));
  expect(routeInfo().pathnameWithParams).toBe('/you');
  expect(tabStack('(me)')).toEqual(['you']);
});

it("pops the hub's stack to the root on a second press of its tab, keeping the section", async () => {
  // What `useTabPress` does for the active tab (a navigate to the root's href pushed a
  // second hub over the pages).
  await mount('/you?section=year');
  await nav(() => router.push('/account?connection=c'));
  await nav(() => popTabToRoot('(me)'));
  // On the root already: nothing to pop.
  await nav(() => popTabToRoot('(me)'));
  expect(tabStack('(me)')).toEqual(['you']);
  expect(routeInfo().params).toEqual({ section: 'year' });
});

// fe#252: a router.* call is queued and lands after the next render, so a press read the
// stack before a push made just before it and found nothing to pop. The press's pop joins
// the same queue behind the push, so the page never lands.
it('pops a page pushed just before the press of its tab, before it shows', async () => {
  await mount('/you?section=year');
  const seen: string[][] = [];
  const stop = navigationRef.addListener('state', () => seen.push(tabStack('(me)')));
  await nav(() => {
    router.push('/account?connection=c');
    pressActiveTab('(me)');
  });
  stop();
  expect(tabStack('(me)')).toEqual(['you']);
  expect(seen).not.toContainEqual(['you', 'account']);
  expect(routeInfo().params).toEqual({ section: 'year' });
});

// What `pressActiveTab` leans on: at a root, a POP_TO_TOP addressed to the stack's own key
// changes nothing and warns of nothing (an expo-router upgrade that stops handling it as a
// no-op fails here).
it('does nothing on a press at the root, and leaves a page pushed right after it', async () => {
  await mount('/you?section=year');
  const error = jest.spyOn(console, 'error').mockImplementation(() => {});
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const before = navigationRef.getRootState();
    await nav(() => pressActiveTab('(me)'));
    expect(navigationRef.getRootState()).toBe(before);
    expect(error).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    // No window after the press in which a push is taken back.
    await nav(() => router.push('/account?connection=c'));
    expect(tabStack('(me)')).toEqual(['you', 'account']);
  } finally {
    error.mockRestore();
    warn.mockRestore();
  }
});

it('opens the hub from over the full player in the one shell underneath', async () => {
  await mount('/library');
  await nav(() => router.push(playerHref('c', 1, 'x')));
  // A book section's "See all in your journal".
  await nav(() => openJournal('bookmarks'));
  expect(rootRoutes()).toEqual(['(app)']);
  expect(routeInfo().segments).toEqual(['(app)', '(me)', 'you']);
  expect(routeInfo().params).toEqual({ section: 'journal', tab: 'bookmarks' });
});

function WatchLinkScreen() {
  const link = useWatchDownloadLink();
  return <Text>{link?.watch ?? 'Default account'}</Text>;
}

const mountWatchLink = (initialUrl: string) =>
  mount(initialUrl, { '(app)/(offline)/downloads': WatchLinkScreen });

it('consumes each Downloads link on its own tab and holds its account only for the visit', async () => {
  await mountWatchLink('/library');
  await nav(() => router.push('/book/1?connection=c&path=x'));
  await nav(() => openDownloads('srv.7'));
  expect(routeInfo().pathnameWithParams).toBe('/downloads');
  expect(screen.getByText('srv.7')).toBeTruthy();
  expect(tabStack('(offline)')).toEqual(['downloads']);
  expect(tabStack('(library)')).toEqual(['library/index', 'book/[libraryId]']);

  await nav(() => router.push('/account?connection=c'));
  await nav(() => openDownloads('two.9'));
  expect(screen.getByText('two.9')).toBeTruthy();
  expect(routeInfo().pathnameWithParams).toBe('/downloads');
  expect(tabStack('(offline)')).toEqual(['downloads']);
  await nav(() => openDownloads('two.9'));
  expect(screen.getByText('two.9')).toBeTruthy();
  expect(tabStack('(offline)')).toEqual(['downloads']);

  await nav(() => navigationRef.dispatch({ type: 'JUMP_TO', payload: { name: '(home)' } }));
  await nav(() => navigationRef.dispatch({ type: 'JUMP_TO', payload: { name: '(offline)' } }));
  expect(screen.getByText('Default account')).toBeTruthy();
  expect(routeInfo().pathnameWithParams).toBe('/downloads');
});

it('keeps the linked account across a page opened over Downloads and back', async () => {
  await mountWatchLink('/library');
  await nav(() => openDownloads('two.9'));
  await nav(() => pushInShell(accountHref('two.9')));
  expect(tabStack('(offline)')).toEqual(['downloads', 'account']);
  await nav(() => router.back());
  expect(screen.getByText('two.9')).toBeTruthy();
  expect(routeInfo().pathnameWithParams).toBe('/downloads');
});

it('consumes a cold watch link and keeps the selected account on screen', async () => {
  await mountWatchLink('/downloads?watch=two.9&at=1');
  expect(screen.getByText('two.9')).toBeTruthy();
  expect(routeInfo().pathnameWithParams).toBe('/downloads');
});

it('pushes Settings on the current tab, and only moves the pane when already there', async () => {
  await mount('/library');
  await nav(() => openSettings());
  expect(routeInfo().segments).toEqual(['(app)', '(library)', 'settings']);
  await nav(() => openSettings('accounts'));
  expect(tabStack('(library)')).toEqual(['library/index', 'settings']);
  expect(routeInfo().params).toEqual({ section: 'accounts' });
  // The gear again: stays put.
  await nav(() => openSettings());
  expect(tabStack('(library)')).toEqual(['library/index', 'settings']);
  await nav(() => router.back());
  expect(routeInfo().pathname).toBe('/library');
});

it('opens Settings from over the full player in the shell underneath', async () => {
  await mount('/search');
  await nav(() => router.push(playerHref('c', 1, 'x')));
  await nav(() => openSettings('sleep'));
  expect(rootRoutes()).toEqual(['(app)']);
  expect(routeInfo().segments).toEqual(['(app)', '(search)', 'settings']);
  expect(routeInfo().params).toEqual({ section: 'sleep' });
});
