import { render, screen } from '@testing-library/react-native';

import { resetProfilesForTests } from '@/stores/profiles';
import { setFontScale } from '@/testing/font-scale';
import { seedProfile } from '@/testing/seed-profile';

import { ListeningAsCard } from './listening-as-card';

jest.mock('@/theme/theme-provider', () => ({ useTheme: () => ({ scheme: 'light' }) }));

afterEach(resetProfilesForTests);

describe('ListeningAsCard', () => {
  // fe#305: at a 20 px browser font (1.25, below large text) on a 320 px screen the
  // button squeezed "LISTENING AS" to one letter per line.
  it('keeps the words a min width and lets the button wrap below them', async () => {
    seedProfile();
    try {
      await setFontScale(1.25);
      await render(<ListeningAsCard />);
      expect(screen.getByText('Leo')).toBeTruthy();
      expect(String(screen.getByTestId('listening-as').props.className)).toContain('flex-wrap');
      const words = String(screen.getByTestId('listening-as-words').props.className);
      expect(words).toContain('min-w-28');
      expect(words).not.toContain('min-w-0');
      expect(String(screen.getByLabelText("Who's listening?").props.className)).toContain(
        'max-w-full',
      );
    } finally {
      await setFontScale(1);
    }
  });
});
