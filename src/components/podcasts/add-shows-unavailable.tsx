import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { useAdminModules, useServerInfo } from '@/api/hooks';
import { EmptyState } from '@/components/ui/empty-state';
import { RowSkeletonList } from '@/components/ui/skeleton';
import { adminConsoleUrl } from '@/lib/admin-console';
import { openExternalUrl } from '@/lib/support';

import { podcastsBlock } from './find-shows-model';
import { useAdminServerUrl } from './use-server-admin';

/** What an admin reads for each reason, and the Server > Settings topic that fixes it. */
const FIX = {
  off: {
    title: 'podcasts.find.admin.off',
    hint: 'podcasts.find.admin.offHint',
    action: 'podcasts.find.admin.openModules',
    page: 'server?topic=modules',
  },
  offline: {
    title: 'podcasts.find.admin.offline',
    hint: 'podcasts.find.admin.offlineHint',
    action: 'podcasts.find.admin.openBridge',
    page: 'server?topic=bridge',
  },
  noFeature: {
    title: 'podcasts.find.admin.noFeature',
    hint: 'podcasts.find.admin.noFeatureHint',
    action: 'podcasts.find.admin.openBridge',
    page: 'server?topic=bridge',
  },
} as const;

/**
 * The Add shows page while the server can't add one (`podcasts` false). The flag is the
 * module's toggle and its Bridge in one, so the server's admin is told which it is
 * (`GET /admin/modules`, fe#608) with the console page that fixes it. A listener, an older
 * server and a read that failed get the sentence that names neither; a listener's player
 * never asks. Once the modules say nothing is wrong any more, `/server` (fresh for
 * minutes) is read again, which opens the page.
 */
export function AddShowsUnavailable({ connectionId }: { connectionId: string }) {
  const { t } = useTranslation();
  const serverUrl = useAdminServerUrl(connectionId);
  const modules = useAdminModules(connectionId, { admin: serverUrl !== null });
  const { refetch: readServer, isFetching: readingServer } = useServerInfo(connectionId);
  // A failed read keeps the last answer, which may no longer hold.
  const block = modules.isError ? null : podcastsBlock(modules.data);
  const ready = block === 'ready';
  const { dataUpdatedAt } = modules;
  useEffect(() => {
    if (ready) void readServer();
  }, [ready, dataUpdatedAt, readServer]);

  // `isLoading` is a read on its way: not one that nobody makes, nor one held for the network.
  if (modules.isLoading || (ready && readingServer)) {
    return (
      <View className="p-4" testID="add-shows-checking">
        <RowSkeletonList />
      </View>
    );
  }
  if (serverUrl === null || block === null || block === 'ready') {
    return (
      <EmptyState
        icon="microphone"
        title={t('podcasts.find.unavailable')}
        hint={t('podcasts.find.unavailableHint')}
      />
    );
  }
  const fix = FIX[block];
  return (
    <EmptyState
      icon="microphone"
      title={t(fix.title)}
      hint={t(fix.hint)}
      action={{
        label: t(fix.action),
        icon: 'arrow-up-right',
        onPress: () => void openExternalUrl(adminConsoleUrl(serverUrl, fix.page)),
      }}
    />
  );
}
