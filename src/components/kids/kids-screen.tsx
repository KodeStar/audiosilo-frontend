import type { FlashListRef } from '@shopify/flash-list';
import { router, useFocusEffect } from 'expo-router';
import { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BackHandler, Pressable, View } from 'react-native';
import { useReducedMotion } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useProxyNotice, useProxyRefused, useProxyRefusals } from '@/api/proxy-refusal';
import type { Book } from '@/api/types';
import { browserProxyRefusalKey, reloadProxyPage } from '@/components/layout/browser-proxy-refusal';
import type { PlayTarget } from '@/components/player/play-route';
import { RECONNECT_STRIP_CLASS } from '@/components/layout/reconnect-banner';
import { startBookInPlace } from '@/components/player/start-book';
import { openProfiles } from '@/components/profiles/use-choose-profile';
import { Screen } from '@/components/ui/screen';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { toast } from '@/components/ui/toast';
import { useLayout } from '@/lib/layout';
import { contentKey } from '@/lib/content-key';
import { useLatest } from '@/lib/use-latest';
import { cn } from '@/lib/utils';
import { playPressed } from '@/playback/latest-press';
import { selectBookKey, selectIsTransportLive, usePlayer } from '@/playback/store';
import { DEFAULT_BEDTIME } from '@/stores/profiles';
import { useThemeColors } from '@/theme/use-theme-colors';

import { GrownUpsButton } from './grown-ups-button';
import { KidsPlayer } from './kids-player';
import { askToSignIn, type KidsRow, KidsStoriesList } from './kids-stories';
import { MoonCard } from './moon-card';
import { useKidsProfile, useKidsStories } from './use-kids';

/** "Who's listening?" (`src/app/profiles.tsx`, workstream D): where leaving kids mode
 * goes, and where the chosen profile's PIN is asked. */

/** The widest the page's content gets. */
const MAX_WIDTH = 1200;

/**
 * Play a story. Kids mode is its own player: a story starts in place
 * (`startBookInPlace`) on every layout and never opens the full player, which kids mode
 * doesn't allow; the story already loaded plays on (a tap never pauses it: the big play
 * button does that), and so does one still starting (`startBookInPlace` joins it). Rejects
 * when the story couldn't be fetched.
 */
async function playStory(target: PlayTarget): Promise<void> {
  const store = usePlayer.getState();
  if (selectBookKey(store) === contentKey(target.connectionId, target.libraryId, target.path)) {
    if (selectIsTransportLive(store)) playPressed();
    else await store.toggle();
    return;
  }
  await startBookInPlace(target);
}

/** The kid's sign-in ended (a revoked session, a deleted account, a reset server): a
 * plain line, not a button. Signing in again is a grown-up's (8b-1, D1): through the
 * Grown-ups hold, never the connect flow from here. */
function SignedOutNotice({ name }: { name: string }) {
  const { t } = useTranslation();
  return <GrownUpNotice testID="kids-signed-out" text={askToSignIn(name, t)} />;
}

/** A notice above the stories. A browser proxy refusal also offers a page reload. */
function GrownUpNotice({
  testID,
  text,
  reload,
}: {
  testID: string;
  text: string;
  reload?: boolean;
}) {
  const themed = useThemeColors();
  const { t } = useTranslation();
  const Container = reload ? Pressable : View;
  return (
    <Container
      testID={testID}
      accessibilityRole={reload ? 'button' : 'alert'}
      accessibilityHint={reload ? t('proxyHeaders.reloadHint') : undefined}
      onPress={reload ? reloadProxyPage : undefined}
      className={cn(
        'mb-4 flex-row items-center gap-2.5 rounded-lg px-3.5 py-3',
        reload && 'active:opacity-80',
        RECONNECT_STRIP_CLASS,
      )}
    >
      <Icon name="key" size={16} color={themed.brand} />
      <Text className="flex-1 font-sans-semibold text-base text-brand-ink">{text}</Text>
    </Container>
  );
}

/**
 * Kids mode (Phase 8, the route `/kids`, STYLEGUIDE "Profile picker and kids mode"): the
 * whole app for a profile in kids mode. "Hi Leo" and the Grown-ups hold, the bedtime card,
 * the story playing now in a big simple player (`KidsPlayer`, which replaces the full
 * player here), and the profile's one library as big cover tiles, continue-listening
 * first: the whole page is one virtualised list (`KidsStoriesList`, this page's header on
 * top), paging through the library as it scrolls. No search, settings, downloads page or
 * Up next: the gate and `KidsRouteGuard` keep a kids profile here.
 *
 * A story starts in place (`playStory`), and the page scrolls back up to the player. On
 * Android the back button does nothing here while the shell sits under this screen (going
 * back would only bounce off the gate); with nothing under it, it leaves the app as usual.
 */
export function KidsScreen() {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const layout = useLayout();
  const phone = layout === 'phone';
  const reduced = useReducedMotion();
  const profile = useKidsProfile();
  const { stories, connectionId, serverName, retry, loadMore } = useKidsStories();
  // The kid's sign-in ended, with stories still on screen (the downloaded ones, or what was
  // read before): a line over them asks a grown-up (the list's own state says it otherwise).
  const signedOut = stories.status === 'ready' && stories.signedOut;
  // A proxy in front of the server turns the kid's requests away, or lets them through only on
  // the headers typed for this sign-in (fe#295): the address's set is a grown-up's to update
  // (`ProxyRefusedBanner` in the shell).
  const proxyRefused = useProxyNotice(connectionId ?? undefined);
  // Why the stories failed: a proxy turning the requests away now (`useProxyRefused`), never
  // the notice's other case, the kid getting through on its sign-in's own headers while the
  // address's set is refused: a server down then still says it isn't answering (fe#610).
  const storiesRefused = useProxyRefused(connectionId ?? undefined);
  // A 401 may be the server's refusal of the kid's token with its mark dropped (WS-401-MARK):
  // pairing the device again is then a grown-up's other way out.
  const status = useProxyRefusals((s) => (connectionId ? s.refused[connectionId] : undefined));
  const browserKey = browserProxyRefusalKey(true, status);
  const loaded = usePlayer((s) => s.nowPlaying !== null);
  const list = useRef<FlashListRef<KidsRow>>(null);
  const [outer, setOuter] = useState(0);

  useFocusEffect(
    useCallback(() => {
      const sub = BackHandler.addEventListener('hardwareBackPress', () => router.canGoBack());
      return () => sub.remove();
    }, []),
  );

  const name = profile?.name.trim() ?? '';

  // Stable, so a story tile (memoised) redraws only when its own props change.
  const onPlay = useLatest((book: Book) => {
    if (!connectionId) return;
    list.current?.scrollToOffset({ offset: 0, animated: !reduced });
    playStory({ connectionId, libraryId: book.library_id, path: book.rel_path }).catch(() => {
      toast({
        title: t('kids.startFailed.title'),
        // Signed out, only a grown-up can help: never "try another one".
        description: signedOut ? askToSignIn(name, t) : t('kids.startFailed.body'),
      });
    });
  });

  // The content column: the page less its insets and gutters, at most MAX_WIDTH wide,
  // centred by padding the sides (the list's rows are laid out to its width).
  const side = phone ? 16 : 36;
  const room = Math.max(0, outer - insets.left - insets.right - 2 * side);
  const width = outer > 0 ? Math.min(MAX_WIDTH, room) : 0;
  const centring = (room - width) / 2;

  // The kid's own sign-in ended (a dead token, a server that was reset): said here, as a
  // line asking a grown-up, never the shell's reconnect banner, which opens the connect
  // flow (8b-1, D1).
  const header = (
    <View>
      {signedOut ? (
        <SignedOutNotice name={name} />
      ) : proxyRefused ? (
        <GrownUpNotice
          testID="kids-proxy-refused"
          reload={!!browserKey}
          text={t(
            browserKey ??
              (status === 401 ? 'proxyHeaders.askGrownUpPair' : 'proxyHeaders.askGrownUp'),
            { name: serverName },
          )}
        />
      ) : null}
      <View className="flex-row flex-wrap items-center justify-between gap-3">
        <Text
          variant="display"
          accessibilityRole="header"
          className={cn('shrink', !phone && 'text-5xl')}
        >
          {name ? t('kids.greeting', { name }) : t('kids.greetingNoName')}
        </Text>
        <GrownUpsButton onExit={openProfiles} />
      </View>
      <View className="mt-5">
        <MoonCard bedtime={profile?.kids?.bedtime ?? DEFAULT_BEDTIME} />
      </View>
      {loaded ? (
        <View className={phone ? 'mt-7' : 'mt-10'}>
          <KidsPlayer width={width} />
        </View>
      ) : null}
      <Text
        accessibilityRole="header"
        className={cn(
          'mb-4 font-display tracking-tight text-foreground',
          phone ? 'mt-9 text-2xl' : 'mt-12 text-3xl',
        )}
      >
        {t('kids.stories.title')}
      </Text>
    </View>
  );
  return (
    <Screen testID="kids-screen">
      <View
        testID="kids-page"
        className="flex-1"
        onLayout={(e) => setOuter(Math.round(e.nativeEvent.layout.width))}
      >
        <KidsStoriesList
          listRef={list}
          stories={stories}
          connectionId={connectionId}
          width={width}
          layout={layout}
          header={header}
          onPlay={onPlay}
          onRetry={retry}
          onEndReached={loadMore}
          name={name}
          proxyRefused={storiesRefused}
          contentContainerStyle={{
            paddingTop: insets.top + (phone ? 16 : 28),
            paddingBottom: insets.bottom + 40,
            paddingLeft: insets.left + side + centring,
            paddingRight: insets.right + side + centring,
          }}
        />
      </View>
    </Screen>
  );
}
