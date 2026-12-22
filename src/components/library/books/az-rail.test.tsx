import { render, screen } from '@testing-library/react-native';

import { AzRail } from './az-rail';

jest.mock('@/theme/theme-provider', () => ({ useTheme: () => ({ scheme: 'light' }) }));

describe('AzRail', () => {
  // fe#305, audit C9: the letters overlapped at 2x. A fixed-pitch rail caps them at 1.3x,
  // on native and in the web twin.
  it.each([false, true])('caps the letters at 1.3x (compact %s)', async (compact) => {
    await render(<AzRail present={new Set(['A', 'B'])} onJump={jest.fn()} compact={compact} />);
    const letter = screen.getByText('A');
    expect(letter.props.maxFontSizeMultiplier).toBe(1.3);
    expect(String(letter.props.className)).toMatch(/web:text-\[length:min\([\d.]+rem,[\d.]+px\)\]/);
    expect(screen.getByLabelText('Jump to A')).toBeTruthy();
  });
});
