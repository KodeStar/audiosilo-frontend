/**
 * @jest-environment ./src/testing/jsdom-environment.js
 */
import { act } from 'react';

// A locked button in a real DOM: react-native-web turns `aria-disabled` on a button into
// `disabled`, which takes no click, so the lock sets the attribute itself.
type Root = { render: (ui: React.ReactNode) => void; unmount: () => void };
const { createRoot } = jest.requireActual<{ createRoot: (host: Element) => Root }>(
  'react-dom/client',
);

jest.mock('react-native', () => jest.requireActual('react-native-web'));
// The web file, which jest's iOS resolution would pass over.
jest.mock('@/components/ui/animated-pressable', () =>
  jest.requireActual('../ui/animated-pressable.tsx'),
);
jest.mock('@/theme/use-theme-colors', () => ({ useThemeColors: () => ({}) }));
jest.mock('@/components/ui/icon', () => ({ Icon: () => null }));
const mockToast = jest.fn();
jest.mock('@/components/ui/toast', () => ({
  toast: (o: unknown) => mockToast(o),
  dismissToast: jest.fn(),
}));

/* eslint-disable import/first */
import { useSettings } from '@/stores/settings';

import { SeekLockButton, SeekPressable } from './seek-lock';
/* eslint-enable import/first */

it('a locked button is announced as disabled and still takes the click for its hint', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const onPress = jest.fn();
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <>
        <SeekPressable onPress={onPress} accessibilityLabel="Next chapter" />
        <SeekLockButton size={44} iconSize={19} />
      </>,
    ),
  );
  const [next, lock] = Array.from(host.querySelectorAll('button'));
  expect(next.getAttribute('aria-disabled')).toBeNull();
  expect(lock.getAttribute('aria-pressed')).toBe('false');
  await act(async () => next.click());
  expect(onPress).toHaveBeenCalledTimes(1);

  await act(async () => lock.click());
  expect(useSettings.getState().seekLocked).toBe(true);
  expect(lock.getAttribute('aria-pressed')).toBe('true');
  expect(next.getAttribute('aria-disabled')).toBe('true');
  expect(next.disabled).toBe(false);
  expect(next.getAttribute('aria-label')).toBe('Next chapter, locked');
  await act(async () => next.click());
  expect(mockToast).toHaveBeenCalledTimes(1);
  expect(onPress).toHaveBeenCalledTimes(1);

  await act(async () => lock.click());
  expect(next.getAttribute('aria-disabled')).toBeNull();
  await act(async () => root.unmount());
});
