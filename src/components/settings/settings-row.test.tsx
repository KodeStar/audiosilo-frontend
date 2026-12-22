import { render, screen } from '@testing-library/react-native';

import { Text } from '@/components/ui/text';
import { setFontScale } from '@/testing/font-scale';

import { SettingRow } from './settings-row';

const rowClass = () => String(screen.getByTestId('row').props.className);

describe('SettingRow under large text (fe#267)', () => {
  afterEach(async () => {
    await setFontScale(1);
  });

  it('puts a compact control beside its label at the default size', async () => {
    await render(
      <SettingRow label="Skip forward" testID="row">
        <Text>stepper</Text>
      </SettingRow>,
    );
    expect(rowClass()).toContain('flex-row');
  });

  it('puts every control under its label past the large-text threshold', async () => {
    await setFontScale(1.3);
    await render(
      <SettingRow label="Skip forward" testID="row">
        <Text>stepper</Text>
      </SettingRow>,
    );
    expect(rowClass()).not.toContain('flex-row');
    expect(String(screen.getByTestId('row-text').props.className)).not.toContain('flex-1');
  });

  // fe#305: at a 20 px browser font (1.25, below the threshold) on a 320 px screen the
  // stepper left "Skip back" one letter per line. The words keep a rem min width and the
  // row wraps, so the stepper moves under them when the row is too narrow.
  it('keeps the words a min width below the threshold, the row wrapping', async () => {
    await setFontScale(1.25);
    await render(
      <SettingRow label="Skip back" testID="row">
        <Text>stepper</Text>
      </SettingRow>,
    );
    expect(rowClass()).toContain('flex-row');
    expect(rowClass()).toContain('flex-wrap');
    const words = String(screen.getByTestId('row-text').props.className);
    expect(words).toContain('min-w-20');
    expect(words).not.toContain('min-w-0');
  });
});
