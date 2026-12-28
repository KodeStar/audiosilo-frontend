import type AsyncStorageType from '@react-native-async-storage/async-storage';

import type {
  followDownloadSettings as FollowDownloadSettings,
  useSettings as UseSettings,
} from '@/stores/settings';
import { fakeBrowser } from '@/testing/fake-browser';

const KEY = 'audiosilo.settings';

// Exercises the real settings store over the in-memory AsyncStorage mock (jest.setup).
// Whether the store has hydrated is MODULE state (`persistedDocument`), so each test
// gets a fresh module registry - and with it a fresh store and an empty storage mock.
let AsyncStorage: typeof AsyncStorageType;
let useSettings: typeof UseSettings;
let followDownloadSettings: typeof FollowDownloadSettings;
// `os` sets the fresh registry's Platform.OS before the store module (and its DEFAULTS)
// loads; the jest preset's own platform otherwise.
function load(os?: string) {
  jest.resetModules();
  /* eslint-disable @typescript-eslint/no-require-imports */
  if (os) require('react-native').Platform.OS = os;
  AsyncStorage = require('@react-native-async-storage/async-storage').default;
  ({ useSettings, followDownloadSettings } =
    require('@/stores/settings') as typeof import('@/stores/settings'));
  /* eslint-enable @typescript-eslint/no-require-imports */
}

// A cold start over what is now in storage: a new store, the same stored blob.
async function restart() {
  const blob = await AsyncStorage.getItem(KEY);
  load();
  if (blob) await AsyncStorage.setItem(KEY, blob);
  await useSettings.getState().hydrate();
}

describe('settings store', () => {
  beforeEach(() => load());

  it('exposes the defaults before hydrate', () => {
    const s = useSettings.getState();
    expect(s.skipForward).toBe(30);
    expect(s.skipBackward).toBe(15);
    expect(s.defaultRate).toBe(1);
    expect(s.autoRewindMax).toBe(5);
    expect(s.autoPlayNext).toBe(false);
    expect(s.autoDownloadNext).toBe('wifi');
    expect(s.autoDeleteFinished).toBe(true);
  });

  it('fills missing keys from DEFAULTS for a partial persisted blob', async () => {
    await AsyncStorage.setItem(KEY, JSON.stringify({ skipForward: 45, defaultRate: 1.5 }));
    await useSettings.getState().hydrate();
    const s = useSettings.getState();
    expect(s.skipForward).toBe(45); // from saved
    expect(s.defaultRate).toBe(1.5); // from saved
    expect(s.skipBackward).toBe(15); // filled from DEFAULTS
    expect(s.autoRewindMax).toBe(5); // filled from DEFAULTS
  });

  it('stays at DEFAULTS when nothing is persisted', async () => {
    await useSettings.getState().hydrate();
    const s = useSettings.getState();
    expect(s.skipForward).toBe(30);
    expect(s.skipBackward).toBe(15);
    expect(s.defaultRate).toBe(1);
    expect(s.autoRewindMax).toBe(5);
  });

  it('persists the full merged settings object when a setter runs', async () => {
    await useSettings.getState().hydrate();
    useSettings.getState().setSkipForward(60);
    expect(useSettings.getState().skipForward).toBe(60);

    // The setter writes the merged object (all keys), not just the changed one.
    expect(AsyncStorage.setItem).toHaveBeenCalledWith(
      KEY,
      JSON.stringify({
        skipForward: 60,
        skipBackward: 15,
        defaultRate: 1,
        autoRewindMax: 5,
        virtualChapterInterval: 30 * 60,
        autoPlayNext: false,
        autoDownloadNext: 'wifi',
        autoDownloadEpisodes: false,
        keepAhead: 0,
        keepEpisodes: 0,
        autoDeleteFinished: true,
        autoSleepTimer: false,
        autoSleepFrom: '22:00',
        autoSleepUntil: '06:00',
        autoSleepType: 'chapter',
        shakeToExtend: true,
        shakeSensitivity: 'medium',
        smartSpeed: false,
        voiceBoost: false,
        headphoneKeys: 'skip',
        seekLocked: false,
        portraitStyle: 'painted',
        version: 1,
      }),
    );

    // And the persisted value round-trips through hydrate.
    await restart();
    expect(useSettings.getState().skipForward).toBe(60);
  });

  it('keeps a setting changed before hydration finished, and the stored rest', async () => {
    await AsyncStorage.setItem(KEY, JSON.stringify({ skipForward: 45, defaultRate: 1.5 }));
    useSettings.getState().setSkipForward(60);
    // Held back: writing now would persist a document missing the stored defaultRate.
    expect(AsyncStorage.setItem).toHaveBeenCalledTimes(1); // the seed above only
    await useSettings.getState().hydrate();
    expect(useSettings.getState().skipForward).toBe(60);
    expect(useSettings.getState().defaultRate).toBe(1.5);
    expect(JSON.parse((await AsyncStorage.getItem(KEY))!)).toMatchObject({
      skipForward: 60,
      defaultRate: 1.5,
    });
  });

  it('persists and round-trips the end-of-book settings', async () => {
    await useSettings.getState().hydrate();
    useSettings.getState().setAutoPlayNext(true);
    useSettings.getState().setAutoDownloadNext('always');
    useSettings.getState().setAutoDeleteFinished(false);

    const s = useSettings.getState();
    expect(s.autoPlayNext).toBe(true);
    expect(s.autoDownloadNext).toBe('always');
    expect(s.autoDeleteFinished).toBe(false);

    await restart();
    const h = useSettings.getState();
    expect(h.autoPlayNext).toBe(true);
    expect(h.autoDownloadNext).toBe('always');
    expect(h.autoDeleteFinished).toBe(false);
  });

  it('persists and round-trips the auto-sleep-timer settings', async () => {
    await useSettings.getState().hydrate();
    useSettings.getState().setAutoSleepTimer(true);
    useSettings.getState().setAutoSleepFrom('21:30');
    useSettings.getState().setAutoSleepUntil('05:30');
    useSettings.getState().setAutoSleepType('30');

    await restart();
    const h = useSettings.getState();
    expect(h.autoSleepTimer).toBe(true);
    expect(h.autoSleepFrom).toBe('21:30');
    expect(h.autoSleepUntil).toBe('05:30');
    expect(h.autoSleepType).toBe('30');
  });

  it('merges the auto-sleep defaults into a blob saved before the feature existed', async () => {
    await AsyncStorage.setItem(KEY, JSON.stringify({ skipForward: 45 }));
    await useSettings.getState().hydrate();
    const s = useSettings.getState();
    expect(s.autoSleepTimer).toBe(false);
    expect(s.autoSleepFrom).toBe('22:00');
    expect(s.autoSleepUntil).toBe('06:00');
    expect(s.autoSleepType).toBe('chapter');
  });

  it('keeps the next books ready only at a valid choice, off by default', async () => {
    expect(useSettings.getState().keepAhead).toBe(0);
    await AsyncStorage.setItem(KEY, JSON.stringify({ keepAhead: 7 }));
    await useSettings.getState().hydrate();
    expect(useSettings.getState().keepAhead).toBe(0);
    useSettings.getState().setKeepAhead(2);
    await restart();
    expect(useSettings.getState().keepAhead).toBe(2);
  });

  it('shakes to extend at medium sensitivity for a blob saved before the settings existed', async () => {
    await AsyncStorage.setItem(KEY, JSON.stringify({ skipForward: 45 }));
    await useSettings.getState().hydrate();
    expect(useSettings.getState().shakeToExtend).toBe(true);
    expect(useSettings.getState().shakeSensitivity).toBe('medium');
  });

  it('reads a corrupt stored shake setting as the default', async () => {
    await AsyncStorage.setItem(
      KEY,
      JSON.stringify({ shakeToExtend: 'yes', shakeSensitivity: 'extreme' }),
    );
    await useSettings.getState().hydrate();
    // Only an explicit false switches the feature off.
    expect(useSettings.getState().shakeToExtend).toBe(true);
    expect(useSettings.getState().shakeSensitivity).toBe('medium');
  });

  it('persists and round-trips the shake settings', async () => {
    await useSettings.getState().hydrate();
    useSettings.getState().setShakeToExtend(false);
    useSettings.getState().setShakeSensitivity('high');
    await restart();
    expect(useSettings.getState().shakeToExtend).toBe(false);
    expect(useSettings.getState().shakeSensitivity).toBe('high');
  });

  it('keeps Smart Speed and Voice Boost off for a blob saved before they existed, or a corrupt one', async () => {
    await AsyncStorage.setItem(KEY, JSON.stringify({ skipForward: 45 }));
    await useSettings.getState().hydrate();
    expect(useSettings.getState().smartSpeed).toBe(false);
    expect(useSettings.getState().voiceBoost).toBe(false);

    load();
    await AsyncStorage.setItem(KEY, JSON.stringify({ smartSpeed: 'yes', voiceBoost: 1 }));
    await useSettings.getState().hydrate();
    expect(useSettings.getState().smartSpeed).toBe(false);
    expect(useSettings.getState().voiceBoost).toBe(false);
  });

  // fe#166 (D4b): episodes download on start only once the listener turns it on.
  it('keeps episode downloads on start off until turned on, and round-trips it', async () => {
    await AsyncStorage.setItem(KEY, JSON.stringify({ skipForward: 45 }));
    await useSettings.getState().hydrate();
    expect(useSettings.getState().autoDownloadEpisodes).toBe(false);
    load();
    await AsyncStorage.setItem(KEY, JSON.stringify({ autoDownloadEpisodes: 'yes' }));
    await useSettings.getState().hydrate();
    expect(useSettings.getState().autoDownloadEpisodes).toBe(false);
    useSettings.getState().setAutoDownloadEpisodes(true);
    await restart();
    expect(useSettings.getState().autoDownloadEpisodes).toBe(true);
  });

  // fe#279: a document saved before the setting (an upgrade) keeps its own values and no episodes.
  it('keeps the latest episodes off for an older document or an invalid count, and round-trips it', async () => {
    await AsyncStorage.setItem(KEY, JSON.stringify({ skipForward: 45, keepAhead: 2, version: 1 }));
    await useSettings.getState().hydrate();
    expect(useSettings.getState()).toMatchObject({
      skipForward: 45,
      keepAhead: 2,
      keepEpisodes: 0,
    });
    load();
    await AsyncStorage.setItem(KEY, JSON.stringify({ keepEpisodes: 2 }));
    await useSettings.getState().hydrate();
    expect(useSettings.getState().keepEpisodes).toBe(0);
    useSettings.getState().setKeepEpisodes(5);
    await restart();
    expect(useSettings.getState().keepEpisodes).toBe(5);
  });

  // Two tabs share their downloads: with a number each, one fetches what the other removes, and
  // with Never in one the other still fetched (fe#719).
  it('takes the download settings another tab chose, and nothing else', async () => {
    const browser = fakeBrowser();
    const [here, there] = [browser.tab(), browser.tab()];
    await useSettings.getState().hydrate();
    useSettings.getState().setKeepEpisodes(5);
    const stop = followDownloadSettings(here);
    const save = async (doc: unknown) => {
      there.localStorage.setItem(KEY, typeof doc === 'string' ? doc : JSON.stringify(doc));
      await Promise.resolve();
      return useSettings.getState().keepEpisodes;
    };
    expect(await save({ keepEpisodes: 1, skipForward: 45 })).toBe(1);
    expect(useSettings.getState().skipForward).toBe(30);
    // A tab on an older build saves no number; a broken document says nothing.
    expect(await save({ skipForward: 60 })).toBe(1);
    expect(await save('{')).toBe(1);
    expect(await save({ keepEpisodes: 0 })).toBe(0);
    const mode = async (doc: object) => {
      await save(doc);
      return useSettings.getState().autoDownloadNext;
    };
    useSettings.getState().setAutoDownloadNext('always');
    expect(await mode({ keepEpisodes: 0, autoDownloadNext: 'never' })).toBe('never');
    // Neither an older build's document nor a value that is no choice turns them back on.
    expect(await mode({ autoDownloadNext: 'always' })).toBe('never');
    expect(await mode({ keepEpisodes: 0, autoDownloadNext: 'sometimes' })).toBe('never');
    expect(await mode({ keepEpisodes: 0 })).toBe('never');
    // This tab's next save keeps it.
    useSettings.getState().setSkipForward(45);
    await Promise.resolve();
    expect(JSON.parse((await AsyncStorage.getItem(KEY))!)).toMatchObject({
      autoDownloadNext: 'never',
    });
    expect(await mode({ keepEpisodes: 0, autoDownloadNext: 'wifi' })).toBe('wifi');
    stop();
    expect(await save({ keepEpisodes: 3 })).toBe(0);
  });

  // Turned off in one tab, another went on downloading, and its next save turned them back on.
  it('follows the next books and the episodes on start across tabs, and saves them as they are', async () => {
    const browser = fakeBrowser();
    const [here, there] = [browser.tab(), browser.tab()];
    await useSettings.getState().hydrate();
    useSettings.getState().setKeepAhead(2);
    useSettings.getState().setAutoDownloadEpisodes(true);
    const stop = followDownloadSettings(here);
    const save = async (doc: object) => {
      there.localStorage.setItem(KEY, JSON.stringify(doc));
      await Promise.resolve();
      const { keepAhead, autoDownloadEpisodes } = useSettings.getState();
      return { keepAhead, autoDownloadEpisodes };
    };
    const off = { keepAhead: 0, autoDownloadEpisodes: false };
    expect(await save({ keepEpisodes: 0, ...off })).toEqual(off);
    useSettings.getState().setSkipForward(45);
    await Promise.resolve();
    expect(JSON.parse((await AsyncStorage.getItem(KEY))!)).toMatchObject(off);
    // Anything that is no choice is off, as it is when a tab loads.
    expect(await save({ keepEpisodes: 0, keepAhead: 9, autoDownloadEpisodes: 'yes' })).toEqual(off);
    const on = { keepAhead: 3, autoDownloadEpisodes: true };
    expect(await save({ keepEpisodes: 0, ...on })).toEqual(on);
    // An older build's document says nothing of them.
    expect(await save(off)).toEqual(on);
    stop();
    expect(await save({ keepEpisodes: 0, ...off })).toEqual(on);
  });

  // Its services load after the first paint: a choice made elsewhere since it read its settings
  // was never heard, and its next save undid it in every tab.
  it('takes what another tab chose before this one was listening', async () => {
    load('web');
    const stored = JSON.stringify({ keepEpisodes: 1, autoDownloadNext: 'never', skipForward: 45 });
    const real = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: { getItem: (key: string) => (key === KEY ? stored : null) },
    });
    try {
      useSettings.setState({ keepEpisodes: 3, autoDownloadNext: 'wifi' });
      followDownloadSettings(fakeBrowser().tab())();
      expect(useSettings.getState()).toMatchObject({
        keepEpisodes: 1,
        autoDownloadNext: 'never',
        skipForward: 30,
      });
    } finally {
      if (real) Object.defineProperty(globalThis, 'localStorage', real);
      else delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });

  it('persists and round-trips Smart Speed and Voice Boost', async () => {
    await useSettings.getState().hydrate();
    useSettings.getState().setSmartSpeed(true);
    useSettings.getState().setVoiceBoost(true);
    await restart();
    expect(useSettings.getState().smartSpeed).toBe(true);
    expect(useSettings.getState().voiceBoost).toBe(true);
  });

  it('skips on the headphone buttons, seek controls unlocked, for an older or a corrupt blob', async () => {
    await AsyncStorage.setItem(KEY, JSON.stringify({ skipForward: 45 }));
    await useSettings.getState().hydrate();
    expect(useSettings.getState()).toMatchObject({ headphoneKeys: 'skip', seekLocked: false });

    load();
    await AsyncStorage.setItem(KEY, JSON.stringify({ headphoneKeys: 'track', seekLocked: 'on' }));
    await useSettings.getState().hydrate();
    expect(useSettings.getState()).toMatchObject({ headphoneKeys: 'skip', seekLocked: false });
  });

  it('persists and round-trips the headphone buttons and the seek lock', async () => {
    await useSettings.getState().hydrate();
    useSettings.getState().setHeadphoneKeys('chapter');
    useSettings.getState().setSeekLocked(true);
    await restart();
    expect(useSettings.getState()).toMatchObject({ headphoneKeys: 'chapter', seekLocked: true });
  });

  it('pictures people in the painted style for a blob saved before the setting, or a corrupt one', async () => {
    await AsyncStorage.setItem(KEY, JSON.stringify({ skipForward: 45 }));
    await useSettings.getState().hydrate();
    expect(useSettings.getState().portraitStyle).toBe('painted');

    load();
    await AsyncStorage.setItem(KEY, JSON.stringify({ portraitStyle: 'photo' }));
    await useSettings.getState().hydrate();
    expect(useSettings.getState().portraitStyle).toBe('painted');
  });

  it('persists and round-trips the portrait style', async () => {
    await useSettings.getState().hydrate();
    useSettings.getState().setPortraitStyle('initials');
    await restart();
    expect(useSettings.getState().portraitStyle).toBe('initials');
    useSettings.getState().setPortraitStyle('engraved');
    await restart();
    expect(useSettings.getState().portraitStyle).toBe('engraved');
  });
});

// PERF-SPIKE P3: a browser cannot tell Wi-Fi from mobile data, so the web starts with
// automatic downloads off, and a stored 'wifi' saved before that (the old default) is
// migrated once to 'never'. The apps' default and stored values stay as they were.
describe('settings store, automatic downloads per platform', () => {
  const realOS = jest.requireActual<typeof import('react-native')>('react-native').Platform.OS;
  afterEach(() => load(realOS));

  async function hydrated(os: string, blob?: object) {
    load(os);
    if (blob) await AsyncStorage.setItem(KEY, JSON.stringify(blob));
    await useSettings.getState().hydrate();
    return useSettings.getState().autoDownloadNext;
  }

  it('defaults to never on the web and on Wi-Fi in the apps', async () => {
    for (const [os, mode] of [
      ['web', 'never'],
      ['ios', 'wifi'],
      ['android', 'wifi'],
    ] as const) {
      load(os);
      expect(useSettings.getState().autoDownloadNext).toBe(mode);
      await useSettings.getState().hydrate();
      expect(useSettings.getState().autoDownloadNext).toBe(mode);
    }
  });

  it('migrates a web blob saved before the change from wifi to never, keeps always', async () => {
    expect(await hydrated('web', { skipForward: 45, autoDownloadNext: 'wifi' })).toBe('never');
    expect(useSettings.getState().skipForward).toBe(45);
    expect(await hydrated('web', { autoDownloadNext: 'always' })).toBe('always');
    expect(await hydrated('web', { autoDownloadNext: 'never' })).toBe('never');
  });

  it('keeps a web wifi that Keep the next books ready relies on', async () => {
    expect(await hydrated('web', { autoDownloadNext: 'wifi', keepAhead: 2 })).toBe('wifi');
    expect(useSettings.getState().keepAhead).toBe(2);
  });

  it('leaves the apps stored values alone', async () => {
    for (const os of ['ios', 'android']) {
      expect(await hydrated(os, { autoDownloadNext: 'wifi' })).toBe('wifi');
      expect(await hydrated(os, { autoDownloadNext: 'never' })).toBe('never');
      expect(await hydrated(os, { autoDownloadNext: 'always' })).toBe('always');
    }
  });

  it('migrates only once: a wifi chosen on the web afterwards is kept', async () => {
    expect(await hydrated('web', { autoDownloadNext: 'wifi' })).toBe('never');
    useSettings.getState().setAutoDownloadNext('wifi');
    expect(JSON.parse((await AsyncStorage.getItem(KEY))!)).toMatchObject({
      autoDownloadNext: 'wifi',
      version: 1,
    });
    const blob = JSON.parse((await AsyncStorage.getItem(KEY))!);
    expect(await hydrated('web', blob)).toBe('wifi');
  });

  // fe#196: a bundle from before 2.5.1 still open in a tab saves the document without
  // `version`; the next load must not migrate a deliberate wifi again.
  it('migrates once per browser, whatever a stale tab saved since', async () => {
    expect(await hydrated('web', { autoDownloadNext: 'wifi' })).toBe('never');
    useSettings.getState().setAutoDownloadNext('wifi');
    const flag = await AsyncStorage.getItem('audiosilo.settingsMigrated');
    expect(flag).not.toBeNull();
    // The old tab's save: the listener's wifi, no version.
    const { version: _dropped, ...stale } = JSON.parse((await AsyncStorage.getItem(KEY))!);
    load('web');
    await AsyncStorage.setItem('audiosilo.settingsMigrated', flag!);
    await AsyncStorage.setItem(KEY, JSON.stringify(stale));
    await useSettings.getState().hydrate();
    expect(useSettings.getState().autoDownloadNext).toBe('wifi');
  });

  it('leaves the migration to the next load when this one could not save it', async () => {
    load('web');
    await AsyncStorage.setItem(KEY, JSON.stringify({ autoDownloadNext: 'wifi' }));
    const write = jest.spyOn(AsyncStorage, 'setItem').mockRejectedValueOnce(new Error('quota'));
    await useSettings.getState().hydrate();
    write.mockRestore();
    expect(await AsyncStorage.getItem('audiosilo.settingsMigrated')).toBeNull();
    expect(JSON.parse((await AsyncStorage.getItem(KEY))!)).toEqual({ autoDownloadNext: 'wifi' });
  });

  it('keeps a deliberate wifi saved by 2.5.0 (with its version) on the first load', async () => {
    expect(await hydrated('web', { autoDownloadNext: 'wifi', version: 1 })).toBe('wifi');
    expect(await AsyncStorage.getItem('audiosilo.settingsMigrated')).not.toBeNull();
  });

  it('saves the version with any setting, and keeps it out of the store', async () => {
    expect(await hydrated('web', { autoDownloadNext: 'wifi' })).toBe('never');
    useSettings.getState().setSkipForward(60);
    expect(JSON.parse((await AsyncStorage.getItem(KEY))!)).toMatchObject({
      autoDownloadNext: 'never',
      skipForward: 60,
      version: 1,
    });
    expect('version' in useSettings.getState()).toBe(false);
  });

  it('writes the migrated value when a change made before hydration is merged in', async () => {
    load('web');
    await AsyncStorage.setItem(KEY, JSON.stringify({ autoDownloadNext: 'wifi' }));
    useSettings.getState().setSkipForward(60);
    await useSettings.getState().hydrate();
    expect(JSON.parse((await AsyncStorage.getItem(KEY))!)).toMatchObject({
      autoDownloadNext: 'never',
      skipForward: 60,
      version: 1,
    });
  });
});
