import { fireEvent, render, screen } from '@testing-library/react-native';

jest.mock('@/playback/store', () =>
  // `require` because a jest.mock factory is hoisted above every import.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('@/testing/player-store-mock').createPlayerStoreMock(),
);

/* eslint-disable import/first */
import type { ReadingProgress } from '@/api/types';

import {
  ListenFromReadingLine,
  listenFromReadingOffer,
  type ListeningSide,
  readingAhead,
  type ReadingOffer,
} from './listen-from-reading';
/* eslint-enable import/first */

// "Listen from where you read" (v2.8.0 B3b): the pure gates of decision 15 and the line.

const reading = (p: Partial<ReadingProgress> = {}) => ({
  cfi: 'epubcfi(/6/42!/4/2/26/1:650)',
  progression: 0.62,
  updated_at: '2026-12-16T10:00:00Z',
  device_id: 'reader:41',
  device_name: 'Kobo Clara',
  source: 'koreader' as const,
  ...p,
});
const listening = (p: Partial<NonNullable<ListeningSide>> = {}): ListeningSide => ({
  position: 600,
  updatedAt: '2026-12-16T09:00:00Z',
  finished: false,
  ...p,
});
const DURATION = 3000;

describe('readingAhead (the map-free gates)', () => {
  it('holds for a newer reading row not behind the listening place', () => {
    expect(readingAhead({ reading: reading(), listening: listening(), duration: DURATION })).toBe(
      true,
    );
  });

  it('holds with no listening place at all', () => {
    expect(readingAhead({ reading: reading(), listening: null, duration: DURATION })).toBe(true);
  });

  it('fails with no reading row', () => {
    expect(readingAhead({ reading: null, listening: listening(), duration: DURATION })).toBe(false);
    expect(readingAhead({ reading: undefined, listening: null, duration: DURATION })).toBe(false);
  });

  it('fails when listening is as new or newer (playing from there closes the offer)', () => {
    const at = '2026-12-16T10:00:00Z';
    expect(
      readingAhead({
        reading: reading({ updated_at: at }),
        listening: listening({ updatedAt: at }),
        duration: DURATION,
      }),
    ).toBe(false);
    expect(
      readingAhead({
        reading: reading(),
        listening: listening({ updatedAt: '2026-12-16T11:00:00Z' }),
        duration: DURATION,
      }),
    ).toBe(false);
  });

  it('fails for a finished book', () => {
    expect(
      readingAhead({
        reading: reading(),
        listening: listening({ finished: true }),
        duration: DURATION,
      }),
    ).toBe(false);
  });

  it('fails when the reading progression is clearly behind the listening share', () => {
    // Listening at 80%: reading at 74% is behind by more than the slack, 76% is not.
    const at80 = listening({ position: 2400 });
    expect(
      readingAhead({
        reading: reading({ progression: 0.74 }),
        listening: at80,
        duration: DURATION,
      }),
    ).toBe(false);
    expect(
      readingAhead({
        reading: reading({ progression: 0.76 }),
        listening: at80,
        duration: DURATION,
      }),
    ).toBe(true);
  });
});

describe('listenFromReadingOffer', () => {
  const offer = (time: number | undefined, l: ListeningSide = listening()) =>
    listenFromReadingOffer({ reading: reading(), listening: l, duration: DURATION, time });

  it("offers the sentence's time when it is more than 30 s past the listening place", () => {
    expect(offer(1800)).toEqual({
      position: 1800,
      deviceName: 'Kobo Clara',
      source: 'koreader',
      key: 'reader:41|2026-12-16T10:00:00Z',
    });
  });

  it('never offers to move back, nor within 30 s', () => {
    expect(offer(300)).toBeNull();
    expect(offer(600)).toBeNull();
    expect(offer(630)).toBeNull();
    expect(offer(630.5)).not.toBeNull();
  });

  it('offers nothing without a time (no map, a stale one, before its first sentence)', () => {
    expect(offer(undefined)).toBeNull();
  });

  it('measures from the start when nothing was heard', () => {
    expect(offer(31, null)?.position).toBe(31);
    expect(offer(30, null)).toBeNull();
  });

  it('offers nothing when a map-free gate fails, whatever the time', () => {
    expect(offer(1800, listening({ finished: true }))).toBeNull();
    expect(offer(1800, listening({ updatedAt: '2026-12-17T00:00:00Z' }))).toBeNull();
  });

  it("carries no source for a player's reading place", () => {
    const got = listenFromReadingOffer({
      reading: reading({ source: undefined, device_name: 'Pixel 8' }),
      listening: listening(),
      duration: DURATION,
      time: 1800,
    });
    expect(got).toEqual({
      position: 1800,
      deviceName: 'Pixel 8',
      key: 'reader:41|2026-12-16T10:00:00Z',
    });
  });
});

describe('ListenFromReadingLine', () => {
  const CHAPTERS = [0, 1000, 2000].map((book_offset, i) => ({
    book_offset,
    title: `Chapter ${i + 1}`,
  }));
  const line = (o: Partial<ReadingOffer>, onPlay = jest.fn()) =>
    render(
      <ListenFromReadingLine
        offer={{ position: 1250, deviceName: 'Kobo Clara', key: 'k', ...o }}
        chapters={CHAPTERS}
        onPlay={onPlay}
      />,
    );

  it('names an e-reader, with and without its name', async () => {
    await line({ source: 'koreader' });
    expect(screen.getByText('Your e-reader (Kobo Clara) is further: Chapter 2, 4:10')).toBeTruthy();
    await line({ source: 'koreader', deviceName: '' });
    expect(screen.getByText('Your e-reader is further: Chapter 2, 4:10')).toBeTruthy();
  });

  it('names another device, or none', async () => {
    await line({ deviceName: 'Pixel 8' });
    expect(screen.getByText('You read further on Pixel 8: Chapter 2, 4:10')).toBeTruthy();
    await line({ deviceName: '' });
    expect(screen.getByText('You read further: Chapter 2, 4:10')).toBeTruthy();
  });

  it('plays from the place on Listen from there, and goes', async () => {
    const onPlay = jest.fn();
    await line({ source: 'koreader' }, onPlay);
    await fireEvent.press(screen.getByLabelText('Listen from Chapter 2, 4:10'));
    expect(onPlay).toHaveBeenCalledWith(1250);
    expect(screen.queryByTestId('listen-from-reading')).toBeNull();
  });
});
