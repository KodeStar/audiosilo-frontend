import { act, renderHook } from '@testing-library/react-native';

import { useDelayed } from './use-delayed';

afterEach(() => jest.useRealTimers());

it('is true only once the value has stayed true for the delay, and false at once after', async () => {
  jest.useFakeTimers();
  const { result, rerender } = await renderHook(({ on }: { on: boolean }) => useDelayed(on, 300), {
    initialProps: { on: true },
  });
  expect(result.current).toBe(false);
  await act(async () => jest.advanceTimersByTime(299));
  expect(result.current).toBe(false);
  await act(async () => jest.advanceTimersByTime(1));
  expect(result.current).toBe(true);
  await rerender({ on: false });
  expect(result.current).toBe(false);
});

it('never turns true for a value true for less than the delay', async () => {
  jest.useFakeTimers();
  const { result, rerender } = await renderHook(({ on }: { on: boolean }) => useDelayed(on, 300), {
    initialProps: { on: true },
  });
  await act(async () => jest.advanceTimersByTime(200));
  await rerender({ on: false });
  await act(async () => jest.advanceTimersByTime(500));
  expect(result.current).toBe(false);
  // True again: the wait starts over.
  await rerender({ on: true });
  await act(async () => jest.advanceTimersByTime(200));
  expect(result.current).toBe(false);
});
