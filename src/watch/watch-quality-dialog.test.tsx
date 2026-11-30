import { act, fireEvent, screen } from '@testing-library/react-native';

import { mountWithPortal } from '@/testing/render-overlay';

import { askWatchQuality, WatchQualityDialog } from './watch-quality-dialog';

jest.mock('./link', () => ({ watchLink: { supported: true } }));

const offer = { bytes: 104857600, renditionBytes: 22_000_000, digest: 'd'.repeat(64) };

describe('WatchQualityDialog', () => {
  it.each([
    ['Original quality', { original: offer.digest }],
    ['Watch copy', {}],
    ['Cancel', null],
  ])('shows both sizes and answers %s', async (button, expected) => {
    await mountWithPortal(<WatchQualityDialog />);
    let answer: Promise<unknown> = Promise.resolve();
    await act(async () => {
      answer = askWatchQuality('The Hobbit', offer);
    });
    expect(screen.getByRole('heading', { name: 'The Hobbit' })).toBeTruthy();
    expect(screen.getByText(/100 MB/)).toBeTruthy();
    expect(screen.getByText(/21 MB/)).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: button }));
    await expect(answer).resolves.toEqual(expected);
    expect(screen.queryByText('The Hobbit')).toBeNull();
  });

  it('cancels an open question when another book asks', async () => {
    await mountWithPortal(<WatchQualityDialog />);
    let first: Promise<unknown> = Promise.resolve();
    let second: Promise<unknown> = Promise.resolve();
    await act(async () => {
      first = askWatchQuality('One', offer);
      second = askWatchQuality('Two', offer);
    });
    await expect(first).resolves.toBeNull();
    expect(screen.getByRole('heading', { name: 'Two' })).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Watch copy' }));
    await expect(second).resolves.toEqual({});
  });
});
