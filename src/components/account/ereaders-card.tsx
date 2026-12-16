import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { useServerInfo } from '@/api/hooks';
import { OfflineState } from '@/components/layout/offline-state';
import { serverRefusalState } from '@/components/layout/server-refusal-state';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { FormError } from '@/components/ui/form-error';
import { Input } from '@/components/ui/input';
import { SectionTitle } from '@/components/ui/section-title';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { useLocale } from '@/i18n/locale';
import { EREADER_NAME_MAX, ereaderDetail, ereadersShown } from '@/lib/ereader';
import { useNow } from '@/lib/use-now';
import { useSession } from '@/stores/session';

import { AccountListRow } from './account-list-row';
import { EreaderMadeDialog } from './ereader-made-dialog';
import { type EreadersManager, useEreadersManager } from './use-ereaders-manager';

/**
 * "E-readers" (capability `kosync`, v2.8.0 B3) on the Account page: this account's
 * e-reader tokens on this server (each with when it was made and last synced, and End,
 * confirmed), and "Connect an e-reader" (a name, then the made dialog with what KOReader
 * is set up with, shown once). Shown for a server with `kosync` and any account but a demo
 * one (a kid's account has its own tokens: they reach only its books); otherwise nothing.
 */
export function EreadersCard({ connectionId }: { connectionId: string }) {
  const caps = useServerInfo(connectionId).data?.capabilities;
  const user = useSession((s) => s.connections.find((c) => c.id === connectionId)?.user);
  const shown = ereadersShown(caps, user);
  const manager = useEreadersManager(connectionId, shown);
  if (!shown) return null;
  return <EreadersBody manager={manager} connectionId={connectionId} />;
}

function EreadersBody({
  manager,
  connectionId,
}: {
  manager: EreadersManager;
  connectionId: string;
}) {
  const { t } = useTranslation();
  const locale = useLocale();
  // "Last synced 5 minutes ago" moves by the minute.
  const now = useNow(60_000);
  return (
    <View className="gap-3" testID="ereaders-card">
      <SectionTitle
        title={t('account.ereaders.title')}
        sub={t('account.ereaders.sub')}
        action={<ConnectAction manager={manager} />}
      />
      <Card className="overflow-hidden p-0">
        {manager.unread === 'offline' ? (
          <OfflineState className="py-6" />
        ) : manager.unread === 'failed' ? (
          (serverRefusalState(manager.error, connectionId) ?? (
            <Text variant="muted" className="p-5" testID="ereaders-error">
              {t('account.ereaders.loadError')}
            </Text>
          ))
        ) : manager.isLoading ? (
          <View className="gap-2 p-5" testID="ereaders-loading">
            <Skeleton className="h-3.5 w-1/3 rounded-sm" />
            <Skeleton className="h-3 w-2/3 rounded-sm" />
          </View>
        ) : manager.readers.length === 0 ? (
          <Text variant="muted" className="p-5" testID="ereaders-empty">
            {t('account.ereaders.empty')}
          </Text>
        ) : (
          <View accessibilityRole="list">
            {manager.readers.map((r, i) => (
              <AccountListRow
                key={r.id}
                testID={`ereader-${r.id}`}
                icon="tablet"
                title={r.name}
                detail={ereaderDetail(r, t, now, locale)}
                first={i === 0}
                action={{
                  title: t('account.ereaders.end'),
                  accessibilityLabel: t('account.ereaders.endA11y', { name: r.name }),
                  loading: manager.endBusyId === r.id,
                  onPress: () => manager.requestEnd(r),
                }}
              />
            ))}
          </View>
        )}
      </Card>
      <FormError error={manager.endError} testID="ereaders-end-error" />
      <ConfirmDialog
        visible={manager.pendingEnd !== null}
        title={t('account.ereaders.endConfirm.title', { name: manager.pendingEnd?.name ?? '' })}
        message={t('account.ereaders.endConfirm.body')}
        confirmLabel={t('account.ereaders.endConfirm.confirm')}
        confirmIcon="trash"
        destructive
        onConfirm={manager.confirmEnd}
        onCancel={manager.cancelEnd}
      />
      <EreaderMadeDialog made={manager.made} onClose={manager.dismissMade} />
    </View>
  );
}

/** "Connect an e-reader" and its name dialog. */
function ConnectAction({ manager }: { manager: EreadersManager }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const submit = async () => {
    if (await manager.create()) setOpen(false);
  };
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        icon="plus"
        title={t('account.ereaders.connect')}
        onPress={() => setOpen(true)}
        testID="ereaders-connect"
      />
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent testID="ereaders-connect-dialog">
          <DialogHeader>
            <DialogTitle>{t('account.ereaders.connect')}</DialogTitle>
            <DialogDescription>{t('account.ereaders.dialogBody')}</DialogDescription>
          </DialogHeader>
          <Input
            testID="ereaders-name"
            label={t('account.ereaders.nameLabel')}
            placeholder={t('account.ereaders.namePlaceholder')}
            value={manager.name}
            onChangeText={manager.setName}
            error={
              manager.createError ??
              (manager.nameTooLong
                ? t('account.ereaders.nameTooLong', { max: EREADER_NAME_MAX })
                : undefined)
            }
            onSubmitEditing={() => void submit()}
          />
          <DialogFooter>
            <Button title={t('common.cancel')} variant="ghost" onPress={() => setOpen(false)} />
            <Button
              testID="ereaders-connect-confirm"
              title={t('account.ereaders.connectConfirm')}
              icon="plus"
              loading={manager.createBusy}
              disabled={!manager.canCreate}
              onPress={() => void submit()}
            />
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
