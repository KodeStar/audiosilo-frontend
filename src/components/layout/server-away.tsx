import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState } from '@/components/ui/empty-state';
import { Text } from '@/components/ui/text';
import { cn } from '@/lib/utils';
import { useConnectionName } from '@/stores/session';

/** The connection's name for the sentences below ("The server" without one). */
function useAwayName(cid: string): string {
  const { t } = useTranslation();
  return useConnectionName(cid) || t('common.serverAway.unnamed');
}

/**
 * A page whose read failed because its server isn't answering (`useServerAway`): says so
 * and that the page loads again once it answers (the reconnect reads it again), never a
 * Retry (fe#603). `kept`: the page shows the last copy it had above this.
 */
export function ServerAwayState({
  cid,
  kept = false,
  className,
}: {
  cid: string;
  kept?: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  const name = useAwayName(cid);
  return (
    <EmptyState
      icon="offline"
      title={t('common.serverAway.title', { name })}
      hint={t(kept ? 'common.serverAway.keptPage' : 'common.serverAway.page')}
      className={className}
    />
  );
}

/** One line over a page that keeps showing what it had while its server isn't answering
 * (a folder read again), as Up next says it of its list. */
export function ServerAwayLine({ cid, className }: { cid: string; className?: string }) {
  const { t } = useTranslation();
  const name = useAwayName(cid);
  return (
    <View
      testID="server-away-line"
      className={cn('flex-row items-center gap-2 rounded-xl bg-muted px-3 py-2.5', className)}
    >
      <Text variant="caption" className="flex-1">
        {t('common.serverAway.kept', { name })}
      </Text>
    </View>
  );
}
