import { useTranslation } from 'react-i18next';
import { Platform, View } from 'react-native';

import { Portrait } from '@/components/series/portrait';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Text } from '@/components/ui/text';
import { cn } from '@/lib/utils';
import { useActiveProfile, useProfiles } from '@/stores/profiles';

import { profileName } from './profiles-model';
import { openProfiles } from './use-choose-profile';

/**
 * "Listening as <name>" with the way to "Who's listening?" (switch, add someone): the
 * phone's place for what the tablet and desktop profile menu offers (the Me tab's Account
 * segment). Nothing before the profiles have loaded.
 */
export function ListeningAsCard() {
  const { t } = useTranslation();
  const active = useActiveProfile();
  const count = useProfiles((s) => s.profiles.length);
  if (!active) return null;
  const name = profileName(active, t);
  return (
    // The words keep a rem min width and the row wraps, so the button yields a line of its
    // own instead of squeezing "LISTENING AS" to one letter per line (fe#305, at a 20 px
    // browser font on a 320 px screen); alone there, it may wrap its own words.
    <Card className="flex-row flex-wrap items-center gap-3 p-4" testID="listening-as">
      <Portrait name={name} kind="user" size={40} ring />
      <View testID="listening-as-words" className="min-w-28 flex-1 gap-0.5">
        <Text variant="eyebrow">{t('profiles.menu.listeningAs')}</Text>
        <Text variant="title" numberOfLines={1}>
          {name}
        </Text>
      </View>
      <Button
        title={count > 1 ? t('profiles.household.switch') : t('profiles.add.label')}
        accessibilityLabel={t('profiles.picker.title')}
        variant="outline"
        size="sm"
        icon={count > 1 ? 'users' : 'plus'}
        onPress={openProfiles}
        className={cn('max-w-full', Platform.OS === 'web' && 'whitespace-normal')}
      />
    </Card>
  );
}
