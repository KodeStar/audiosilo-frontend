import { fireEvent, render, screen, within } from '@testing-library/react-native';

import type { PodcastRequest } from '@/api/types';

let mockFocused = true;
jest.mock('expo-router', () => ({ useIsFocused: () => mockFocused }));
const mockOpenShow = jest.fn();
jest.mock('@/lib/open', () => ({
  useOpen: () => ({ openPodcastShow: (...a: unknown[]) => mockOpenShow(...a) }),
}));
let mockRequests: PodcastRequest[] | undefined;
let mockShows: { path: string; title: string }[] | undefined;
let mockDismissable: boolean | undefined = true;
const mockDismiss = jest.fn((_v: { id: number }) => Promise.resolve());
const mockAsked: unknown[][] = [];
jest.mock('@/api/hooks', () => ({
  CapabilityError: class extends Error {},
  useFollowRequests: (...a: unknown[]) => {
    mockAsked.push(a);
    return { data: mockRequests };
  },
  usePodcastShows: () => ({ data: mockShows }),
  useCapability: (flag: string) => (flag === 'podcast_request_dismiss' ? mockDismissable : false),
  useDismissPodcastRequest: () => ({
    mutateAsync: (v: { id: number }) => mockDismiss(v),
    isPending: false,
    variables: undefined,
  }),
}));
const mockToast = jest.fn();
jest.mock('@/components/ui/toast', () => ({ toast: (...a: unknown[]) => mockToast(...a) }));

/* eslint-disable import/first */
import { noteRequestFeeds } from '@/lib/request-feeds';

import { FollowRequests } from './follow-requests';
/* eslint-enable import/first */

const request = (id: number, over: Partial<PodcastRequest> = {}): PodcastRequest => ({
  id,
  library_id: 7,
  state: 'queued',
  feed: `https://example.com/${id}.xml`,
  private: false,
  show_path: null,
  error: null,
  created_at: '2026-10-20T10:00:00Z',
  updated_at: '2026-10-20T10:00:00Z',
  ...over,
});

const mount = () => render(<FollowRequests connectionId="c1" libraryId={7} />);
const rowIds = () =>
  screen.getAllByTestId(/^follow-request-\d+$/).map((r) => Number(r.props.testID.slice(15)));

beforeEach(() => {
  mockFocused = true;
  mockRequests = undefined;
  mockAsked.length = 0;
  mockOpenShow.mockReset();
  mockShows = undefined;
  mockDismissable = true;
  mockDismiss.mockReset().mockImplementation(() => Promise.resolve());
  mockToast.mockReset();
});

describe('FollowRequests', () => {
  it('shows nothing without requests', async () => {
    mockRequests = [];
    await mount();
    expect(screen.queryByTestId('follow-requests')).toBeNull();
  });

  it('polls only while its screen is focused', async () => {
    mockRequests = [request(1)];
    await mount();
    expect(mockAsked.at(-1)).toEqual([7, { active: true }, 'c1']);
    mockFocused = false;
    await screen.rerender(<FollowRequests connectionId="c1" libraryId={7} />);
    expect(mockAsked.at(-1)).toEqual([7, { active: false }, 'c1']);
  });

  it('lists every open request, then at most ten that ended', async () => {
    // The hook orders them (open first, newest first); the list keeps that order.
    mockRequests = [
      request(30, { state: 'running' }),
      request(29, { state: 'queued' }),
      ...Array.from({ length: 12 }, (_, i) => request(20 - i, { state: 'done' })),
    ];
    await mount();
    expect(rowIds()).toEqual([30, 29, 20, 19, 18, 17, 16, 15, 14, 13, 12, 11]);
  });

  it('says each state in words, with the Private badge', async () => {
    mockRequests = [
      request(1, { state: 'queued', private: true }),
      request(2, { state: 'claimed' }),
      request(3, { state: 'cancelled' }),
    ];
    await mount();
    const row = (id: number) => within(screen.getByTestId(`follow-request-${id}`));
    expect(row(1).getByText('Waiting for its turn')).toBeTruthy();
    expect(row(1).getByText('Private feed')).toBeTruthy();
    expect(row(2).getByText('Adding')).toBeTruthy();
    expect(row(2).queryByText('Private feed')).toBeNull();
    expect(row(3).getByText('Cancelled')).toBeTruthy();
    expect(screen.queryByTestId('follow-request-reason-3')).toBeNull();
  });

  it.each([
    ['dns', "Couldn't reach the feed."],
    ['not_a_feed', "That address isn't a podcast feed."],
    ['gone', "The feed isn't there any more."],
    // A first follow's 404: nothing at that address (BRIDGE-17), never a feed that left.
    ['http_404', 'Nothing was found at that address.'],
    ['http_403', 'The feed refused the request. It may need a login.'],
    [
      'blocked_address',
      'That address is on a local network. The person who runs your server can allow it.',
    ],
    ['request_expired', 'Follow the feed again to finish adding it.'],
    ['something_new', 'Something went wrong adding it.'],
  ])('says why one failed (%s)', async (code, copy) => {
    mockRequests = [request(4, { state: 'failed', error: { code, message: 'x' } as never })];
    await mount();
    expect(screen.getByText("Couldn't add")).toBeTruthy();
    expect(screen.getByTestId('follow-request-reason-4').props.children).toBe(copy);
  });

  it('opens the show once it is added', async () => {
    mockRequests = [request(5, { state: 'done', show_path: 'Daily News' })];
    await mount();
    expect(screen.getByText('Added')).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Open show' }));
    expect(mockOpenShow).toHaveBeenCalledWith('c1', 7, 'Daily News');
  });

  it('names each row by the show where it is known, else its feed (fe#126)', async () => {
    mockShows = [{ path: 'Daily News', title: 'The Daily News' }];
    mockRequests = [
      request(1, { title: 'From the directory' }),
      request(2, { state: 'done', show_path: 'Daily News', title: 'Old name' }),
      request(3, { title: null }),
    ];
    await mount();
    const title = (id: number) => screen.getByTestId(`follow-request-title-${id}`).props.children;
    expect(title(1)).toBe('From the directory');
    // The feed's address stays under a name.
    expect(
      within(screen.getByTestId('follow-request-1')).getByText('https://example.com/1.xml'),
    ).toBeTruthy();
    expect(title(2)).toBe('The Daily News');
    expect(title(3)).toBe('https://example.com/3.xml');
  });

  it('dismisses a failed or cancelled row, and offers it on no other', async () => {
    mockRequests = [
      request(1, { state: 'failed', error: { code: 'gone', message: 'x' }, title: 'Gone Show' }),
      request(2, { state: 'cancelled' }),
      request(3, { state: 'running' }),
      request(4, { state: 'done', show_path: 'S' }),
    ];
    await mount();
    expect(screen.queryByTestId('follow-request-dismiss-3')).toBeNull();
    expect(screen.queryByTestId('follow-request-dismiss-4')).toBeNull();
    expect(screen.getByTestId('follow-request-dismiss-2')).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Dismiss Gone Show' }));
    expect(mockDismiss).toHaveBeenCalledWith({ id: 1 });
    expect(mockToast).not.toHaveBeenCalled();
  });

  describe('one row per feed (fe#608)', () => {
    const LAN = 'http://192.168.1.50/...';
    const failed = (id: number, over: Partial<PodcastRequest> = {}) =>
      request(id, {
        state: 'failed',
        feed: LAN,
        error: { code: 'blocked_address', message: 'x' },
        ...over,
      });
    // Asked for by address (12) and from an import (11); 10 is another show on that host.
    beforeEach(() => {
      noteRequestFeeds('lan', [
        { id: 12, feedUrl: 'http://192.168.1.50/feed.xml' },
        { id: 11, feedUrl: 'http://192.168.1.50:80/feed.xml' },
        { id: 10, feedUrl: 'http://192.168.1.50/other.xml' },
      ]);
      mockRequests = [failed(12), failed(11, { title: 'Kitchen News' }), failed(10)];
    });
    const mountLan = () => render(<FollowRequests connectionId="lan" libraryId={7} />);

    it('joins the form and the import, and keeps another show on the same host', async () => {
      await mountLan();
      expect(rowIds()).toEqual([12, 10]);
      expect(screen.getByTestId('follow-request-title-12').props.children).toBe('Kitchen News');
    });

    it("dismisses the feed's other ended requests first, so none comes up in its place", async () => {
      await mountLan();
      await fireEvent.press(screen.getByTestId('follow-request-dismiss-12'));
      expect(mockDismiss.mock.calls.map(([v]) => v.id)).toEqual([11, 12]);
    });

    it('keeps the row when one of them could not go', async () => {
      mockDismiss.mockImplementationOnce(() => Promise.reject(new Error('409')));
      await mountLan();
      await fireEvent.press(screen.getByTestId('follow-request-dismiss-12'));
      expect(mockDismiss.mock.calls.map(([v]) => v.id)).toEqual([11]);
      expect(mockToast).toHaveBeenCalledWith({ title: "Couldn't dismiss that. Try again." });
    });

    it('asks only for what may be dismissed: never one added earlier', async () => {
      mockRequests = [failed(12), failed(11, { state: 'done', show_path: 'Kitchen News' })];
      await mountLan();
      await fireEvent.press(screen.getByTestId('follow-request-dismiss-12'));
      expect(mockDismiss.mock.calls.map(([v]) => v.id)).toEqual([12]);
    });
  });

  it('says so when a dismiss fails', async () => {
    mockDismiss.mockImplementation(() => Promise.reject(new Error('409')));
    mockRequests = [request(1, { state: 'failed', error: { code: 'gone', message: 'x' } })];
    await mount();
    await fireEvent.press(screen.getByTestId('follow-request-dismiss-1'));
    expect(mockToast).toHaveBeenCalledWith({ title: "Couldn't dismiss that. Try again." });
  });

  it('offers no Dismiss on a server without it', async () => {
    mockDismissable = undefined;
    mockRequests = [request(1, { state: 'failed', error: { code: 'gone', message: 'x' } })];
    await mount();
    expect(screen.queryByTestId('follow-request-dismiss-1')).toBeNull();
  });

  it('offers no Open show for a request that is not done', async () => {
    mockRequests = [request(6, { state: 'running', show_path: 'Daily News' })];
    await mount();
    expect(screen.queryByRole('button', { name: 'Open show' })).toBeNull();
  });
});
