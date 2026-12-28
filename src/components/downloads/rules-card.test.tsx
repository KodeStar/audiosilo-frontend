import { act, fireEvent, render, screen, within } from '@testing-library/react-native';
import { Platform } from 'react-native';

jest.mock('@/downloads/keep-ahead-controller', () => ({
  useKeepAhead: (select: (s: { status: string }) => unknown) => select({ status: 'off' }),
}));
let mockEpisodesStatus = 'off';
jest.mock('@/downloads/latest-episodes-controller', () => ({
  useLatestEpisodes: (select: (s: { status: string }) => unknown) =>
    select({ status: mockEpisodesStatus }),
}));
let mockOffered = true;
jest.mock('@/downloads/store', () => ({ useDownloadsOffered: () => mockOffered }));

/* eslint-disable import/first */
import { useSettings, type AutoDownloadMode } from '@/stores/settings';

import { AutoDownloadHint, RulesCard } from './rules-card';
/* eslint-enable import/first */

const WEB_WIFI = /can't tell Wi-Fi from mobile data/;
const defaultOS = Platform.OS;

afterEach(() => {
  Platform.OS = defaultOS;
});

// fe#196: the hint described On while Never (the web default) was selected.
describe('AutoDownloadHint', () => {
  it.each<[AutoDownloadMode, RegExp]>([
    ['never', /^Nothing downloads on its own/],
    ['wifi', /on Wi-Fi\.$/],
    ['always', /on any connection\.$/],
  ])('says what %s does', async (mode, words) => {
    await render(<AutoDownloadHint mode={mode} />);
    expect(screen.getByText(words)).toBeTruthy();
  });

  it("adds the browser's Wi-Fi caveat under On Wi-Fi on web only", async () => {
    Platform.OS = 'web';
    await render(<AutoDownloadHint mode="wifi" />);
    expect(screen.getByText(WEB_WIFI)).toBeTruthy();
    await render(<AutoDownloadHint mode="always" />);
    expect(screen.queryByText(WEB_WIFI)).toBeNull();
    Platform.OS = 'ios';
    await render(<AutoDownloadHint mode="wifi" />);
    expect(screen.queryByText(WEB_WIFI)).toBeNull();
  });
});

describe('RulesCard', () => {
  it("shows the chosen mode's hint", async () => {
    useSettings.getState().setAutoDownloadNext('never');
    await render(<RulesCard />);
    expect(screen.getByText(/^Nothing downloads on its own/)).toBeTruthy();
    expect(screen.queryByText(/when you start listening/)).toBeNull();
  });

  // fe#166 (D4b): episodes download on start only once turned on, under the same rule.
  it('offers episodes on start, off by default', async () => {
    useSettings.setState({ autoDownloadEpisodes: false });
    await render(<RulesCard />);
    const toggle = screen.getByRole('switch', {
      name: 'Download podcast episodes when you start them',
    });
    expect(toggle.props.accessibilityState).toMatchObject({ checked: false });
    expect(screen.getByText(/^Uses the same network rule as books\./)).toBeTruthy();
  });

  // fe#279.
  describe('Keep the latest episodes', () => {
    const group = () => screen.getByLabelText('Keep the latest episodes');
    beforeEach(() => {
      mockOffered = true;
      mockEpisodesStatus = 'off';
      useSettings.setState({ keepEpisodes: 0, keepAhead: 0, autoDownloadNext: 'wifi' });
    });

    it('offers Off, 1, 3 and 5, Off by default, and says what turning it off leaves', async () => {
      await render(<RulesCard />);
      const choices = within(group()).getAllByRole('radio');
      expect(
        choices.map((c) => c.props.accessibilityLabel ?? within(c).getByText(/./).props.children),
      ).toEqual(['Off', '1', '3', '5']);
      expect(within(group()).getByRole('radio', { name: 'Off' })).toBeChecked();
      expect(screen.getByText(/Turning this off removes nothing\.$/)).toBeTruthy();
      await fireEvent.press(within(group()).getByRole('radio', { name: '3' }));
      expect(useSettings.getState().keepEpisodes).toBe(3);
      // Its own setting: the books' stays.
      expect(useSettings.getState().keepAhead).toBe(0);
    });

    it('is not there where downloads are not offered', async () => {
      mockOffered = false;
      await render(<RulesCard />);
      expect(screen.queryByText('Keep the latest episodes')).toBeNull();
      expect(screen.getByText('Keep the next books ready')).toBeTruthy();
    });

    // fe#721: for a few seconds after launch it said no followed show had episodes, though
    // some were already kept.
    it.each(['off', 'never', 'unknown'])('says nothing before a plan (%s)', async (status) => {
      useSettings.setState({ keepEpisodes: 3 });
      mockEpisodesStatus = status;
      await render(<RulesCard />);
      expect(screen.getByText('Keep the latest episodes')).toBeTruthy();
      expect(screen.queryByText(/^Starts once the shows you follow/)).toBeNull();
      expect(screen.queryByText('Turn on automatic downloads to use this.')).toBeNull();
      await act(() => {
        mockEpisodesStatus = 'idle';
        useSettings.setState({ keepEpisodes: 1 });
      });
      expect(screen.getByText(/^Starts once the shows you follow/)).toBeTruthy();
    });

    it('says what it is doing, and what it needs while automatic downloads are off', async () => {
      useSettings.setState({ keepEpisodes: 3 });
      mockEpisodesStatus = 'ready';
      await render(<RulesCard />);
      expect(screen.getByText('The latest episodes are ready offline.')).toBeTruthy();
      await act(() => useSettings.setState({ autoDownloadNext: 'never' }));
      expect(screen.getByText('Turn on automatic downloads to use this.')).toBeTruthy();
    });
  });
});
