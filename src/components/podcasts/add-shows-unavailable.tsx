import { useIsFocused } from 'expo-router';
import type { ParseKeys } from 'i18next';
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { useAdminModules, useServerInfo } from '@/api/hooks';
import { EmptyState } from '@/components/ui/empty-state';
import { RowSkeletonList } from '@/components/ui/skeleton';
import { type AdminConsolePage, adminConsoleUrl, useAdminServerUrl } from '@/lib/admin-console';
import { openExternalUrl } from '@/lib/support';

/** What an admin reads for each reason, and the Server > Settings topic that fixes it: the
 * module's toggle first (turning it on is the step whatever the Bridge does), then its
 * `bridge_state` (`offline` also when no Bridge is paired). A state this build doesn't know
 * has none. */
const FIX: Readonly<
  Partial<
    Record<string, { title: ParseKeys; hint: ParseKeys; action: ParseKeys; page: AdminConsolePage }>
  >
> = {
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
  no_feature: {
    title: 'podcasts.find.admin.noFeature',
    hint: 'podcasts.find.admin.noFeatureHint',
    action: 'podcasts.find.admin.openBridge',
    page: 'server?topic=bridge',
  },
};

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
  const modules = useAdminModules(connectionId, {
    admin: serverUrl !== null,
    active: useIsFocused(),
  });
  const { refetch: readServer, isFetching: readingServer } = useServerInfo(connectionId);
  // A failed read keeps the last answer, which may no longer hold.
  const podcasts = modules.isError
    ? undefined
    : modules.data?.modules.find((m) => m.id === 'podcasts');
  const ready = podcasts?.active === true;
  const { dataUpdatedAt } = modules;
  useEffect(() => {
    if (ready) void readServer();
  }, [ready, dataUpdatedAt, readServer]);

  // `isLoading` is a read on its way: not one that nobody makes, nor one held for the network.
  // One asked again after it failed with nothing kept is loading too: the words stay for it.
  if ((modules.isLoading && !modules.errorUpdateCount) || (ready && readingServer)) {
    return (
      <View className="p-4" testID="add-shows-checking">
        <RowSkeletonList />
      </View>
    );
  }
  const fix =
    podcasts && !ready ? FIX[podcasts.enabled ? (podcasts.bridge_state ?? '') : 'off'] : undefined;
  if (serverUrl === null || !fix) {
    return (
      <EmptyState
        icon="microphone"
        title={t('podcasts.find.unavailable')}
        hint={t('podcasts.find.unavailableHint')}
      />
    );
  }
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
