/**
 * @jest-environment ./src/testing/jsdom-environment.js
 */

import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { Platform } from 'react-native';
import {
  createGestureController,
  fireGestureHandler,
  getByGestureTestId,
} from 'react-native-gesture-handler/jest-utils';

import type { UserStats } from '@/api/types';

import { yearStats } from './year-fixture';

jest.mock('react-native-gesture-handler', () => ({
  ...jest.requireActual('react-native-gesture-handler'),
  GestureDetector: ({ children }: { children: React.ReactNode }) => children,
}));
const mockRouter = { canGoBack: jest.fn(() => true), back: jest.fn(), dismissTo: jest.fn() };
jest.mock('expo-router', () => ({
  router: {
    canGoBack: () => mockRouter.canGoBack(),
    back: () => mockRouter.back(),
    dismissTo: (h: string) => mockRouter.dismissTo(h),
  },
}));
jest.mock('expo-status-bar', () => ({ StatusBar: () => null }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 47, bottom: 34, left: 0, right: 0 }),
}));
jest.mock('@/api/provider', () => ({ useCid: (id?: string) => id ?? 'a' }));
jest.mock('@/stores/session', () => ({
  useSession: (sel: (s: object) => unknown) =>
    sel({ connections: [{ id: 'a', name: 'Hearthside', user: { username: 'alex' } }] }),
  onConnectionRemoved: () => () => {},
}));
jest.mock('@/components/library/book-cover', () => ({
  BookCover: () => null,
  coverSizeFor: () => 640,
  MAX_COVER_SIZE: 640,
}));
const mockShare = jest.fn(async (..._a: unknown[]) => undefined);
jest.mock('./use-share-card', () => ({
  useShareCard: () => ({ busy: false, coversOff: false, share: mockShare }),
}));
let mockSignedOut: { id: string; name: string } | undefined;
jest.mock('@/components/layout/sign-in-again', () => ({
  useSignedOutConnection: () => mockSignedOut,
}));
let mockSupported: boolean | undefined = true;
let mockStats: Record<string, { data?: UserStats; isPaused?: boolean; isError?: boolean }> = {};
// This year's streak and goal: failed, unless a test holds them for the network.
let mockExtras: { data: undefined; isError: boolean; isPaused?: boolean };
jest.mock('@/api/hooks', () => ({
  useServerInfo: () => ({ data: undefined, isError: false }),
  useCapability: () => mockSupported,
  useMyStats: (range: string) => mockStats[range] ?? {},
  useMyListening: () => mockExtras,
  useListeningGoal: () => mockExtras,
}));

/* eslint-disable import/first */
import { YearStoryScreen } from './year-story-screen';
/* eslint-enable import/first */

const os = Platform.OS;
beforeEach(() => {
  jest.clearAllMocks();
  mockSignedOut = undefined;
  mockSupported = true;
  mockExtras = { data: undefined, isError: true };
  mockStats = { year: { data: yearStats() }, '2025': { data: yearStats({ range: '2025' }) } };
});
afterEach(() => {
  Platform.OS = os;
});

describe('YearStoryScreen', () => {
  it('opens on the card it was asked for, of the year asked for', async () => {
    await render(<YearStoryScreen year="2025" card="2" />);
    expect(screen.getByLabelText(/^Card 3 of 8\. Your book of the year\./)).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Share this card' }));
    expect(mockShare).toHaveBeenCalledWith(expect.anything(), {
      fileName: 'audiosilo-2025-03-book.png',
      title: 'My 2025 in listening',
    });
  });

  it('closes back to where it was opened from, else home', async () => {
    await render(<YearStoryScreen />);
    await fireEvent.press(screen.getByRole('button', { name: 'Close the story' }));
    expect(mockRouter.back).toHaveBeenCalled();
    mockRouter.canGoBack.mockReturnValueOnce(false);
    await fireEvent.press(screen.getByRole('button', { name: 'Close the story' }));
    expect(mockRouter.dismissTo).toHaveBeenCalledWith('/');
  });

  it('moves with the arrow keys and closes on Escape on the web', async () => {
    Platform.OS = 'web';
    await render(<YearStoryScreen />);
    const press = (key: string) =>
      act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      });
    await press('ArrowRight');
    expect(screen.getByLabelText(/^Card 2 of 8$/)).toBeTruthy();
    await press('ArrowLeft');
    expect(screen.getByLabelText(/^Card 1 of 8$/)).toBeTruthy();
    await press('Escape');
    expect(mockRouter.back).toHaveBeenCalled();
  });

  it('closes on a pull down, not a short one', async () => {
    await render(<YearStoryScreen />);
    const gesture = getByGestureTestId('year-story-pull');
    expect(gesture.config).toMatchObject({
      activeOffsetYEnd: 24,
      failOffsetXStart: -24,
      failOffsetXEnd: 24,
      runOnJS: true,
    });
    const release = (translationY: number) =>
      act(async () => fireGestureHandler(gesture, [{ translationY }]));
    await release(120);
    expect(mockRouter.back).not.toHaveBeenCalled();
    // A long pull the system took over (a call, Notification Center) closes nothing.
    const pull = createGestureController('year-story-pull');
    await act(async () => {
      pull.begin();
      pull.activate();
      pull.cancel({ translationY: 200 });
    });
    expect(mockRouter.back).not.toHaveBeenCalled();
    await release(121);
    expect(mockRouter.back).toHaveBeenCalled();
  });

  // A read held for the network stays pending: the spinner drawn for that never ended.
  it('says offline, with a way out, while the stats wait for the network', async () => {
    mockStats = { year: { isPaused: true } };
    await render(<YearStoryScreen />);
    expect(screen.getByText("You're offline")).toBeTruthy();
    expect(screen.getByText('This page shows once its server answers.')).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Close the story' }));
    expect(mockRouter.back).toHaveBeenCalled();
  });

  // fe#147: a session that ended is not a server that "didn't answer".
  it('says the sign-in ended, not that the server did not answer, when signed out', async () => {
    mockSignedOut = { id: 'a', name: 'Hearthside' };
    mockStats = { year: { isError: true } };
    await render(<YearStoryScreen />);
    expect(screen.getByText('Sign in again to Hearthside')).toBeTruthy();
    expect(screen.getByText(/Your sign-in to Hearthside ended/)).toBeTruthy();
    expect(screen.queryByText(/didn't answer/)).toBeNull();
    await fireEvent.press(screen.getByRole('button', { name: 'Close the story' }));
    expect(mockRouter.back).toHaveBeenCalled();
  });

  it('says the server did not answer when it is still signed in', async () => {
    mockStats = { year: { isError: true } };
    await render(<YearStoryScreen />);
    expect(screen.getByText(/didn't answer/)).toBeTruthy();
  });

  it('tells the story from the stats it has while the streak and the goal are held', async () => {
    mockExtras = { data: undefined, isError: false, isPaused: true };
    await render(<YearStoryScreen />);
    expect(screen.getByLabelText(/^Card 1 of /)).toBeTruthy();
    expect(screen.queryByText("You're offline")).toBeNull();
  });

  // fe#271: the held streak and goal asked again once the network was back dropped the
  // story to `loading`, and it started again at its first card.
  it('keeps its place when the held streak and goal are asked again', async () => {
    Platform.OS = 'web';
    mockExtras = { data: undefined, isError: false, isPaused: true };
    const view = await render(<YearStoryScreen />);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(screen.getByLabelText(/^Card 2 of /)).toBeTruthy();
    // Back online: the reads go out again, with nothing in yet.
    mockExtras = { data: undefined, isError: false, isPaused: false };
    await view.rerender(<YearStoryScreen />);
    expect(screen.getByLabelText(/^Card 2 of /)).toBeTruthy();
  });

  it('says calmly why there is no story, with a way out', async () => {
    mockSupported = false;
    await render(<YearStoryScreen />);
    expect(screen.getByText(/Hearthside doesn't keep listening stats yet/)).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Close the story' }));
    expect(mockRouter.back).toHaveBeenCalled();
  });
});
