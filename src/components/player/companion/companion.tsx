import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';

import { ConnectionScope, useOptionalApi } from '@/api/provider';
import { GenerateOffer } from '@/components/bridge/generate-offer';
import { BookmarksSection } from '@/components/library/bookmarks-section';
import { HistorySection } from '@/components/library/history-section';
import { NotesSection } from '@/components/library/notes-section';
import { EmptyState } from '@/components/ui/empty-state';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Text } from '@/components/ui/text';
import { quietly } from '@/lib/quietly';
import { cn } from '@/lib/utils';
import { usePlayer } from '@/playback/store';

import { usePlayingTarget } from '../playing-target';
import type { PlayTarget } from '../use-play-book';
import { ChaptersPanel } from './chapters-panel';
import {
  activeCompanionTab,
  COMPANION_TAB_LABEL,
  type CompanionTab,
  companionTabs,
} from './companion-model';
import { useCompanion } from './companion-store';
import { storyIsEmpty, StoryPanel } from './story-panel';
import { TextPanel } from './text-panel';
import { type CompanionData, useCompanionData } from './use-companion-data';
import { useTextTab } from './use-text-tab';
import { WhoPanel } from './who-panel';

/** Where the companion sits: the desktop's 420 column and the phone's sheet scroll on
 * their own; the tablet's sits inline in the player's page and lets the page scroll. */
export type CompanionVariant = 'column' | 'sheet' | 'inline';

/** Bookmarks, Notes and History: the listener's own, on the book's server. A downloaded
 * book can play on with that connection gone (removed, or its token failed to load), and
 * those sections need it: say so instead of asking. */
function OwnPanel({ tab, target }: { tab: 'bookmarks' | 'notes' | 'history'; target: PlayTarget }) {
  const { connectionId } = target;
  const { t } = useTranslation();
  const api = useOptionalApi(connectionId);
  if (!api) {
    return (
      <EmptyState
        icon="server"
        title={t('player.companion.noServerTitle')}
        hint={t('player.companion.noServerHint')}
      />
    );
  }
  return <OwnSection tab={tab} target={target} />;
}

function OwnSection({
  tab,
  target,
}: {
  tab: 'bookmarks' | 'notes' | 'history';
  target: PlayTarget;
}) {
  const { t } = useTranslation();
  const seekBook = usePlayer((s) => s.seekBook);
  const onJump = (p: number) => quietly(seekBook(p));
  const { connectionId, libraryId, path } = target;
  if (tab === 'bookmarks')
    return (
      <BookmarksSection
        libraryId={libraryId}
        path={path}
        connectionId={connectionId}
        onJump={onJump}
      />
    );
  if (tab === 'notes')
    return (
      <NotesSection libraryId={libraryId} path={path} connectionId={connectionId} onJump={onJump} />
    );
  return (
    <HistorySection
      libraryId={libraryId}
      path={path}
      connectionId={connectionId}
      emptyLabel={t('player.history.empty')}
      onJump={onJump}
    />
  );
}

function Panel({
  tab,
  data,
  onChapter,
}: {
  tab: CompanionTab;
  data: CompanionData;
  onChapter?: () => void;
}) {
  // An admin's "Generate characters and recaps" under the empty Who's who and Story so
  // far (mounted only when the panel is empty). It waits for a real answer: an empty panel
  // after a failed lookup says nothing about what the community has.
  const generate = (
    <GenerateOffer
      target={data.target}
      content={data}
      metaKnown={data.metaKnown}
      title={data.title}
    />
  );
  switch (tab) {
    case 'who':
      return <WhoPanel data={data} generate={generate} />;
    case 'story':
      return <StoryPanel data={data} generate={generate} />;
    case 'chapters':
      return <ChaptersPanel onSelected={onChapter} />;
    case 'text':
      // Its own panel (`TextPanel`), outside the tab's scroller.
      return null;
    default:
      return <OwnPanel tab={tab} target={data.target} />;
  }
}

/** The community tabs with nothing to show for a book whose lookup has answered. */
function emptyCommunityTabs(data: CompanionData): CompanionTab[] {
  return [
    ...(data.characters.length === 0 ? (['who'] as const) : []),
    ...(storyIsEmpty(data) ? (['story'] as const) : []),
  ];
}

function CompanionBody({
  target,
  variant,
  onChapter,
}: {
  target: PlayTarget;
  variant: CompanionVariant;
  onChapter?: () => void;
}) {
  const { t } = useTranslation();
  const data = useCompanionData(target);
  const text = useTextTab(target);
  const tabs = companionTabs(data.status !== 'off', text.shown);
  const wanted = useCompanion((s) => s.tab);
  const setTab = useCompanion((s) => s.setTab);
  // The tab it opens on unasked: the first with something to show, once the lookup has
  // answered (fe#599), then that one while this book plays here: notes arriving later (a
  // Bridge job that finished) never move a listener off it.
  const [opened, setOpened] = useState<{ key: string; tab: CompanionTab } | null>(null);
  const answered = data.metaKnown && (data.status === 'ready' || data.status === 'none');
  if (answered && opened?.key !== data.key) {
    setOpened({ key: data.key, tab: activeCompanionTab(tabs, null, emptyCommunityTabs(data)) });
  }
  // A tab picked in another book that this one lacks (Text) is no pick here.
  const picked = wanted && tabs.includes(wanted) ? wanted : null;
  const tab = activeCompanionTab(tabs, picked ?? (opened?.key === data.key ? opened.tab : null));
  const scrolls = variant !== 'inline';
  return (
    <Tabs
      value={tab}
      onValueChange={(v) => setTab(v as CompanionTab)}
      className={cn(scrolls && 'flex-1')}
    >
      <TabsList scrollable className={variant === 'column' ? 'px-5' : undefined}>
        {tabs.map((v) => (
          <TabsTrigger key={v} value={v} testID={`companion-tab-${v}`}>
            <Text>{t(COMPANION_TAB_LABEL[v])}</Text>
          </TabsTrigger>
        ))}
      </TabsList>
      <TabsContent value={tab} className={cn(scrolls && 'flex-1')}>
        {tab === 'text' ? (
          // The reader is its own scroller (it pages), so never inside the tab's.
          <View
            className={
              scrolls ? (variant === 'column' ? 'flex-1 px-5 py-4' : 'flex-1 px-1 py-3') : 'py-4'
            }
          >
            <TextPanel target={target} text={text} fill={scrolls} />
          </View>
        ) : tab === 'chapters' && scrolls ? (
          // The list is its own (virtualized) scroller, opened on the current chapter.
          <View className="flex-1 px-2 pt-2">
            <ChaptersPanel virtualized onSelected={onChapter} />
          </View>
        ) : scrolls ? (
          <ScrollView
            className="flex-1"
            contentContainerClassName={variant === 'column' ? 'px-5 py-4' : 'px-1 py-4'}
            keyboardShouldPersistTaps="handled"
          >
            <Panel tab={tab} data={data} onChapter={onChapter} />
          </ScrollView>
        ) : (
          <View className="py-4">
            <Panel tab={tab} data={data} onChapter={onChapter} />
          </View>
        )}
      </TabsContent>
    </Tabs>
  );
}

/**
 * The full player's companion (STYLEGUIDE section 8, "Full player" and "Companion"):
 * Who's who, Story so far, Text (the read-along, Bridge Phase 3c), Chapters, Bookmarks,
 * Notes and History for the PLAYING book,
 * against that book's own server. The community tabs only where the server has
 * `metadata`. The tab picked lives in `useCompanion`, so every surface agrees on it.
 */
export function Companion({
  variant,
  onChapter,
  className,
}: {
  variant: CompanionVariant;
  /** After a chapter tap (the phone's sheet closes). */
  onChapter?: () => void;
  className?: string;
}) {
  const target = usePlayingTarget();
  if (!target) return null;
  return (
    <View className={cn(variant !== 'inline' && 'flex-1', className)}>
      {/* With its connection gone it still shows: the chapters and a download's text work
          on, and the own tabs say the server isn't connected (`OwnPanel`). */}
      <ConnectionScope connectionId={target.connectionId} keepWhenGone>
        <CompanionBody target={target} variant={variant} onChapter={onChapter} />
      </ConnectionScope>
    </View>
  );
}
