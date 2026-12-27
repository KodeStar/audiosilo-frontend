import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Platform, View } from 'react-native';

import { Card } from '@/components/ui/card';
import { Switch } from '@/components/ui/switch';
import { Text } from '@/components/ui/text';
import { SegmentedControl, type SegmentedOption } from '@/components/ui/toggle-group';
import type { KeepAheadStatus } from '@/downloads/keep-ahead';
import { useKeepAhead } from '@/downloads/keep-ahead-controller';
import { useLatestEpisodes } from '@/downloads/latest-episodes-controller';
import { useDownloadsOffered } from '@/downloads/store';
import {
  KEEP_AHEAD_CHOICES,
  KEEP_EPISODES_CHOICES,
  useSettings,
  type AutoDownloadMode,
} from '@/stores/settings';

/** A setting of how many to keep downloaded, Off first, as one segmented control. */
function CountControl<N extends number>({
  choices,
  value,
  onChange,
  label,
  grow,
  className,
}: {
  choices: readonly N[];
  value: N;
  onChange: (count: N) => void;
  label: string;
  grow?: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  return (
    <SegmentedControl
      options={choices.map((n) => ({
        value: `${n}`,
        label: n === 0 ? t('downloads.rules.keepAhead.off') : String(n),
      }))}
      value={`${value}`}
      // The options are the choices, so the value is one of them.
      onChange={(v) => onChange(Number(v) as N)}
      grow={grow}
      accessibilityLabel={label}
      className={className}
    />
  );
}

/**
 * "Keep the next books ready": Off / 1 / 2 / 3, bound to the one `keepAhead` setting.
 * The Downloads page's rules card, Settings and the series page all show this control.
 */
export function KeepAheadControl({ grow, className }: { grow?: boolean; className?: string }) {
  const { t } = useTranslation();
  const keepAhead = useSettings((s) => s.keepAhead);
  const setKeepAhead = useSettings((s) => s.setKeepAhead);
  return (
    <CountControl
      choices={KEEP_AHEAD_CHOICES}
      value={keepAhead}
      onChange={setKeepAhead}
      label={t('downloads.rules.keepAhead.label')}
      grow={grow}
      className={className}
    />
  );
}

/** "Keep the latest episodes": Off / 1 / 3 / 5, bound to the one `keepEpisodes` setting
 * (fe#279). The rules card and Settings show it, only where this device can download. */
export function KeepEpisodesControl({ grow }: { grow?: boolean }) {
  const { t } = useTranslation();
  const keepEpisodes = useSettings((s) => s.keepEpisodes);
  const setKeepEpisodes = useSettings((s) => s.setKeepEpisodes);
  return (
    <CountControl
      choices={KEEP_EPISODES_CHOICES}
      value={keepEpisodes}
      onChange={setKeepEpisodes}
      label={t('downloads.rules.keepEpisodes.label')}
      grow={grow}
    />
  );
}

/** Never / On Wi-Fi / Always, shared with the Settings screen (one wording for one
 * setting). */
export function useAutoDownloadModes(): SegmentedOption<AutoDownloadMode>[] {
  const { t } = useTranslation();
  return [
    { value: 'never', label: t('downloads.rules.mode.never') },
    { value: 'wifi', label: t('downloads.rules.mode.wifi') },
    { value: 'always', label: t('downloads.rules.mode.always') },
  ];
}

/** What the chosen automatic-download mode does, under the mode control in the Downloads
 * page's rules card and in Settings (one wording for one setting). On web, On Wi-Fi says
 * that a browser can't tell Wi-Fi from mobile data: `canAutoDownload` lets it download on
 * any connection, so the caveat says so rather than imply a check that can't happen. */
export function AutoDownloadHint({ mode }: { mode: AutoDownloadMode }) {
  const { t } = useTranslation();
  return (
    <>
      <Text variant="caption">{t(`downloads.rules.modeHint.${mode}`)}</Text>
      {Platform.OS === 'web' && mode === 'wifi' ? (
        <Text variant="caption">{t('downloads.rules.webWifi')}</Text>
      ) : null}
    </>
  );
}

const STATUS_KEY = {
  off: null,
  unknown: null,
  idle: 'downloads.rules.keepAheadStatus.idle',
  never: 'downloads.rules.keepAheadStatus.never',
  working: 'downloads.rules.keepAheadStatus.working',
  ready: 'downloads.rules.keepAheadStatus.ready',
  waiting: 'downloads.rules.keepAheadStatus.waiting',
  'no-space': 'downloads.rules.keepAheadStatus.noSpace',
  failed: 'downloads.rules.keepAheadStatus.failed',
  declined: 'downloads.rules.keepAheadStatus.declined',
  unavailable: 'downloads.rules.keepAheadStatus.unavailable',
} as const satisfies Record<KeepAheadStatus, string | null>;

/** The same for the latest episodes. The lines not listed read the same as the books'. */
const EPISODES_STATUS_KEY = {
  ...STATUS_KEY,
  idle: 'downloads.rules.keepEpisodesStatus.idle',
  working: 'downloads.rules.keepEpisodesStatus.working',
  ready: 'downloads.rules.keepEpisodesStatus.ready',
  failed: 'downloads.rules.keepEpisodesStatus.failed',
  declined: 'downloads.rules.keepEpisodesStatus.declined',
  unavailable: 'downloads.rules.keepEpisodesStatus.unavailable',
} as const satisfies Record<KeepAheadStatus, string | null>;

/** One line on what "Keep the next books ready" is doing right now, from the controller
 * (`useKeepAhead`). */
export function KeepAheadStatusLine() {
  const status = useKeepAhead((s) => s.status);
  const count = useSettings((s) => s.keepAhead);
  return <PlanStatusLine status={status} count={count} keys={STATUS_KEY} />;
}

/** The same for "Keep the latest episodes" (`useLatestEpisodes`). */
export function KeepEpisodesStatusLine() {
  const status = useLatestEpisodes((s) => s.status);
  const count = useSettings((s) => s.keepEpisodes);
  return <PlanStatusLine status={status} count={count} keys={EPISODES_STATUS_KEY} />;
}

/** A planner's status in words, or nothing while it is not known. `never` wins over a stale
 * plan: automatic downloads are off. A planner still saying `off` or `never` once the settings
 * don't has yet to plan. */
function PlanStatusLine({
  status,
  count,
  keys,
}: {
  status: KeepAheadStatus;
  count: number;
  keys: typeof STATUS_KEY | typeof EPISODES_STATUS_KEY;
}) {
  const { t } = useTranslation();
  const mode = useSettings((s) => s.autoDownloadNext);
  const shown: KeepAheadStatus =
    count === 0
      ? 'off'
      : mode === 'never'
        ? 'never'
        : status === 'off' || status === 'never'
          ? 'unknown'
          : status;
  const key = keys[shown];
  if (!key) return null;
  return (
    <Text
      variant="caption"
      className={shown === 'no-space' ? 'text-warning' : undefined}
      accessibilityLiveRegion="polite"
    >
      {t(key)}
    </Text>
  );
}

function Row({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <View className="flex-row flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-border py-3">
      <View className="min-w-[180px] flex-1 gap-0.5">
        <Text className="text-sm">{label}</Text>
        {hint}
      </View>
      {children}
    </View>
  );
}

/**
 * "Automatic downloads": the network rule (`autoDownloadNext`), "Download podcast episodes
 * when you start them" (`autoDownloadEpisodes`, fe#166), "Keep the latest episodes"
 * (`keepEpisodes`, fe#279), "Keep the next books ready" (`keepAhead`) and "Remove a
 * download when you finish the book" (`autoDeleteFinished`).
 * The same settings as the Settings screen's Downloads section, read and written through
 * the one store.
 */
export function RulesCard({ className }: { className?: string }) {
  const { t } = useTranslation();
  const mode = useSettings((s) => s.autoDownloadNext);
  const setMode = useSettings((s) => s.setAutoDownloadNext);
  const autoDelete = useSettings((s) => s.autoDeleteFinished);
  const setAutoDelete = useSettings((s) => s.setAutoDeleteFinished);
  const episodes = useSettings((s) => s.autoDownloadEpisodes);
  const setEpisodes = useSettings((s) => s.setAutoDownloadEpisodes);

  const offered = useDownloadsOffered();
  const modes = useAutoDownloadModes();

  return (
    <Card className={className}>
      <Text variant="title" className="mb-3">
        {t('downloads.rules.title')}
      </Text>
      <View className="gap-2 pb-3">
        <SegmentedControl
          options={modes}
          value={mode}
          onChange={setMode}
          grow
          accessibilityLabel={t('downloads.rules.mode.label')}
        />
        <AutoDownloadHint mode={mode} />
      </View>
      <Row
        label={t('downloads.rules.episodes.label')}
        hint={<Text variant="caption">{t('downloads.rules.episodes.hint')}</Text>}
      >
        <Switch
          checked={episodes}
          onCheckedChange={setEpisodes}
          accessibilityLabel={t('downloads.rules.episodes.label')}
        />
      </Row>
      {offered ? (
        <Row
          label={t('downloads.rules.keepEpisodes.label')}
          hint={
            <>
              <Text variant="caption">{t('downloads.rules.keepEpisodes.hint')}</Text>
              <KeepEpisodesStatusLine />
            </>
          }
        >
          <KeepEpisodesControl />
        </Row>
      ) : null}
      <Row
        label={t('downloads.rules.keepAhead.label')}
        hint={
          <>
            <Text variant="caption">{t('downloads.rules.keepAhead.hint')}</Text>
            <KeepAheadStatusLine />
          </>
        }
      >
        <KeepAheadControl />
      </Row>
      <Row label={t('downloads.rules.autoDelete')}>
        <Switch
          checked={autoDelete}
          onCheckedChange={setAutoDelete}
          accessibilityLabel={t('downloads.rules.autoDelete')}
        />
      </Row>
    </Card>
  );
}
