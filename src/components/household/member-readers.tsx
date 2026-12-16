import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import {
  CapabilityError,
  useCapability,
  useMemberReaderTokens,
  useRevokeMemberReaderToken,
} from '@/api/hooks';
import type { HouseholdMember, ReaderToken } from '@/api/types';
import { AccountListRow } from '@/components/account/account-list-row';
import { SettingRow } from '@/components/settings/settings-row';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Text } from '@/components/ui/text';
import { toast } from '@/components/ui/toast';
import { useLocale } from '@/i18n/locale';
import { ereaderErrorKind, ereaderSeen } from '@/lib/ereader';
import { useUnreadQuery } from '@/lib/offline-state';
import { useNow } from '@/lib/use-now';

/**
 * A household member's e-readers on their card (capability `kosync`, v2.8.0 B3): the
 * e-reader tokens they made (a kid's or a grown-up's), each with when it last synced and
 * End, confirmed. The row shows only once the list has one (the members list carries no
 * count), or to say the list could not be read, with Try again. Offline, loading, and on a
 * server without `kosync`, nothing: the owner makes no token here (B3 owner answer Q3).
 */
export function MemberReaders({
  connectionId,
  member,
}: {
  connectionId: string;
  member: HouseholdMember;
}) {
  const { t } = useTranslation();
  const supported = useCapability('kosync', connectionId) === true;
  const readers = useMemberReaderTokens(member.id, connectionId, { enabled: supported });
  const unread = useUnreadQuery(readers);
  const [pending, setPending] = useState<ReaderToken | null>(null);
  const revoke = useRevokeMemberReaderToken(connectionId);
  const rows = readers.data ?? [];
  if (!supported) return null;

  const end = async () => {
    const reader = pending;
    setPending(null);
    if (!reader) return;
    const words = { name: member.name, device: reader.name };
    try {
      await revoke.mutateAsync({ id: member.id, tokenId: reader.id });
      toast({ title: t('household.ereaders.done', words) });
    } catch (e) {
      if (e instanceof CapabilityError) return;
      const why = ereaderErrorKind(e);
      // Ended already (elsewhere): the list is read again and the row goes.
      if (why === 'gone') return;
      toast({
        title: t('household.ereaders.failed', words),
        ...(why === 'tooMany' ? { description: t('common.tooManyTries') } : {}),
      });
    }
  };

  // A failed re-read keeps the list it holds (fe#271): its rows stay.
  if (unread === 'failed' && rows.length === 0) {
    return (
      <SettingRow control="block" label={t('household.ereaders.label')}>
        <View className="gap-2" testID={`member-ereaders-error-${member.id}`}>
          <Text variant="caption">{t('household.ereaders.loadError', { name: member.name })}</Text>
          <Button
            variant="outline"
            size="sm"
            className="self-start"
            title={t('common.retry')}
            onPress={() => void readers.refetch()}
          />
        </View>
      </SettingRow>
    );
  }
  if (rows.length === 0) return null;
  return (
    <SettingRow control="block" label={t('household.ereaders.label')}>
      <MemberReaderRows member={member} rows={rows} onEnd={setPending} />
      <ConfirmDialog
        visible={pending !== null}
        title={t('household.ereaders.confirmTitle', {
          name: member.name,
          device: pending?.name ?? '',
        })}
        message={t('household.ereaders.confirmBody')}
        confirmLabel={t('account.ereaders.endConfirm.confirm')}
        confirmIcon="trash"
        destructive
        onConfirm={() => void end()}
        onCancel={() => setPending(null)}
      />
    </SettingRow>
  );
}

/** The rows, each with End; the clock ticks only while they show ("Last synced 5 minutes
 * ago" moves by the minute). */
function MemberReaderRows({
  member,
  rows,
  onEnd,
}: {
  member: HouseholdMember;
  rows: ReaderToken[];
  onEnd: (r: ReaderToken) => void;
}) {
  const { t } = useTranslation();
  const locale = useLocale();
  const now = useNow(60_000);
  return (
    <View className="overflow-hidden rounded-xl border border-border" accessibilityRole="list">
      {rows.map((r, i) => (
        <AccountListRow
          key={r.id}
          testID={`member-ereader-${r.id}`}
          icon="tablet"
          title={r.name}
          detail={ereaderSeen(r, t, now, locale)}
          first={i === 0}
          action={{
            title: t('account.ereaders.end'),
            accessibilityLabel: t('household.ereaders.endA11y', {
              name: member.name,
              device: r.name,
            }),
            onPress: () => onEnd(r),
          }}
        />
      ))}
    </View>
  );
}
