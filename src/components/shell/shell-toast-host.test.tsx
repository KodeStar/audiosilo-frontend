import { act, render, screen } from '@testing-library/react-native';

import { dismissToast, toast } from '@/components/ui/toast';

import { setPlayerHeader, useShellMetrics } from './shell-metrics';
import { ShellToastHost } from './shell-toast-host';

let mockPathname = '/player';
jest.mock('expo-router', () => ({
  usePathname: () => mockPathname,
  useSegments: () => (mockPathname === '/player' ? ['player'] : ['(app)', '(home)']),
}));
jest.mock('@/lib/layout', () => ({ useLayout: () => 'phone' }));
let mockLarge = false;
jest.mock('@/lib/text-scale', () => ({
  ...jest.requireActual('@/lib/text-scale'),
  useLargeText: () => mockLarge,
}));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 59, bottom: 34, left: 0, right: 0 }),
  useSafeAreaFrame: () => ({ x: 0, y: 0, width: 390, height: 844 }),
}));
jest.mock('@/playback/store', () => ({ usePlayer: () => true }));

let id = 0;
beforeEach(() => useShellMetrics.setState({ edges: { bar: 83 }, playerHeader: undefined }));
afterEach(async () => {
  await act(async () => dismissToast(id));
});

/** Where the toasts sit on `pathname`, the player's header measured under it or not. */
async function placeOf(pathname: string, large: boolean) {
  mockPathname = pathname;
  mockLarge = large;
  setPlayerHeader(118);
  await render(<ShellToastHost />);
  await act(async () => {
    id = toast({ title: 'Bookmark added' });
  });
  const { top, bottom } = screen.getByLabelText('Notifications').props.style;
  return { top, bottom };
}

// fe#724: the player's controls and the toast grow with the text, so one at the bottom of the
// player covered the play button.
it('puts a toast below the player header under large text', async () => {
  expect(await placeOf('/player', true)).toEqual({ top: 130, bottom: undefined });
});

it('keeps it at the bottom of the player at the default text size', async () => {
  expect(await placeOf('/player', false)).toEqual({ top: undefined, bottom: 50 });
});

it('keeps it above the tab bar where the player is not on top', async () => {
  expect(await placeOf('/', true)).toEqual({ top: undefined, bottom: 95 });
});
