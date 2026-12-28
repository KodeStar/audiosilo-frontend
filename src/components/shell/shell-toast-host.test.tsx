import { act, render, screen } from '@testing-library/react-native';

import { usePlayerSheets } from '@/components/player/player-sheets';
import { dismissToast, toast } from '@/components/ui/toast';
import { setFontScale } from '@/testing/font-scale';

import { setPlayerHeader, setPlayerTransport, useShellMetrics } from './shell-metrics';
import { ShellToastHost } from './shell-toast-host';

let mockSegments: string[] = [];
jest.mock('expo-router', () => ({ useSegments: () => mockSegments }));
jest.mock('@/lib/layout', () => ({ useLayout: () => 'phone' }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 59, bottom: 34, left: 0, right: 0 }),
  useSafeAreaFrame: () => ({ x: 0, y: 0, width: 390, height: 844 }),
}));
jest.mock('@/playback/store', () => ({ usePlayer: () => true }));

let id = 0;
beforeEach(() => useShellMetrics.setState({ edges: { bar: 83 }, playerHeader: undefined }));
beforeEach(() => setPlayerTransport(undefined));
afterEach(async () => {
  await act(async () => {
    dismissToast(id);
    usePlayerSheets.getState().close();
  });
  await setFontScale(1);
});

const PLAYER = ['player'];
const HOME = ['(app)', '(home)'];

/** Where the toasts sit on the route `segments`, the player's header ending at 118. */
async function placeOf(segments: string[], fontScale: number) {
  await showToast(segments, fontScale);
  return place();
}

async function showToast(segments: string[], fontScale: number) {
  mockSegments = segments;
  await setFontScale(fontScale);
  setPlayerHeader(118);
  await render(<ShellToastHost />);
  await act(async () => {
    id = toast({ title: 'Bookmark added' });
  });
}

function place() {
  const { top, bottom } = screen.getByLabelText('Notifications').props.style;
  return { top, bottom };
}

// fe#724: the player's controls and the toast grow with the text, so one at the bottom of the
// player covered the play button.
it('puts a toast below the player header under large text', async () => {
  expect(await placeOf(PLAYER, 2)).toEqual({ top: 130, bottom: undefined });
});

// fe#740: scrolling brings the play button up under the header, where the toast was.
it('moves to the bottom once there is more room under the play button', async () => {
  setPlayerTransport({ top: 900, bottom: 980 }); // The test window is 1334 high.
  await showToast(PLAYER, 2);
  expect(place()).toEqual({ top: 130, bottom: undefined });
  await act(async () => setPlayerTransport({ top: 40, bottom: 120 }));
  expect(place()).toEqual({ top: undefined, bottom: 50 });
});

// Below the header it covered the sheet's title row, its Close included.
it('keeps it at the bottom while a sheet of the player is open', async () => {
  usePlayerSheets.getState().openSheet('chapters');
  expect(await placeOf(PLAYER, 2)).toEqual({ top: undefined, bottom: 50 });
});

it('keeps it at the bottom of the player at the default text size', async () => {
  expect(await placeOf(PLAYER, 1)).toEqual({ top: undefined, bottom: 50 });
});

it('keeps it above the tab bar where the player is not on top', async () => {
  expect(await placeOf(HOME, 2)).toEqual({ top: undefined, bottom: 95 });
});
