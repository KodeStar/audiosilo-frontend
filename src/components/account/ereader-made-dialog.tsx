import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';

import { Button } from '@/components/ui/button';
import { CodeBox, CopyButton } from '@/components/ui/copy-button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  useBodyCap,
} from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { Text } from '@/components/ui/text';

import type { EreaderMade } from './use-ereaders-manager';

/**
 * "Connect Kobo Clara": what a just-made e-reader token is set up with in KOReader, each
 * value selectable with its own Copy (the username, the token, the sync server's address
 * and, on a server with the catalog, the OPDS catalog's), the three KOReader steps, and
 * that the token is shown this once. The token is plain monospace, not grouped: KOReader
 * takes it typed exactly.
 */
export function EreaderMadeDialog({
  made,
  onClose,
}: {
  made: EreaderMade | null;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const cap = useBodyCap();
  return (
    <Dialog open={made !== null} onOpenChange={(open) => !open && onClose()}>
      {made ? (
        <DialogContent testID="ereader-made">
          <DialogHeader>
            <DialogTitle>{t('account.ereaders.madeDialog.title', { name: made.name })}</DialogTitle>
            <DialogDescription>{t('account.ereaders.madeDialog.lead')}</DialogDescription>
          </DialogHeader>
          <ScrollView style={{ maxHeight: cap, flexShrink: 1 }}>
            <View className="gap-3">
              <Value
                label={t('account.ereaders.madeDialog.username')}
                value={made.username}
                testID="ereader-made-username"
              />
              <Value
                label={t('account.ereaders.madeDialog.token')}
                hint={t('account.ereaders.madeDialog.tokenHint')}
                value={made.secret}
                testID="ereader-made-token"
              />
              <Value
                label={t('account.ereaders.madeDialog.sync')}
                value={made.sync}
                testID="ereader-made-sync"
              />
              {made.opds ? (
                <Value
                  label={t('account.ereaders.madeDialog.opds')}
                  hint={t('account.ereaders.madeDialog.opdsHint')}
                  value={made.opds}
                  testID="ereader-made-opds"
                />
              ) : null}
              <View className="gap-1">
                <Text variant="label">{t('account.ereaders.madeDialog.steps.title')}</Text>
                <View className="gap-1" accessibilityRole="list">
                  {(['one', 'two', 'three'] as const).map((step, i) => (
                    <View key={step} role="listitem">
                      <Text variant="muted">
                        {`${i + 1}. ${t(`account.ereaders.madeDialog.steps.${step}`)}`}
                      </Text>
                    </View>
                  ))}
                </View>
              </View>
              <Notice
                icon="circle-exclamation"
                tone="warning"
                title={t('account.ereaders.madeDialog.onceTitle')}
                body={t('account.ereaders.madeDialog.onceBody')}
                testID="ereader-made-once"
              />
            </View>
          </ScrollView>
          <DialogFooter>
            <Button title={t('common.done')} onPress={onClose} testID="ereader-made-done" />
          </DialogFooter>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

/** One value KOReader is set up with: its label, the value to read or select, and Copy. */
function Value({
  label,
  hint,
  value,
  testID,
}: {
  label: string;
  hint?: string;
  value: string;
  testID: string;
}) {
  const { t } = useTranslation();
  return (
    <View className="gap-1.5">
      <Text variant="label">{label}</Text>
      <View className="flex-row items-center gap-2">
        <View className="min-w-0 flex-1">
          <CodeBox testID={testID}>{value}</CodeBox>
        </View>
        <CopyButton
          variant="outline"
          size="sm"
          text={value}
          title={t('account.ereaders.madeDialog.copy')}
          accessibilityLabel={t('account.ereaders.madeDialog.copyA11y', { what: label })}
          testID={`${testID}-copy`}
        />
      </View>
      {hint ? <Text variant="caption">{hint}</Text> : null}
    </View>
  );
}
