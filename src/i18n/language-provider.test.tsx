import { act, render, waitFor } from '@testing-library/react-native';

import { getItem, setItem } from '@/lib/storage';

import de from './locales/de.json';
import fr from './locales/fr.json';
import italian from './locales/it.json';

jest.mock('expo-localization', () => ({ getLocales: () => [{ languageCode: 'en' }] }));

// eslint-disable-next-line import/first
import * as i18nModule from './index';
// eslint-disable-next-line import/first
import i18n, { switchLanguage } from './index';
// eslint-disable-next-line import/first
import {
  LANGUAGE_WAIT_MS,
  LanguageProvider,
  readLanguagePref,
  restoreLanguage,
  useLanguage,
} from './language-provider';

const STORAGE_KEY = 'audiosilo.language';

type LangValue = ReturnType<typeof useLanguage>;

/** Capture the live context value so async assertions can poll it. The provider
 * gates render on hydration, so this probe only runs once hydration resolves. */
function Probe({ onValue }: { onValue: (v: LangValue) => void }) {
  onValue(useLanguage());
  return null;
}

/** RNTL 14's render is async: awaiting it keeps the provider's hydration inside act. */
async function mountProvider() {
  let latest: LangValue | null = null;
  await render(
    <LanguageProvider>
      <Probe onValue={(v) => (latest = v)} />
    </LanguageProvider>,
  );
  return () => latest;
}

afterEach(async () => {
  await setItem(STORAGE_KEY, 'system');
  await switchLanguage('en');
});

describe('LanguageProvider', () => {
  it('coerces an invalid persisted pref to "system"', async () => {
    await setItem(STORAGE_KEY, 'not-a-language');
    const value = await mountProvider();

    await waitFor(() => expect(value()).toBeTruthy());
    expect(value()!.pref).toBe('system');
  });

  it('loads and applies a valid persisted pref', async () => {
    await setItem(STORAGE_KEY, 'de');
    const value = await mountProvider();

    await waitFor(() => expect(value()).toBeTruthy());
    expect(value()!.pref).toBe('de');
    expect(i18n.language).toBe('de');
  });

  it('paints first in the saved language, its catalog required before (only English starts in)', async () => {
    i18n.removeResourceBundle('de', 'translation');
    await setItem(STORAGE_KEY, 'de');
    const firstPaint: string[] = [];
    await render(
      <LanguageProvider>
        <Probe onValue={() => firstPaint.push(i18n.t('settings.title'))} />
      </LanguageProvider>,
    );
    await waitFor(() => expect(firstPaint.length).toBeGreaterThan(0));
    expect(firstPaint[0]).toBe(de.settings.title);
    expect(firstPaint[0]).not.toBe('Settings');
  });

  it('paints in English when the saved language is slow to load, then switches to it', async () => {
    await setItem(STORAGE_KEY, 'fr');
    // The web's fr chunk, still on its way.
    let arrive: () => void = () => {};
    const realSwitch = i18nModule.switchLanguage;
    const switching = jest.spyOn(i18nModule, 'switchLanguage').mockImplementation(
      (code) =>
        new Promise<void>((resolve) => {
          arrive = () => {
            void realSwitch(code).then(resolve);
          };
        }),
    );
    jest.useFakeTimers();
    try {
      const value = await mountProvider();
      expect(value()).toBeNull();
      await act(async () => {
        jest.advanceTimersByTime(LANGUAGE_WAIT_MS);
      });
      await waitFor(() => expect(value()).toBeTruthy());
      expect(value()!.pref).toBe('fr');
      expect(i18n.language).toBe('en');
      await act(async () => {
        arrive();
      });
      await waitFor(() => expect(i18n.language).toBe('fr'));
      expect(i18n.t('settings.title')).toBe(fr.settings.title);
    } finally {
      jest.useRealTimers();
      switching.mockRestore();
    }
  });

  it('persists a pref change via setPref', async () => {
    const value = await mountProvider();
    await waitFor(() => expect(value()).toBeTruthy());

    await act(async () => {
      value()!.setPref('es');
    });

    await waitFor(() => expect(value()!.pref).toBe('es'));
    expect(await getItem<string>(STORAGE_KEY)).toBe('es');
  });
});

describe('readLanguagePref / restoreLanguage (outside React)', () => {
  it('reads the stored pref, and "system" for anything unreadable', async () => {
    await setItem(STORAGE_KEY, 'fr');
    expect(await readLanguagePref()).toBe('fr');
    await setItem(STORAGE_KEY, 'not-a-language');
    expect(await readLanguagePref()).toBe('system');
  });

  it('applies the stored pref to i18next, its catalog brought in (the car task)', async () => {
    i18n.removeResourceBundle('it', 'translation');
    await setItem(STORAGE_KEY, 'it');
    await restoreLanguage();
    expect(i18n.language).toBe('it');
    expect(i18n.t('settings.title')).toBe(italian.settings.title);
  });
});
