import type { ParseKeys } from 'i18next';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { useAdminServerUrl } from '@/lib/admin-console';
import { openExternalUrl } from '@/lib/support';

import { LOCAL_ADDRESS_REASON } from './podcast-model';

/** The User Guide's "Feeds on your local network": the Bridge setting that allows one. */
export const LOCAL_FEEDS_DOCS_URL =
  'https://docs.audiosilo.app/users/getting-started/running-a-bridge#feeds-on-your-local-network';

/**
 * Why a feed could not be added (`requestReasonKey`), after `lead` when there is one. A feed
 * on a local network is the Bridge's setting to allow, so the server's admin gets its name
 * and the guide (fe#608); anyone else is told who can.
 */
export function RequestReason({
  connectionId,
  reasonKey,
  lead,
  variant = 'caption',
  testID,
}: {
  connectionId: string;
  reasonKey: ParseKeys;
  lead?: string;
  variant?: 'body' | 'caption';
  testID?: string;
}) {
  const { t } = useTranslation();
  const admin = useAdminServerUrl(connectionId) !== null;
  const howTo = admin && reasonKey === LOCAL_ADDRESS_REASON;
  const reason = t(howTo ? 'podcasts.requests.reason.localAddressAdmin' : reasonKey);
  const text = (
    <Text variant={variant} testID={testID}>
      {lead ? `${lead} ${reason}` : reason}
    </Text>
  );
  if (!howTo) return text;
  return (
    <View className="gap-0.5">
      {text}
      <Button
        variant="link"
        size="sm"
        icon="arrow-up-right"
        title={t('podcasts.requests.localFeedsGuide')}
        onPress={() => void openExternalUrl(LOCAL_FEEDS_DOCS_URL)}
        className="self-start px-0"
      />
    </View>
  );
}
