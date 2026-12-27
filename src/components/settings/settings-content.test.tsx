import { fireEvent, render, screen, within } from '@testing-library/react-native';
import { Platform } from 'react-native';

let mockLayout: 'phone' | 'tablet' | 'desktop' = 'desktop';
jest.mock('@/lib/layout', () => ({ useLayout: () => mockLayout }));
jest.mock('@/components/player/mini-player', () => ({ useMiniPlayerInset: () => 0 }));
// The player's sheet pieces reach the playback store (a native module); its own suite
// covers the control.
jest.mock('@/components/player/sleep-timer-button', () => ({
  ShakeSensitivityControl: () => null,
}));
jest.mock('@/playback/use-shake-to-extend', () => ({ shakeAvailable: () => true }));
// The effects switches read the playback store too; their own suite covers them.
jest.mock('@/components/player/effects-settings', () => {
  const { Text: RNText } = jest.requireActual('react-native');
  return { EffectsSettings: () => <RNText>effects-switches</RNText> };
});
jest.mock('@/components/downloads/rules-card', () => {
  const { Text: RNText } = jest.requireActual('react-native');
  return {
    KeepAheadControl: () => <RNText>keep-ahead</RNText>,
    KeepAheadStatusLine: () => null,
    KeepEpisodesControl: () => <RNText>keep-episodes</RNText>,
    KeepEpisodesStatusLine: () => null,
    AutoDownloadHint: ({ mode }: { mode: string }) => <RNText>{`hint-${mode}`}</RNText>,
    useAutoDownloadModes: () => [
      { value: 'never', label: 'Never' },
      { value: 'wifi', label: 'On Wi-Fi' },
      { value: 'always', label: 'Always' },
    ],
  };
});
let mockOffered = true;
jest.mock('@/downloads/store', () => ({ useDownloadsOffered: () => mockOffered }));
const mockOnRemove = jest.fn();
jest.mock('@/components/account/connections-section', () => {
  const { Text: RNText } = jest.requireActual('react-native');
  return {
    ConnectionsSection: () => <RNText>servers-list</RNText>,
    useConnectionRemoval: () => ({ onRemove: mockOnRemove, dialog: null }),
  };
});
// The Household page (8b-1) is a page of its own: Settings only links to it.
const mockOpenHousehold = jest.fn();
jest.mock('@/lib/open', () => ({
  ...jest.requireActual('@/lib/open'),
  openHousehold: () => mockOpenHousehold(),
}));
const mockSetHighContrastPref = jest.fn();
let mockContrast: { highContrastPref: 'system' | 'on' | 'off'; osHighContrast: boolean } = {
  highContrastPref: 'system',
  osHighContrast: false,
};
jest.mock('@/theme/theme-provider', () => ({
  useTheme: () => ({
    scheme: 'light',
    pref: 'system',
    setPref: jest.fn(),
    ...mockContrast,
    setHighContrastPref: mockSetHighContrastPref,
  }),
}));
jest.mock('@/i18n/language-provider', () => ({
  useLanguage: () => ({ pref: 'system', setPref: jest.fn() }),
}));

/* eslint-disable import/first */
import * as textScale from '@/lib/text-scale';
import { useSettings } from '@/stores/settings';

import { SettingsContent } from './settings-content';
/* eslint-enable import/first */

/** Lay the page out at `width` (its measured width decides split or stacked). */
async function layOut(width: number) {
  await fireEvent(screen.getByTestId('settings-content'), 'layout', {
    nativeEvent: { layout: { width, height: 800, x: 0, y: 0 } },
  });
}

const prevOS = Platform.OS;
beforeEach(() => {
  mockLayout = 'desktop';
  mockOffered = true;
  Platform.OS = 'web';
  useSettings.setState({ skipBackward: 15 });
  mockContrast = { highContrastPref: 'system', osHighContrast: false };
  mockSetHighContrastPref.mockClear();
});
afterEach(() => {
  Platform.OS = prevOS;
});

describe('SettingsContent, wide', () => {
  it('shows the grouped section nav beside the pane the link names', async () => {
    await render(<SettingsContent section="accounts" />);
    await layOut(1000);
    expect(screen.getByTestId('settings-nav')).toBeTruthy();
    for (const group of ['Listening', 'App', 'Servers']) {
      expect(screen.getByText(group)).toBeTruthy();
    }
    expect(screen.getByTestId('settings-pane-accounts')).toBeTruthy();
    expect(screen.getByText('servers-list')).toBeTruthy();
    expect(screen.getByTestId('settings-nav-accounts')).toHaveProp('aria-current', 'page');
    expect(screen.queryByTestId('settings-pane-playback')).toBeNull();
    expect(screen.getByRole('header', { name: 'Settings' })).toBeTruthy();
  });

  // fe#267: under large text a section's name wraps in the narrow nav, never "...".
  it('wraps the nav names under large text only', async () => {
    await render(<SettingsContent section="accounts" />);
    await layOut(1000);
    const name = () =>
      within(screen.getByTestId('settings-nav-accounts')).getByText('Accounts and devices');
    expect(name().props.numberOfLines).toBe(1);
    const large = jest.spyOn(textScale, 'useLargeText').mockReturnValue(true);
    try {
      await render(<SettingsContent section="accounts" />);
      await layOut(1000);
      expect(name().props.numberOfLines).toBeUndefined();
    } finally {
      large.mockRestore();
    }
  });

  it('opens the first pane for preferences and moves between panes from the nav', async () => {
    const onSectionChange = jest.fn();
    await render(<SettingsContent section="preferences" onSectionChange={onSectionChange} />);
    await layOut(1000);
    expect(screen.getByTestId('settings-pane-playback')).toBeTruthy();
    // Smart Speed and Voice Boost live in Playback (the speed sheet shows the same rows).
    expect(screen.getByText('effects-switches')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('settings-nav-sleep'));
    expect(onSectionChange).toHaveBeenCalledWith('sleep');
    expect(screen.getByTestId('settings-pane-sleep')).toBeTruthy();
    expect(screen.queryByTestId('settings-pane-playback')).toBeNull();
  });

  it('chooses what the headphone buttons do in Playback (fe#247)', async () => {
    await render(<SettingsContent section="preferences" />);
    await layOut(1000);
    expect(screen.getByText('Headphone next / previous')).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'Skip' })).toBeChecked();
    await fireEvent.press(screen.getByRole('radio', { name: 'Chapter' }));
    expect(useSettings.getState().headphoneKeys).toBe('chapter');
    expect(screen.getByRole('radio', { name: 'Chapter' })).toBeChecked();
    useSettings.setState({ headphoneKeys: 'skip' });
  });

  it('follows a new section from the route', async () => {
    const { rerender } = await render(<SettingsContent section="sleep" />);
    await layOut(1000);
    expect(screen.getByTestId('settings-pane-sleep')).toBeTruthy();
    await rerender(<SettingsContent section="accounts" />);
    expect(screen.getByTestId('settings-pane-accounts')).toBeTruthy();
  });

  it('stacks when the drawer leaves a desktop page narrow', async () => {
    await render(<SettingsContent />);
    await layOut(600);
    expect(screen.queryByTestId('settings-nav')).toBeNull();
    expect(screen.getByTestId('settings-section-playback')).toBeTruthy();
  });
});

describe('SettingsContent, the Household link (8b-1)', () => {
  beforeEach(() => mockOpenHousehold.mockClear());

  it('ends the wide App group with a link that opens the Household page', async () => {
    await render(<SettingsContent />);
    await layOut(1000);
    expect(screen.queryByTestId('settings-pane-household')).toBeNull();
    // The page's own short name: "Household and sharing" was cut off in the side nav.
    expect(screen.getByTestId('settings-nav-household')).toHaveTextContent('Household');
    expect(screen.queryByText('Household and sharing')).toBeNull();
    await fireEvent.press(screen.getByTestId('settings-nav-household'));
    expect(mockOpenHousehold).toHaveBeenCalledTimes(1);
    // A link, not a pane: the pane shown stays.
    expect(screen.getByTestId('settings-pane-playback')).toBeTruthy();
  });

  it("stacked, opens it through the caller's own way when given (the phone hub)", async () => {
    mockLayout = 'phone';
    const onOpenHousehold = jest.fn();
    await render(<SettingsContent embedded onOpenHousehold={onOpenHousehold} />);
    await layOut(390);
    await fireEvent.press(screen.getByTestId('settings-household-link'));
    expect(onOpenHousehold).toHaveBeenCalledTimes(1);
    expect(mockOpenHousehold).not.toHaveBeenCalled();
  });
});

describe('SettingsContent, stacked', () => {
  beforeEach(() => {
    mockLayout = 'phone';
  });

  it('shows every pane once, under its group', async () => {
    await render(<SettingsContent />);
    await layOut(390);
    for (const pane of [
      'playback',
      'sleep',
      'downloads',
      'appearance',
      'language',
      'accounts',
      'support',
    ]) {
      expect(screen.getAllByTestId(`settings-section-${pane}`)).toHaveLength(1);
    }
    // Each setting lives in exactly one place.
    expect(screen.getAllByText('Skip back')).toHaveLength(1);
    expect(screen.getAllByText('Automatic downloads')).toHaveLength(1);
    // The rules card's hint for the chosen mode (its own suite covers the words).
    expect(screen.getAllByText(`hint-${useSettings.getState().autoDownloadNext}`)).toHaveLength(1);
    expect(screen.getAllByText('keep-ahead')).toHaveLength(1);
    expect(screen.getAllByText('keep-episodes')).toHaveLength(1);
    // Household is a link to its page, where its pane was.
    expect(screen.getAllByTestId('settings-section-household')).toHaveLength(1);
    // No Journal row: the Journal lives in the You hub.
    expect(screen.queryByText('Journal')).toBeNull();
  });

  // fe#279: no setting for downloads this device can't make.
  it('leaves out Keep the latest episodes where downloads are not offered', async () => {
    mockOffered = false;
    await render(<SettingsContent />);
    await layOut(390);
    expect(screen.queryByText('Keep the latest episodes')).toBeNull();
    expect(screen.queryByText('keep-episodes')).toBeNull();
  });

  it('leaves the heading to the hub when embedded', async () => {
    await render(<SettingsContent embedded />);
    expect(screen.queryByRole('header', { name: 'Settings' })).toBeNull();
    await render(<SettingsContent />);
    expect(screen.getByRole('header', { name: 'Settings' })).toBeTruthy();
  });

  it('hides Support in an Apple build', async () => {
    Platform.OS = 'ios';
    await render(<SettingsContent section="support" />);
    expect(screen.queryByTestId('settings-section-support')).toBeNull();
    expect(screen.getByTestId('settings-section-accounts')).toBeTruthy();
  });

  it('binds the same store keys as before (skip back steps by 5)', async () => {
    await render(<SettingsContent />);
    await fireEvent.press(screen.getByLabelText('Skip back, more'));
    expect(useSettings.getState().skipBackward).toBe(20);
    await fireEvent.press(screen.getByLabelText('Skip back, less'));
    expect(useSettings.getState().skipBackward).toBe(15);
  });

  it('turns on downloading podcast episodes when they start (fe#166), off by default', async () => {
    useSettings.setState({ autoDownloadEpisodes: false });
    await render(<SettingsContent />);
    const group = screen.getByLabelText('Download podcast episodes when you start them');
    await fireEvent.press(within(group).getByLabelText('On'));
    expect(useSettings.getState().autoDownloadEpisodes).toBe(true);
    await fireEvent.press(within(group).getByLabelText('Off'));
    expect(useSettings.getState().autoDownloadEpisodes).toBe(false);
  });

  it('offers System, On and Off for high contrast, System by default', async () => {
    await render(<SettingsContent section="appearance" />);
    const row = screen.getByTestId('settings-high-contrast');
    expect(
      within(row)
        .getAllByRole('radio')
        .map((r) => r.props.accessibilityLabel),
    ).toEqual(['System', 'On', 'Off']);
    expect(within(row).getByRole('radio', { name: 'System', checked: true })).toBeTruthy();
    expect(within(row).getByText(/System follows this device/)).toBeTruthy();
    await fireEvent.press(within(row).getByRole('radio', { name: 'On' }));
    expect(mockSetHighContrastPref).toHaveBeenCalledWith('on');
    await fireEvent.press(within(row).getByRole('radio', { name: 'Off' }));
    expect(mockSetHighContrastPref).toHaveBeenCalledWith('off');
  });

  it('shows the stored choice and lets System be picked back', async () => {
    mockContrast = { highContrastPref: 'off', osHighContrast: true };
    await render(<SettingsContent section="appearance" />);
    const row = screen.getByTestId('settings-high-contrast');
    expect(within(row).getByRole('radio', { name: 'Off', checked: true })).toBeTruthy();
    // Off holds whatever the device asks, so the row does not say it is on.
    expect(within(row).queryByText(/so it is on/)).toBeNull();
    await fireEvent.press(within(row).getByRole('radio', { name: 'System' }));
    expect(mockSetHighContrastPref).toHaveBeenCalledWith('system');
  });

  it('says when System has it on because the device asks', async () => {
    mockContrast = { highContrastPref: 'system', osHighContrast: true };
    await render(<SettingsContent section="appearance" />);
    expect(
      within(screen.getByTestId('settings-high-contrast')).getByText(
        /this device asks for more contrast, so it is on/,
      ),
    ).toBeTruthy();
  });

  it('offers Painted, Engraved, Flat and Initials for portraits, Painted by default', async () => {
    useSettings.setState({ portraitStyle: 'painted' });
    await render(<SettingsContent section="appearance" />);
    const row = screen.getByTestId('settings-portraits');
    expect(
      within(row)
        .getAllByRole('radio')
        .map((r) => r.props.accessibilityLabel),
    ).toEqual(['Painted', 'Engraved', 'Flat', 'Initials']);
    expect(within(row).getByRole('radio', { name: 'Painted', checked: true })).toBeTruthy();
    await fireEvent.press(within(row).getByRole('radio', { name: 'Initials' }));
    expect(useSettings.getState().portraitStyle).toBe('initials');
    await fireEvent.press(within(row).getByRole('radio', { name: 'Flat' }));
    expect(useSettings.getState().portraitStyle).toBe('flat');
  });

  // Four equal segments in the 280 wide inline control cut the words to "Pain...".
  it('puts the portrait choices under their label, wrapping, even in a wide card', async () => {
    await render(<SettingsContent section="appearance" />);
    await fireEvent(screen.getByTestId('settings-pane-appearance'), 'layout', {
      nativeEvent: { layout: { width: 800, height: 600, x: 0, y: 0 } },
    });
    const rowClass = (id: string) => String(screen.getByTestId(id).props.className);
    expect(rowClass('settings-high-contrast')).toContain('flex-row');
    expect(rowClass('settings-portraits')).not.toContain('flex-row');
    const row = within(screen.getByTestId('settings-portraits'));
    expect(String(row.getByLabelText('Portraits').props.className)).toContain('flex-wrap');
    expect(String(row.getByRole('radio', { name: 'Engraved' }).props.className)).not.toContain(
      'flex-1',
    );
  });

  it('keeps the version line', async () => {
    await render(<SettingsContent />);
    expect(screen.getByText(/^AudioSilo v/)).toBeTruthy();
  });

  it('insets its scroller for the iOS tab bar itself, stacked and split', async () => {
    // In the You hub it sits under the segmented control, so react-native-screens does
    // not find it: "Add a server" and the version line scrolled under the tab bar.
    await render(<SettingsContent embedded />);
    await layOut(390);
    expect(screen.getByTestId('settings-scroll').props.contentInsetAdjustmentBehavior).toBe(
      'automatic',
    );
    mockLayout = 'desktop';
    await render(<SettingsContent />);
    await layOut(1200);
    expect(screen.getByTestId('settings-nav')).toBeTruthy();
    expect(screen.getByTestId('settings-scroll').props.contentInsetAdjustmentBehavior).toBe(
      'automatic',
    );
  });
});
