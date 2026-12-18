import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';

/** An Account card's list it could not read, in the card's place: what failed, with Retry. */
export function CardLoadError({
  message,
  onRetry,
  testID,
}: {
  message: string;
  onRetry: () => void;
  testID?: string;
}) {
  const { t } = useTranslation();
  return (
    <View className="gap-3 p-5" testID={testID}>
      <Text variant="muted">{message}</Text>
      <Button
        variant="outline"
        className="self-start"
        title={t('common.retry')}
        onPress={onRetry}
      />
    </View>
  );
}
