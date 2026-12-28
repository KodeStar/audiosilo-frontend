import { Platform } from 'react-native';
import { create } from 'zustand';

import type { PortraitStyle } from '@/api/types';

import { getItemStrict, persistedDocument, setItem, setItemStrict } from '@/lib/storage';
import { isRecord } from '@/lib/storage-keys';
import { onStoredChange, type TabChannelEnv } from '@/lib/tab-channel';
import { webLocalStorage } from '@/lib/tab-lock';
import { DEFAULT_VIRTUAL_CHAPTER_INTERVAL } from '@/playback/book-queue';

/** When the player may auto-download a book to the device: never, only on an
 * unmetered (wifi/ethernet) connection, or always. */
export type AutoDownloadMode = 'never' | 'wifi' | 'always';

/** How many books after the current one to keep downloaded ("Keep the next books
 * ready"): 0 is off. Rules and the planner live in `src/downloads/keep-ahead.ts`. */
export type KeepAhead = 0 | 1 | 2 | 3;
export const KEEP_AHEAD_CHOICES: readonly KeepAhead[] = [0, 1, 2, 3];

/** A stored value read back as a valid choice: anything that isn't one is off. */
export function toKeepAhead(value: unknown): KeepAhead {
  return KEEP_AHEAD_CHOICES.includes(value as KeepAhead) ? (value as KeepAhead) : 0;
}

/** How many of the newest episodes of each followed show to keep downloaded ("Keep the
 * latest episodes", fe#279): 0 is off. Rules live in `src/downloads/latest-episodes.ts`. */
export type KeepEpisodes = 0 | 1 | 3 | 5;
export const KEEP_EPISODES_CHOICES: readonly KeepEpisodes[] = [0, 1, 3, 5];

/** A stored value read back as a valid choice: anything that isn't one is off. */
function toKeepEpisodes(value: unknown): KeepEpisodes {
  return KEEP_EPISODES_CHOICES.includes(value as KeepEpisodes) ? (value as KeepEpisodes) : 0;
}

/** What an auto-armed sleep timer does: stop at the end of the current chapter, or
 * after a fixed number of minutes. The numeric members are minutes; a string union
 * keeps the value trivially persistable and every `switch` over it exhaustive. */
export type AutoSleepType = 'chapter' | '15' | '30' | '45' | '60';

/** How hard a shake has to be to keep a sleep timer going (`use-shake-to-extend.ts` maps
 * each to its detector tuning). `medium` is the tuning the detector always had. */
export type ShakeSensitivity = 'low' | 'medium' | 'high';
export const SHAKE_SENSITIVITIES: readonly ShakeSensitivity[] = ['low', 'medium', 'high'];

/** A stored value read back as a valid choice: anything that isn't one is `medium`. */
export function toShakeSensitivity(value: unknown): ShakeSensitivity {
  return SHAKE_SENSITIVITIES.includes(value as ShakeSensitivity)
    ? (value as ShakeSensitivity)
    : 'medium';
}

/** What a next / previous track press does (fe#247; whose, at `headphoneKeys` below): `skip` by
 * the skip lengths, or step by `chapter`. */
export type HeadphoneKeys = 'skip' | 'chapter';
export const HEADPHONE_KEYS: readonly HeadphoneKeys[] = ['skip', 'chapter'];

/** How authors and narrators are pictured: a portrait in one illustration style (another
 * style, then the monogram, when the person has none in it), or their initials only, which
 * never asks the server for a portrait. */
export type PortraitChoice = PortraitStyle | 'initials';
/** The illustration styles, in the order a portrait falls back through them and Settings
 * offers them. */
export const PORTRAIT_STYLES: readonly PortraitStyle[] = ['painted', 'engraved', 'flat'];
export const PORTRAIT_CHOICES: readonly PortraitChoice[] = [...PORTRAIT_STYLES, 'initials'];

/** A stored value read back as a valid choice: anything that isn't one is `painted`. */
function toPortraitChoice(value: unknown): PortraitChoice {
  return PORTRAIT_CHOICES.includes(value as PortraitChoice) ? (value as PortraitChoice) : 'painted';
}

export type PlaybackSettings = {
  /** Skip-forward jump in seconds. */
  skipForward: number;
  /** Skip-backward jump in seconds. */
  skipBackward: number;
  /** Default playback speed for a book with no saved speed. */
  defaultRate: number;
  /** Max seconds to rewind when resuming after a pause (0 = disabled). */
  autoRewindMax: number;
  /** Length (seconds) of the virtual chapters synthesized for a long, chapterless
   * single-file book so chapter navigation works. */
  virtualChapterInterval: number;
  /** Auto-start the next book in a series when the current one finishes. */
  autoPlayNext: boolean;
  /** Whether/when to download a book to the device when you start listening to it (the
   * player then switches to the local copy once the download finishes). The persisted key
   * is still `autoDownloadNext` for hydration compatibility - it originally prefetched the
   * *next* book in a series near the current one's end; do not rename it. Off by default on
   * the web, on Wi-Fi in the apps (`defaultAutoDownload`). */
  autoDownloadNext: AutoDownloadMode;
  /** Also download a podcast episode when you start listening to it (fe#166, D4b), under
   * the same `autoDownloadNext` network rule; one not on its server yet is fetched there
   * first. Off by default: episodes come and go, so the listener opts in. */
  autoDownloadEpisodes: boolean;
  /** Keep this many of the next books (Up next, then the series) downloaded while a book
   * is loaded, under the `autoDownloadNext` network rule. Off by default: it downloads on
   * its own, so the listener opts in. */
  keepAhead: KeepAhead;
  /** Keep this many of the newest episodes of each show the listener follows downloaded,
   * under the `autoDownloadNext` network rule, and remove the older ones it downloaded. Off
   * by default, like `keepAhead`. */
  keepEpisodes: KeepEpisodes;
  /** Delete a downloaded book's local files once it is marked finished. */
  autoDeleteFinished: boolean;
  /** Automatically arm a sleep timer for playback started inside the nightly window. */
  autoSleepTimer: boolean;
  /** Window start, local wall-clock "HH:MM" (24h). Parsed, stepped and window-tested
   * by the pure helpers in `@/lib/hhmm` (this store only persists the string). */
  autoSleepFrom: string;
  /** Window end, local wall-clock "HH:MM" (24h). Wraps past midnight when <= from. */
  autoSleepUntil: string;
  /** What the auto-armed timer does: end of the current chapter, or a fixed duration. */
  autoSleepType: AutoSleepType;
  /** A shake in a sleep timer's last seconds (or just after it paused) keeps listening.
   * Native only: the web has no accelerometer. */
  shakeToExtend: boolean;
  /** How hard that shake has to be. */
  shakeSensitivity: ShakeSensitivity;
  /** Smart Speed: trim the silences between words (Android only: withdrawn on iOS, never
   * the web; kept on iOS so a shared value isn't lost). Device-wide, not per book. */
  smartSpeed: boolean;
  /** Voice Boost: compress and lift speech (native, and the web outside Safari).
   * Device-wide, not per book. */
  voiceBoost: boolean;
  /** The next / previous buttons on headphones and media keys. A car's own (CarPlay,
   * Android Auto) and Android's drawn ones (lock screen) always step by chapter. */
  headphoneKeys: HeadphoneKeys;
  /** The player's padlock (fe#245): its seek controls answer with a hint and move nothing
   * (`seek-lock.tsx`). Kept until the listener unlocks them. */
  seekLocked: boolean;
  /** How authors and narrators are pictured (an appearance setting kept with these: one
   * document per device, never synced). */
  portraitStyle: PortraitChoice;
};

/** The `autoDownloadNext` a listener starts with. Off on the web: a browser cannot tell
 * Wi-Fi from mobile data, so "On Wi-Fi" there downloaded every book started on any
 * connection (PERF-SPIKE P3). The apps keep downloading on Wi-Fi. */
function defaultAutoDownload(): AutoDownloadMode {
  return Platform.OS === 'web' ? 'never' : 'wifi';
}

const DEFAULTS: PlaybackSettings = {
  skipForward: 30,
  skipBackward: 15,
  defaultRate: 1,
  autoRewindMax: 5,
  virtualChapterInterval: DEFAULT_VIRTUAL_CHAPTER_INTERVAL,
  autoPlayNext: false,
  autoDownloadNext: defaultAutoDownload(),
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
};

/** The stored document's schema version, written with every save. A document without one
 * is version 0. 1: the web's `autoDownloadNext` default became `'never'`. */
const SETTINGS_VERSION = 1;

/** The persisted document: the settings plus the schema version they were saved under. */
type StoredSettings = PlaybackSettings & { version: number };

/** Brings a document saved under an older version (`from`) up to date. Version 0 on the
 * web: the old default `'wifi'` (which the browser cannot honour) becomes `'never'`, unless
 * "Keep the next books ready" is on (an opt-in to automatic downloads that `'never'` would
 * silently stop); the apps' values are never touched. Run once per device (`migrateOnce`). */
function migrateSettings(doc: Partial<StoredSettings>, from: number): Partial<StoredSettings> {
  if (
    from < 1 &&
    Platform.OS === 'web' &&
    doc.autoDownloadNext === 'wifi' &&
    toKeepAhead(doc.keepAhead) === 0
  ) {
    return { ...doc, autoDownloadNext: 'never' };
  }
  return doc;
}

const SETTINGS_KEY = 'audiosilo.settings';
/** The newest settings migration this device has run (`SETTINGS_VERSION`), in a key of its
 * own. The document's `version` alone was not durable: a bundle from before 2.5.1 still
 * open in a browser tab saves the document without it, and the next load migrated a
 * deliberate `'wifi'` again (fe#196). */
const MIGRATED_KEY = 'audiosilo.settingsMigrated';

/** Run the migrations the stored document has not had, once (the write-once rule of the
 * theme default in `migrateStorage`): before the store's first read, from the newer of the
 * document's `version` and `MIGRATED_KEY`, then never again for that version. A read or
 * write that fails rejects before the key is set, so the next load tries again (a marker
 * read as missing would migrate a deliberate choice again; a document read as missing, or
 * not saved, would never be migrated). */
async function migrateOnce(): Promise<void> {
  const done = await getItemStrict<unknown>(MIGRATED_KEY);
  const ran = typeof done === 'number' ? done : 0;
  if (ran >= SETTINGS_VERSION) return;
  const raw = await getItemStrict<unknown>(SETTINGS_KEY);
  if (isRecord(raw)) {
    const doc = raw as Partial<StoredSettings>;
    const migrated = migrateSettings(doc, Math.max(ran, Number(doc.version) || 0));
    if (migrated !== doc) {
      await setItemStrict(SETTINGS_KEY, { ...migrated, version: SETTINGS_VERSION });
    }
  }
  await setItem(MIGRATED_KEY, SETTINGS_VERSION);
}

// A stored blob may predate a setting (DEFAULTS fill it) or not be an object at all. Its
// `version` stays out of the store (the base supplies the current one).
const stored = persistedDocument<StoredSettings>(SETTINGS_KEY, (raw) => {
  if (!isRecord(raw)) return {};
  const { version, ...rest } = raw as Partial<StoredSettings>;
  return rest;
});

type SettingsState = PlaybackSettings & {
  hydrate: () => Promise<void>;
  setSkipForward: (seconds: number) => void;
  setSkipBackward: (seconds: number) => void;
  setDefaultRate: (rate: number) => void;
  setAutoRewindMax: (seconds: number) => void;
  setVirtualChapterInterval: (seconds: number) => void;
  setAutoPlayNext: (on: boolean) => void;
  setAutoDownloadNext: (mode: AutoDownloadMode) => void;
  setAutoDownloadEpisodes: (on: boolean) => void;
  setKeepAhead: (count: KeepAhead) => void;
  setKeepEpisodes: (count: KeepEpisodes) => void;
  setAutoDeleteFinished: (on: boolean) => void;
  setAutoSleepTimer: (on: boolean) => void;
  setAutoSleepFrom: (hhmm: string) => void;
  setAutoSleepUntil: (hhmm: string) => void;
  setAutoSleepType: (type: AutoSleepType) => void;
  setShakeToExtend: (on: boolean) => void;
  setShakeSensitivity: (sensitivity: ShakeSensitivity) => void;
  setSmartSpeed: (on: boolean) => void;
  setVoiceBoost: (on: boolean) => void;
  setHeadphoneKeys: (keys: HeadphoneKeys) => void;
  setSeekLocked: (locked: boolean) => void;
  setPortraitStyle: (style: PortraitChoice) => void;
};

/** The persisted settings, under the shared hydration rule (`persistedDocument`): a
 * setting changed before hydration finished wins over its stored value, and never
 * clobbers the settings it did not touch. Hydrated once at boot by `bootstrapPlayback`. */
export const useSettings = create<SettingsState>()((set, get) => {
  // Every setter goes through here: set the one value, then persist the WHOLE document -
  // exactly the persisted keys (DEFAULTS' own), never the store's functions.
  const update = (change: Partial<PlaybackSettings>) => {
    set(change);
    const state = get();
    const doc = Object.fromEntries(
      (Object.keys(DEFAULTS) as (keyof PlaybackSettings)[]).map((k) => [k, state[k]]),
    ) as PlaybackSettings;
    stored.write(change, { ...doc, version: SETTINGS_VERSION });
  };
  return {
    ...DEFAULTS,
    hydrate: async () => {
      await migrateOnce().catch(() => {});
      await stored.hydrate({ ...DEFAULTS, version: SETTINGS_VERSION }, ({ version, ...doc }) =>
        set({
          ...doc,
          keepAhead: toKeepAhead(doc.keepAhead),
          keepEpisodes: toKeepEpisodes(doc.keepEpisodes),
          shakeToExtend: doc.shakeToExtend !== false,
          shakeSensitivity: toShakeSensitivity(doc.shakeSensitivity),
          // Off unless the stored value says on (a document from before they existed has
          // none; anything that isn't `true` is not a listener's choice).
          smartSpeed: doc.smartSpeed === true,
          autoDownloadEpisodes: doc.autoDownloadEpisodes === true,
          voiceBoost: doc.voiceBoost === true,
          headphoneKeys: doc.headphoneKeys === 'chapter' ? 'chapter' : 'skip',
          seekLocked: doc.seekLocked === true,
          portraitStyle: toPortraitChoice(doc.portraitStyle),
        }),
      );
    },
    setSkipForward: (skipForward) => update({ skipForward }),
    setSkipBackward: (skipBackward) => update({ skipBackward }),
    setDefaultRate: (defaultRate) => update({ defaultRate }),
    setAutoRewindMax: (autoRewindMax) => update({ autoRewindMax }),
    setVirtualChapterInterval: (virtualChapterInterval) => update({ virtualChapterInterval }),
    setAutoPlayNext: (autoPlayNext) => update({ autoPlayNext }),
    setAutoDownloadNext: (autoDownloadNext) => update({ autoDownloadNext }),
    setAutoDownloadEpisodes: (autoDownloadEpisodes) => update({ autoDownloadEpisodes }),
    setKeepAhead: (keepAhead) => update({ keepAhead }),
    setKeepEpisodes: (keepEpisodes) => update({ keepEpisodes }),
    setAutoDeleteFinished: (autoDeleteFinished) => update({ autoDeleteFinished }),
    setAutoSleepTimer: (autoSleepTimer) => update({ autoSleepTimer }),
    setAutoSleepFrom: (autoSleepFrom) => update({ autoSleepFrom }),
    setAutoSleepUntil: (autoSleepUntil) => update({ autoSleepUntil }),
    setAutoSleepType: (autoSleepType) => update({ autoSleepType }),
    setShakeToExtend: (shakeToExtend) => update({ shakeToExtend }),
    setShakeSensitivity: (shakeSensitivity) => update({ shakeSensitivity }),
    setSmartSpeed: (smartSpeed) => update({ smartSpeed }),
    setVoiceBoost: (voiceBoost) => update({ voiceBoost }),
    setHeadphoneKeys: (headphoneKeys) => update({ headphoneKeys }),
    setSeekLocked: (seekLocked) => update({ seekLocked }),
    setPortraitStyle: (portraitStyle) => update({ portraitStyle }),
  };
});

const AUTO_DOWNLOAD_MODES: readonly AutoDownloadMode[] = ['never', 'wifi', 'always'];

/**
 * Web: take the automatic download settings (`autoDownloadNext`, `autoDownloadEpisodes`,
 * `keepAhead`, `keepEpisodes`) as another tab stored them. The tabs share their downloads: one
 * turned off in a tab must stop in the others (fe#719), and two keeping different numbers of
 * episodes would undo each other. A document that doesn't name `keepEpisodes` (a tab still on
 * an older build) changes nothing. What is stored as it starts is taken too: this tab read its
 * settings before its services loaded, and a choice made elsewhere in between would be undone
 * everywhere by its next save. Returns the unsubscribe; the other settings are each tab's until
 * it loads.
 */
export function followDownloadSettings(env?: TabChannelEnv): () => void {
  const take = (raw: string | null) => {
    let doc: unknown;
    try {
      doc = raw ? JSON.parse(raw) : null;
    } catch {
      return;
    }
    if (!isRecord(doc) || !('keepEpisodes' in doc)) return;
    const now = useSettings.getState();
    const next = {
      autoDownloadNext:
        AUTO_DOWNLOAD_MODES.find((m) => m === doc.autoDownloadNext) ?? now.autoDownloadNext,
      autoDownloadEpisodes: doc.autoDownloadEpisodes === true,
      keepAhead: toKeepAhead(doc.keepAhead),
      keepEpisodes: toKeepEpisodes(doc.keepEpisodes),
    };
    if ((Object.keys(next) as (keyof typeof next)[]).some((k) => next[k] !== now[k]))
      useSettings.setState(next);
  };
  const stop = onStoredChange(SETTINGS_KEY, take, env);
  take(storedNow());
  return stop;
}

/** The settings as the tabs share them now; null off the web, or where they can't be read. */
function storedNow(): string | null {
  try {
    return webLocalStorage()?.getItem(SETTINGS_KEY) ?? null;
  } catch {
    return null;
  }
}
