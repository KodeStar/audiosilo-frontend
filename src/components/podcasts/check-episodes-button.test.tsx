import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, within } from '@testing-library/react-native';

import { ApiError } from '@/api/client';
import type { PodcastShow } from '@/api/types';
import { podcastShow } from '@/testing/podcast-fixtures';

let mockCanFollow: boolean | undefined = true;
const mockCheck = jest.fn();
jest.mock('@/api/hooks', () => {
  const actual = jest.requireActual('@/api/hooks');
  return {
    CapabilityError: actual.CapabilityError,
    qk: actual.qk,
    useCapability: () => mockCanFollow,
    useCheckPodcast: () => ({ mutateAsync: mockCheck, isPending: false }),
  };
});
const mockToast = jest.fn();
jest.mock('@/components/ui/toast', () => ({ toast: (o: unknown) => mockToast(o) }));

/* eslint-disable import/first */
import { qk } from '@/api/hooks';
import { useSession } from '@/stores/session';

import { CHECK_POLL_MS, CHECK_WAIT_MS, CheckEpisodesButton } from './check-episodes-button';
/* eslint-enable import/first */

const signIn = (user: object = {}) =>
  useSession.setState({
    connections: [{ id: 'c1', name: 'Home', serverUrl: 'u', token: 't', user } as never],
  });

let qc: QueryClient;
const tree = (show: PodcastShow) => (
  <QueryClientProvider client={qc}>
    <CheckEpisodesButton connectionId="c1" show={show} />
  </QueryClientProvider>
);
const mount = (show: PodcastShow = podcastShow({ following: true })) => render(tree(show));
const checkedAt = (show: PodcastShow, at: string | null): PodcastShow => ({
  ...show,
  status: { ...show.status, last_checked: at },
});
const showsKey = (show: PodcastShow) => ({ queryKey: qk.podcastShows('c1', show.library_id) });
const episodesKey = (show: PodcastShow) => ({
  queryKey: qk.podcastEpisodesOfShow('c1', show.library_id, show.path),
});

beforeEach(() => {
  jest.useFakeTimers();
  qc = new QueryClient();
  mockCanFollow = true;
  mockCheck.mockReset().mockResolvedValue({ request: { id: 3, state: 'queued' } });
  mockToast.mockReset();
  signIn();
});
afterEach(() => {
  qc.clear();
  jest.useRealTimers();
});

describe('CheckEpisodesButton', () => {
  it('says it asked the server until the show was checked, then reads the episodes (BRIDGE-15)', async () => {
    const show = checkedAt(podcastShow({ following: true }), '2026-10-27T10:00:00Z');
    const invalidate = jest.spyOn(qc, 'invalidateQueries');
    const view = await mount(show);
    await fireEvent.press(screen.getByRole('button', { name: 'Check for new episodes' }));
    expect(mockCheck).toHaveBeenCalledWith({ libraryId: show.library_id, path: show.path });
    const button = screen.getByTestId('podcast-check');
    expect(within(button).getByText('Asked the server to check')).toBeTruthy();
    expect(screen.getByRole('button', { busy: true })).toBe(button);
    // The show is read again while the check runs; the episodes are not yet.
    await act(async () => jest.advanceTimersByTime(CHECK_POLL_MS));
    // A slow list read is left to finish, not restarted by each tick.
    expect(invalidate).toHaveBeenCalledWith(showsKey(show), { cancelRefetch: false });
    expect(invalidate).not.toHaveBeenCalledWith(episodesKey(show));
    // Still running at 10 s (where the old button went quiet).
    await act(async () => jest.advanceTimersByTime(10_000));
    expect(screen.getByText('Asked the server to check')).toBeTruthy();
    // The show list answers with a newer last check: done.
    await view.rerender(tree(checkedAt(show, '2026-10-27T10:00:14Z')));
    expect(screen.getByText('Check for new episodes')).toBeTruthy();
    expect(invalidate).toHaveBeenCalledWith(episodesKey(show));
    invalidate.mockClear();
    await act(async () => jest.advanceTimersByTime(CHECK_WAIT_MS));
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('ends for a show never checked before once it has been', async () => {
    const show = checkedAt(podcastShow({ following: true }), null);
    const view = await mount(show);
    await fireEvent.press(screen.getByTestId('podcast-check'));
    await view.rerender(tree(show));
    expect(screen.getByText('Asked the server to check')).toBeTruthy();
    await view.rerender(tree(checkedAt(show, '2026-10-27T10:00:14Z')));
    expect(screen.getByText('Check for new episodes')).toBeTruthy();
  });

  it('says what the check found once it has ended, and nothing more for a failed one (fe#126)', async () => {
    const show = {
      ...checkedAt(podcastShow({ following: true }), '2026-10-27T10:00:00Z'),
      episode_count: 5,
    };
    const view = await mount(show);
    await fireEvent.press(screen.getByTestId('podcast-check'));
    expect(screen.queryByTestId('podcast-check-result')).toBeNull();
    const after = { ...checkedAt(show, '2026-10-27T10:00:14Z'), episode_count: 7 };
    await view.rerender(tree(after));
    expect(screen.getByTestId('podcast-check-result').props.children).toBe('2 new episodes');
    await view.rerender(tree({ ...after, episode_count: 5 }));
    expect(screen.getByTestId('podcast-check-result').props.children).toBe('No new episodes');
    // A failed check is said by the show page's own line.
    const failed = { ...after, status: { ...after.status, error: { code: 'x', message: '' } } };
    await view.rerender(tree(failed));
    expect(screen.queryByTestId('podcast-check-result')).toBeNull();
  });

  it("says the server's count of what the check found, then reads until it is indexed (fe#466)", async () => {
    const show = {
      ...checkedAt(podcastShow({ following: true }), '2026-10-27T10:00:00Z'),
      episode_count: 5,
    };
    const invalidate = jest.spyOn(qc, 'invalidateQueries');
    const view = await mount(show);
    await fireEvent.press(screen.getByTestId('podcast-check'));
    // The check found 2, but the server has not indexed them yet: the count is unchanged.
    const ended = checkedAt(show, '2026-10-27T10:00:14Z');
    const found = { ...ended, status: { ...ended.status, new_episodes: 2 } };
    await view.rerender(tree(found));
    expect(screen.getByTestId('podcast-check-result').props.children).toBe('2 new episodes');
    invalidate.mockClear();
    await act(async () => jest.advanceTimersByTime(CHECK_POLL_MS));
    expect(invalidate).toHaveBeenCalledWith(showsKey(show), { cancelRefetch: false });
    // A slow read of the episodes' pages is left to finish, not restarted by each tick.
    expect(invalidate).toHaveBeenCalledWith(episodesKey(show), { cancelRefetch: false });
    // One of them is in: still reading, and the episodes are read for it at once.
    invalidate.mockClear();
    await view.rerender(tree({ ...found, episode_count: 6 }));
    expect(invalidate).toHaveBeenCalledWith(episodesKey(show));
    await act(async () => jest.advanceTimersByTime(CHECK_POLL_MS));
    expect(invalidate).toHaveBeenCalledWith(showsKey(show), { cancelRefetch: false });
    // Both are in: the episodes are read once more, then nothing.
    invalidate.mockClear();
    await view.rerender(tree({ ...found, episode_count: 7 }));
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledWith(episodesKey(show));
    invalidate.mockClear();
    await act(async () => jest.advanceTimersByTime(CHECK_WAIT_MS));
    expect(invalidate).not.toHaveBeenCalled();
    expect(screen.getByTestId('podcast-check-result').props.children).toBe('2 new episodes');
  });

  it("stops reading once the show's newest episode moves, for a feed at the cap (fe#466)", async () => {
    const show = {
      ...checkedAt(podcastShow({ following: true }), '2026-10-27T10:00:00Z'),
      episode_count: 5,
    };
    const invalidate = jest.spyOn(qc, 'invalidateQueries');
    const view = await mount(show);
    await fireEvent.press(screen.getByTestId('podcast-check'));
    const ended = checkedAt(show, '2026-10-27T10:00:14Z');
    const found = { ...ended, status: { ...ended.status, new_episodes: 2 } };
    await view.rerender(tree(found));
    // Indexed: two new episodes pushed two old ones out, so the count stayed at 5.
    invalidate.mockClear();
    await view.rerender(tree({ ...found, latest_published: '2026-10-27T09:00:00Z' }));
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledWith(episodesKey(show));
    invalidate.mockClear();
    await act(async () => jest.advanceTimersByTime(CHECK_POLL_MS * 2));
    expect(invalidate).not.toHaveBeenCalled();
    expect(screen.getByTestId('podcast-check-result').props.children).toBe('2 new episodes');
  });

  it('stops reading for the found episodes after a while', async () => {
    const show = checkedAt(podcastShow({ following: true }), '2026-10-27T10:00:00Z');
    const invalidate = jest.spyOn(qc, 'invalidateQueries');
    const view = await mount(show);
    await fireEvent.press(screen.getByTestId('podcast-check'));
    const ended = checkedAt(show, '2026-10-27T10:00:14Z');
    await view.rerender(tree({ ...ended, status: { ...ended.status, new_episodes: 3 } }));
    await act(async () => jest.advanceTimersByTime(CHECK_WAIT_MS));
    invalidate.mockClear();
    await act(async () => jest.advanceTimersByTime(CHECK_WAIT_MS));
    expect(invalidate).not.toHaveBeenCalled();
    expect(screen.getByTestId('podcast-check-result').props.children).toBe('3 new episodes');
  });

  it.each([
    [0, 0, 'No new episodes'],
    [2, 0, '2 new episodes'],
    [undefined, 1, '1 new episode'],
    [null, 2, '2 new episodes'],
    // An earlier check's episodes indexed late: the gain is the larger.
    [0, 2, '2 new episodes'],
    [1, 3, '3 new episodes'],
  ])(
    'says the larger of new_episodes %p and the episodes gained (%p)',
    async (newEpisodes, gained, copy) => {
      const show = {
        ...checkedAt(podcastShow({ following: true }), '2026-10-27T10:00:00Z'),
        episode_count: 5,
      };
      const view = await mount(show);
      await fireEvent.press(screen.getByTestId('podcast-check'));
      const ended = checkedAt(show, '2026-10-27T10:00:14Z');
      await view.rerender(
        tree({
          ...ended,
          episode_count: 5 + gained,
          status: { ...ended.status, new_episodes: newEpisodes },
        }),
      );
      expect(screen.getByTestId('podcast-check-result').props.children).toBe(copy);
    },
  );

  it('waits for no episodes after a failed check', async () => {
    const show = checkedAt(podcastShow({ following: true }), '2026-10-27T10:00:00Z');
    const invalidate = jest.spyOn(qc, 'invalidateQueries');
    const view = await mount(show);
    await fireEvent.press(screen.getByTestId('podcast-check'));
    const ended = checkedAt(show, '2026-10-27T10:00:14Z');
    const status = { ...ended.status, new_episodes: 2, error: { code: 'x', message: '' } };
    await view.rerender(tree({ ...ended, status }));
    expect(screen.queryByTestId('podcast-check-result')).toBeNull();
    invalidate.mockClear();
    await act(async () => jest.advanceTimersByTime(CHECK_POLL_MS));
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('says when the feed was last checked until a check is asked', async () => {
    jest.setSystemTime(Date.parse('2026-10-27T10:05:00Z'));
    const view = await mount(checkedAt(podcastShow({ following: true }), '2026-10-27T10:00:00Z'));
    expect(screen.getByTestId('podcast-check-result').props.children).toBe('Checked 5 minutes ago');
    await fireEvent.press(screen.getByTestId('podcast-check'));
    expect(screen.queryByTestId('podcast-check-result')).toBeNull();
    await view.unmount();
    await mount(checkedAt(podcastShow({ following: true }), null));
    expect(screen.queryByTestId('podcast-check-result')).toBeNull();
  });

  it('stops waiting after a while and reads the show and episodes once more', async () => {
    const show = checkedAt(podcastShow({ following: true }), '2026-10-27T10:00:00Z');
    const invalidate = jest.spyOn(qc, 'invalidateQueries');
    await mount(show);
    await fireEvent.press(screen.getByTestId('podcast-check'));
    await act(async () => jest.advanceTimersByTime(CHECK_WAIT_MS));
    expect(screen.getByText('Check for new episodes')).toBeTruthy();
    expect(invalidate).toHaveBeenCalledWith(episodesKey(show));
  });

  it('reads nothing again once the page has gone', async () => {
    const invalidate = jest.spyOn(qc, 'invalidateQueries');
    const view = await mount();
    await fireEvent.press(screen.getByTestId('podcast-check'));
    await view.unmount();
    await act(async () => jest.advanceTimersByTime(CHECK_WAIT_MS));
    expect(invalidate).not.toHaveBeenCalled();
  });

  it.each([
    ['checked_recently', 429, 'Checked less than a minute ago. Try again shortly.'],
    ['bridge_unavailable', 503, "Your server can't check feeds right now. Try again later."],
    ['internal', 500, "Couldn't check this show. Try again."],
  ])('says why a check was refused (%s)', async (code, status, copy) => {
    mockCheck.mockRejectedValue(new ApiError(status, 'no', code));
    await mount();
    await fireEvent.press(screen.getByTestId('podcast-check'));
    expect(mockToast).toHaveBeenCalledWith({ title: copy });
    expect(screen.getByText('Check for new episodes')).toBeTruthy();
  });

  it('is only for a show the listener follows', async () => {
    await mount(podcastShow({ following: false }));
    expect(screen.queryByTestId('podcast-check')).toBeNull();
  });

  it('is not offered when the server cannot follow, to a kid, or in the demo', async () => {
    mockCanFollow = false;
    const view = await mount();
    expect(screen.queryByTestId('podcast-check')).toBeNull();
    await view.unmount();

    mockCanFollow = true;
    signIn({ member_kind: 'kid' });
    const kid = await mount();
    expect(screen.queryByTestId('podcast-check')).toBeNull();
    await kid.unmount();

    signIn({ is_demo: true });
    await mount();
    expect(screen.queryByTestId('podcast-check')).toBeNull();
  });
});
