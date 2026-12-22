import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { useLocale } from '@/i18n/locale';
import { formatLongDate, formatRelative } from '@/lib/format';
import { useLayout } from '@/lib/layout';
import { linesFor, useLargeText, WRAP_BETWEEN_WORDS } from '@/lib/text-scale';
import { useMinuteClock } from '@/lib/use-now';
import { cn } from '@/lib/utils';
import { useThemeColors } from '@/theme/use-theme-colors';

import { greetingPart, type SyncPill } from './home-model';

const GREETING = {
  morning: { plain: 'home.greeting.morning', named: 'home.greeting.morningNamed' },
  afternoon: { plain: 'home.greeting.afternoon', named: 'home.greeting.afternoonNamed' },
  evening: { plain: 'home.greeting.evening', named: 'home.greeting.eveningNamed' },
} as const;

/** One of the greeting's pills: never wider than its row, its text cut to fit (a long
 * server name on a phone). */
function Pill({ children, label, large }: { children: ReactNode; label: string; large: boolean }) {
  // A min height: the words grow with the text size and may wrap under large text (at
  // iOS's AX sizes a fixed 30 cut them in half, fe#267); a wrapped pill rounds less.
  return (
    <View
      accessible
      accessibilityLabel={label}
      testID="greeting-pill"
      className={cn(
        'min-h-[30px] max-w-full flex-row items-center gap-[7px] border border-border bg-card px-3 py-1',
        large ? 'rounded-2xl' : 'rounded-full',
      )}
    >
      {children}
    </View>
  );
}

/**
 * Home's greeting (STYLEGUIDE section 2): today's date, "Good evening, <name>." and the
 * truthful sync pill, plus how many servers Home gathers from when there is more than
 * one, or the one of them that is not answering (`down`, by name: never a green "2
 * servers" over a server that is down; frontend#131). With the device offline there is
 * no servers pill at all: no server's trouble, and the page says it is offline once
 * (fe#271). A phone keeps its large "Home" title (so back buttons stay named after it)
 * and shows the date and the sync pill under it, and the server that is down on a row of
 * its own.
 */
export function Greeting({
  name,
  sync,
  servers,
  down,
  offline = false,
}: {
  name: string | undefined;
  sync: SyncPill;
  servers: number;
  /** The name of a server that is not answering. */
  down?: string;
  /** The device has no network. */
  offline?: boolean;
}) {
  const { t } = useTranslation();
  const locale = useLocale();
  // Under large text the date and the pills stack, and their words wrap.
  const large = useLargeText();
  const lines = linesFor(1, large);
  const themed = useThemeColors();
  const phone = useLayout() === 'phone';
  // Once a minute, so "synced 2 min ago" and the part of the day stay true.
  const minute = useMinuteClock();
  const now = new Date(minute);
  const date = formatLongDate(now, locale);
  const part = greetingPart(now.getHours());
  const greeting = name ? t(GREETING[part].named, { name }) : t(GREETING[part].plain);

  const syncText =
    sync?.kind === 'local'
      ? sync.listens
        ? t('home.sync.listens', { count: sync.listens })
        : t('home.sync.local')
      : sync?.kind === 'synced'
        ? t(phone ? 'home.sync.syncedShort' : 'home.sync.synced', {
            when: formatRelative(sync.at, locale, minute),
          })
        : null;
  const serversText = down
    ? t('shell.notAnswering', { name: down })
    : t('home.servers', { count: servers });
  const syncPill = syncText ? (
    <Pill label={syncText} large={large}>
      <Icon
        name={sync?.kind === 'local' ? 'hard-drive' : 'check'}
        size={14}
        color={sync?.kind === 'local' ? themed.warning : themed.success}
      />
      <Text
        className="shrink font-sans-semibold text-[12.5px] web:text-[0.78125rem] text-muted-foreground"
        numberOfLines={lines}
        style={large ? WRAP_BETWEEN_WORDS : undefined}
      >
        {syncText}
      </Text>
    </Pill>
  ) : null;
  const serversPill =
    servers > 1 && !offline ? (
      <Pill label={serversText} large={large}>
        <View className={`h-[7px] w-[7px] rounded-full ${down ? 'bg-warning' : 'bg-success'}`} />
        <Text
          className="shrink font-sans-semibold text-[12.5px] web:text-[0.78125rem] text-muted-foreground"
          numberOfLines={lines}
          style={large ? WRAP_BETWEEN_WORDS : undefined}
        >
          {serversText}
        </Text>
      </Pill>
    ) : null;

  if (phone) {
    // A phone row has no room for both pills beside the date: the server that is down
    // gets a row of its own under it (the healthy "2 servers" count stays desktop-only).
    // So does a save waiting to sync: its words are long, and beside the date they cut it
    // (fe#147); the short "Synced 2 min ago" stays beside it.
    const besideDate = sync?.kind !== 'local';
    const downPill = down ? serversPill : null;
    return (
      <View className="gap-2">
        <View
          className={
            large ? 'items-start gap-2' : 'min-h-[30px] flex-row items-center justify-between gap-3'
          }
        >
          <Text
            variant="muted"
            className={large ? undefined : 'flex-1'}
            numberOfLines={lines}
            style={large ? WRAP_BETWEEN_WORDS : undefined}
          >
            {date}
          </Text>
          {besideDate ? syncPill : null}
        </View>
        {!besideDate || downPill ? (
          <View className="flex-row flex-wrap gap-2">
            {besideDate ? null : syncPill}
            {downPill}
          </View>
        ) : null}
      </View>
    );
  }
  return (
    <View className="flex-row flex-wrap items-end justify-between gap-4">
      <View className="gap-2">
        <Text variant="eyebrow">{date}</Text>
        <Text
          variant="display"
          accessibilityRole="header"
          className="text-display-38 leading-display-42"
        >
          {greeting}
        </Text>
      </View>
      <View className="flex-row flex-wrap gap-2">
        {syncPill}
        {serversPill}
      </View>
    </View>
  );
}
