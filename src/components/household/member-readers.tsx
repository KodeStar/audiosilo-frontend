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
import { ereaderSeen } from '@/lib/ereader';
import { useUnreadQuery } from '@/lib/offline-state';
import { useNow } from '@/lib/use-now';

import { writeError } from './household-model';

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
  const readers = useMemberReaderTokens(member.id, connectionId);
  const unread = useUnreadQuery(readers);
  const [pending, setPending] = useState<ReaderToken | null>(null);
  const revoke = useRevokeMemberReaderToken(connectionId);
  const rows = readers.data ?? [];
  // Asked only while the token is still listed: one ended elsewhere (the list read again)
  // takes its question away, and never brings it back later.
  const asking = pending && rows.some((r) => r.id === pending.id) ? pending : null;
  if (!supported) return null;

  const end = async () => {
    const reader = asking;
    setPending(null);
    if (!reader) return;
    const words = { name: member.name, device: reader.name };
    try {
      await revoke.mutateAsync({ id: member.id, tokenId: reader.id });
      toast({ title: t('household.ereaders.done', words) });
    } catch (e) {
      if (e instanceof CapabilityError) return;
      const why = writeError(e);
      // Ended already (elsewhere): the list is read again and the row goes.
      if (why === 'gone') return;
      toast({
        title: t('household.ereaders.failed', words),
        ...(why === 'tooMany' ? { description: t('common.tooManyTries') } : {}),
      });
    }
  };

  // Only with no list held: a failed re-read keeps its rows (fe#271, `useUnreadQuery`).
  if (unread === 'failed') {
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
      <MemberReaderRows
        member={member}
        rows={rows}
        busyId={revoke.isPending ? revoke.variables?.tokenId : undefined}
        onEnd={setPending}
      />
      <ConfirmDialog
        visible={asking !== null}
        title={t('household.ereaders.confirmTitle', {
          name: member.name,
          device: asking?.name ?? '',
        })}
        message={t('household.ereaders.confirmBody')}
        confirmLabel={t('account.ereaders.end')}
        confirmIcon="trash"
        destructive
        onConfirm={() => void end()}
        onCancel={() => setPending(null)}
      />
    </SettingRow>
  );
}

/** The rows, each with End (busy while that one is being ended, `busyId`); the clock ticks
 * only while they show ("Last synced 5 minutes ago" moves by the minute). */
function MemberReaderRows({
  member,
  rows,
  busyId,
  onEnd,
}: {
  member: HouseholdMember;
  rows: ReaderToken[];
  busyId: number | undefined;
  onEnd: (r: ReaderToken) => void;
}) {
  const { t } = useTranslation();
  const locale = useLocale();
  const now = useNow(60_000);
  return (
    <View className="overflow-hidden rounded-xl border border-border" accessibilityRole="list">
      {rows.map((r, i) => (
        <View key={r.id} role="listitem">
          <AccountListRow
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
              loading: busyId === r.id,
              onPress: () => onEnd(r),
            }}
          />
        </View>
      ))}
    </View>
  );
}
