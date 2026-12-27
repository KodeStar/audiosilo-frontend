import * as DialogPrimitive from '@rn-primitives/dialog';
import { router } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Platform,
  type Role,
  Pressable,
  ScrollView,
  TextInput,
  type TextInputKeyPressEvent,
  View,
} from 'react-native';

import { useQueries } from '@tanstack/react-query';

import {
  itemQuery,
  type MergedBook,
  type SourcedProgress,
  useAllProgressAll,
  useSourceLabeller,
} from '@/api/hooks';
import { useApi, useApis } from '@/api/provider';
import { roleLabelKey } from '@/components/library/book-meta';
import { Highlighted } from '@/components/search/highlighted';
import { NameToken } from '@/components/search/name-token';
import { type SearchResults, useSearch } from '@/components/search/use-search';
import { Cover } from '@/components/ui/cover';
import { DialogOverlay } from '@/components/ui/dialog';
import { Icon } from '@/components/ui/icon';
import { Kbd } from '@/components/ui/kbd';
import { withFlatStyle } from '@/components/ui/overlay';
import { Text } from '@/components/ui/text';
import { toast } from '@/components/ui/toast';
import { openUpNext } from '@/components/upnext/up-next-store';
import { useUpNextBadge } from '@/components/upnext/use-up-next';
import { chapterLabel } from '@/lib/chapter-label';
import { useLayout } from '@/lib/layout';
import { openHousehold, useOpen } from '@/lib/open';
import { bookTitle } from '@/lib/paths';
import { isInProgress, percentHeard } from '@/lib/progress-view';
import { quietly } from '@/lib/quietly';
import { useDebouncedValue } from '@/lib/use-debounced-value';
import { cn } from '@/lib/utils';
import { useSleepTimer } from '@/playback/sleep-timer';
import { atShownPlace } from '@/playback/shown-place';
import { selectCurrentChapter, selectIsTransportLive, usePlayer } from '@/playback/store';
import { useRecentSearches } from '@/stores/search';
import { useProfileConnections } from '@/stores/profiles';
import { useTheme } from '@/theme/theme-provider';
import { useThemeColors } from '@/theme/use-theme-colors';

import { TOP_BAR_TABS, useTabPress } from './destinations';
import {
  buildActionItems,
  buildGoToItems,
  buildPaletteGroups,
  flattenGroups,
  MAX_CONTINUE,
  moveSelection,
  type PaletteCover,
  type PaletteGroupKey,
  type PaletteItem,
} from './palette-model';
import { usePalette } from './palette-store';

/** The minutes the palette's sleep action arms (the guide's "Sleep in 30 minutes"). */
const SLEEP_MINUTES = 30;
/** Search after the typing settles, like the Search screen. */
const DEBOUNCE_MS = 200;

const GROUP_LABEL_KEY = {
  actions: 'palette.groups.actions',
  continue: 'home.continueListening',
  books: 'palette.groups.books',
  series: 'palette.groups.series',
  authors: 'palette.groups.authors',
  narrators: 'palette.groups.narrators',
  characters: 'palette.groups.characters',
  goTo: 'palette.groups.goTo',
} as const satisfies Record<PaletteGroupKey, string>;

/** Through `withFlatStyle`, like every overlay's Content part (see ui/overlay). */
const PaletteContent = withFlatStyle(DialogPrimitive.Content);

const optionId = (index: number) => `palette-option-${index}`;
const LIST_ID = 'palette-list';

/** The palette's Actions (`buildActionItems`) over the player, the sleep timer, Up next,
 * settings and the theme. */
function useActionItems(): PaletteItem[] {
  const { t } = useTranslation();
  const nowPlaying = usePlayer((s) => s.nowPlaying);
  const isPlaying = usePlayer(selectIsTransportLive);
  const chapter = usePlayer((s) => selectCurrentChapter(atShownPlace(s)));
  const upNext = useUpNextBadge();
  const { scheme, toggleScheme } = useTheme();

  return useMemo(() => {
    const chapterName = nowPlaying && chapter ? chapterLabel(chapter, t) : null;
    const notify = (title: string, description?: string) => toast({ title, description });
    return buildActionItems(
      {
        nowPlaying: nowPlaying
          ? {
              title: nowPlaying.title,
              chapterName,
              hasChapters: nowPlaying.queue.chapters.length > 0,
            }
          : null,
        isPlaying,
        sleepMinutes: SLEEP_MINUTES,
        upNext: upNext.supported === true ? { count: upNext.count } : null,
        dark: scheme === 'dark',
      },
      {
        toggle: () => quietly(usePlayer.getState().toggle()),
        sleepMinutes: () => {
          useSleepTimer.getState().startDuration(SLEEP_MINUTES);
          notify(t('palette.sleepMinutes', { count: SLEEP_MINUTES }), t('palette.sleepFades'));
        },
        sleepChapter: () => {
          useSleepTimer.getState().startChapterTimer({ allowEndOfBook: true });
          notify(t('palette.sleepChapter'), chapterName ?? undefined);
        },
        player: () => router.push('/player'),
        upNext: openUpNext,
        appearance: toggleScheme,
      },
      t,
    );
  }, [t, nowPlaying, isPlaying, chapter, upNext.supported, upNext.count, scheme, toggleScheme]);
}

/** Go to (`buildGoToItems`): the top bar's destinations (Downloads only where this
 * browser can keep books), You's sections, the Journal, Settings and Household. */
function useGoToItems(): PaletteItem[] {
  const { t } = useTranslation();
  const { press } = useTabPress();
  const { openSettings, openYou } = useOpen();
  return buildGoToItems(
    TOP_BAR_TABS,
    { tab: press, you: openYou, settings: () => openSettings(), household: openHousehold },
    t,
  );
}

/** How long a Continue listening title read for the palette stays fresh (Home's tiles
 * read the same `/item` entries). */
const TITLE_STALE_MS = 10 * 60_000;

/** The books Continue listening offers, for their titles and the cover version of a row
 * that carries none (an older server): a progress row carries only a path, so each book's
 * `/item` is read (the entry Home's tiles and the book page share, so it is usually cached
 * already). Undefined while one is unknown (`bookTitle` falls back to the path's last
 * part). */
function useProgressBooks(items: readonly SourcedProgress[], enabled: boolean) {
  const apis = useApis();
  return useQueries({
    queries: items.map((p) => ({
      ...itemQuery(
        p.connectionId,
        apis.find((a) => a.connection.id === p.connectionId)?.client,
        p.library_id,
        p.path,
      ),
      staleTime: TITLE_STALE_MS,
      enabled,
    })),
    combine: (results) => results.map((r) => r.data),
  });
}

/** Books for the query (the cross-server search, from `useSearch`) and, with no query,
 * Continue listening from the progress Home already loads: the cache as is (opening the
 * palette must not refetch every server's progress), titled by each book's item, and
 * nothing at all while a query is typed. */
function useBookItems(
  query: string,
  found: MergedBook[],
): {
  books: PaletteItem[];
  continueListening: PaletteItem[];
} {
  const { t } = useTranslation();
  const { openBook } = useOpen();
  const sourceOf = useSourceLabeller();
  const { progress } = useAllProgressAll({ enabled: !query, refetchOnMount: false });

  const books = useMemo(
    () =>
      found.map((b): PaletteItem => {
        const title = bookTitle(b.title, b.rel_path);
        return {
          id: `book:${b.connectionId}:${b.library_id}:${b.rel_path}`,
          title,
          subtitle: [b.author, sourceOf(b.connectionId, b.library_id, b.connectionName)]
            .filter(Boolean)
            .join(' · '),
          cover: {
            connectionId: b.connectionId,
            libraryId: b.library_id,
            path: b.rel_path,
            version: b.cover_version,
          },
          run: () => openBook(b.connectionId, b.library_id, b.rel_path),
        };
      }),
    [found, sourceOf, openBook],
  );

  // Only the rows the palette shows (`MAX_CONTINUE`) ask for their titles.
  const inProgress = useMemo(
    () => progress.filter(isInProgress).slice(0, MAX_CONTINUE),
    [progress],
  );
  const progressBooks = useProgressBooks(inProgress, !query);
  const continueListening = useMemo(
    () =>
      inProgress.map((p, i): PaletteItem => {
        const percent = percentHeard(p.position, p.duration, false);
        return {
          id: `continue:${p.connectionId}:${p.library_id}:${p.path}`,
          title: bookTitle(progressBooks[i]?.title, p.path),
          subtitle: [
            t('palette.listened', { percent }),
            sourceOf(p.connectionId, p.library_id, p.connectionName),
          ]
            .filter(Boolean)
            .join(' · '),
          cover: {
            connectionId: p.connectionId,
            libraryId: p.library_id,
            path: p.path,
            // The row's own, as Home's tiles: else its book's.
            version: p.cover_version ?? progressBooks[i]?.cover_version,
          },
          run: () => openBook(p.connectionId, p.library_id, p.path),
        };
      }),
    [inProgress, progressBooks, sourceOf, t, openBook],
  );

  return { books, continueListening };
}

/** Series, authors, narrators and the characters the listener has met, as palette items
 * (the search model already matched, ranked, capped and spoiler-gated them), plus the
 * count of characters not met yet. */
function useNamedItems(results: SearchResults) {
  const { t } = useTranslation();
  const { openSeries, openAuthor, openNarrator, openBook } = useOpen();
  const many = useApis().length > 1;
  const where = (connectionName: string) => (many ? connectionName : null);
  const books = (count: number) => t('search.bookCount', { count });
  return {
    series: results.series.map((s): PaletteItem => ({
      id: `series:${s.source.connectionId}:${s.source.libraryId}:${s.name}`,
      title: s.name,
      subtitle: [books(s.books), s.author, where(s.source.connectionName)]
        .filter(Boolean)
        .join(' · '),
      icon: 'layers',
      run: () => openSeries(s.source.connectionId, s.source.libraryId, { name: s.name }),
    })),
    authors: results.authors.map((p): PaletteItem => ({
      id: `author:${p.source.connectionId}:${p.source.libraryId}:${p.name}`,
      title: p.name,
      subtitle: [t('search.roleAuthor'), books(p.books), where(p.source.connectionName)]
        .filter(Boolean)
        .join(' · '),
      token: { kind: 'author', name: p.name, connectionId: p.source.connectionId },
      run: () => openAuthor(p.source.connectionId, p.source.libraryId, p.name),
    })),
    narrators: results.narrators.map((p): PaletteItem => ({
      id: `narrator:${p.source.connectionId}:${p.source.libraryId}:${p.name}`,
      title: p.name,
      subtitle: [t('search.roleNarrator'), books(p.books), where(p.source.connectionName)]
        .filter(Boolean)
        .join(' · '),
      token: { kind: 'narrator', name: p.name, connectionId: p.source.connectionId },
      run: () => openNarrator(p.source.connectionId, p.source.libraryId, p.name),
    })),
    characters: results.characters.hits.map((c): PaletteItem => {
      const roleKey = roleLabelKey(c.role);
      return {
        id: `character:${c.key}`,
        title: c.name,
        subtitle: [roleKey ? t(roleKey) : null, c.bookTitle].filter(Boolean).join(' · '),
        token: { kind: 'character', name: c.name },
        run: () => openBook(c.connectionId, c.libraryId, c.path),
      };
    }),
    charactersNote:
      results.characters.hidden > 0
        ? t('palette.hiddenCharacters', { count: results.characters.hidden })
        : undefined,
  };
}

function CoverThumb({ cover, label }: { cover: PaletteCover; label: string }) {
  const api = useApi(cover.connectionId);
  return (
    <Cover
      source={{
        uri: api.coverUrl(cover.libraryId, cover.path, { version: cover.version }),
        headers: api.authHeaders(),
      }}
      label={label}
      rounded="rounded-cover"
      size={36}
    />
  );
}

function Option({
  item,
  index,
  active,
  query,
  onHover,
  onRun,
}: {
  item: PaletteItem;
  index: number;
  active: boolean;
  query: string;
  onHover: (index: number) => void;
  onRun: (item: PaletteItem) => void;
}) {
  const themed = useThemeColors();
  return (
    <Pressable
      nativeID={optionId(index)}
      role="option"
      aria-selected={active}
      accessibilityLabel={item.subtitle ? `${item.title}, ${item.subtitle}` : item.title}
      // The input keeps the focus (aria-activedescendant points here), so the options
      // stay out of the tab order.
      focusable={false}
      onHoverIn={() => onHover(index)}
      onPress={() => onRun(item)}
      className={cn(
        'min-h-[48px] flex-row items-center gap-3 rounded-xl px-2.5 py-2',
        active && 'bg-accent',
        Platform.select({ web: 'cursor-pointer' }),
      )}
    >
      {item.cover ? (
        <CoverThumb cover={item.cover} label={item.title} />
      ) : item.token ? (
        <NameToken
          name={item.token.name}
          kind={item.token.kind}
          size={36}
          connectionId={item.token.connectionId}
        />
      ) : (
        <View className="h-9 w-9 items-center justify-center rounded-control bg-muted">
          <Icon name={item.icon ?? 'chevron-right'} size={17} color={themed.mutedForeground} />
        </View>
      )}
      <View className="flex-1">
        <Highlighted text={item.title} query={query} />
        {item.subtitle ? (
          <Text variant="caption" numberOfLines={1}>
            {item.subtitle}
          </Text>
        ) : null}
      </View>
      {active ? <Kbd>↵</Kbd> : null}
    </Pressable>
  );
}

/** A group's quiet line that is not an option: the characters the listener hasn't met
 * yet, counted (never named), so the arrows skip it. */
function GroupNote({ text }: { text: string }) {
  const { t } = useTranslation();
  return (
    <View className="min-h-[48px] flex-row items-center gap-3 px-2.5 py-2">
      <NameToken kind="character" size={36} hidden />
      <View className="flex-1">
        <Text variant="label" numberOfLines={2}>
          {text}
        </Text>
        <Text variant="caption">{t('palette.hiddenHint')}</Text>
      </View>
    </View>
  );
}

function PaletteBody() {
  const { t } = useTranslation();
  const themed = useThemeColors();
  const query = usePalette((s) => s.query);
  const setQuery = usePalette((s) => s.setQuery);
  const recent = useRecentSearches((s) => s.recent);
  const remember = useRecentSearches((s) => s.remember);
  const close = usePalette((s) => s.close);
  const connections = useProfileConnections();
  const debounced = useDebouncedValue(query.trim(), DEBOUNCE_MS);
  const [selected, setSelected] = useState(0);

  const actions = useActionItems();
  const goTo = useGoToItems();
  const results = useSearch(debounced, { refetchProgress: false });
  const { books, continueListening } = useBookItems(debounced, results.books);
  const named = useNamedItems(results);
  // The model shows results only while the field has a query, and caps each group.
  const groups = buildPaletteGroups({ query, actions, books, continueListening, ...named, goTo });
  const flat = flattenGroups(groups);
  const active = Math.min(selected, Math.max(0, flat.length - 1));

  // Keep the active option in view while the arrows move through a long list (web).
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof document === 'undefined') return;
    document.getElementById(optionId(active))?.scrollIntoView?.({ block: 'nearest' });
  }, [active]);

  const run = (item: PaletteItem) => {
    if (query.trim()) remember(query);
    close();
    item.run();
  };

  const onKeyPress = (e: TextInputKeyPressEvent) => {
    const { key } = e.nativeEvent;
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      e.preventDefault();
      setSelected(moveSelection(active, key === 'ArrowDown' ? 1 : -1, flat.length));
    } else if (key === 'Enter') {
      e.preventDefault();
      const item = flat[active];
      if (item) run(item);
    }
  };

  const pending = query.trim() !== '' && (!results.settled || debounced !== query.trim());
  const servers = connections.map((c) => c.name).join(' + ');

  return (
    <>
      {/* Radix needs a title and description; the field and the footer say it visually. */}
      <DialogPrimitive.Title className="sr-only">{t('palette.label')}</DialogPrimitive.Title>
      <DialogPrimitive.Description className="sr-only">
        {t('palette.hint')}
      </DialogPrimitive.Description>
      <View className="h-[60px] flex-row items-center gap-3 border-b border-border px-[18px]">
        <Icon name="search" size={20} color={themed.mutedForeground} />
        <TextInput
          testID="palette-input"
          autoFocus
          value={query}
          onChangeText={(q) => {
            setQuery(q);
            setSelected(0);
          }}
          onKeyPress={onKeyPress}
          placeholder={t('palette.placeholder')}
          placeholderTextColor={themed.subtleForeground}
          autoCapitalize="none"
          autoCorrect={false}
          role="combobox"
          accessibilityLabel={t('palette.label')}
          aria-expanded
          aria-controls={LIST_ID}
          aria-autocomplete="list"
          aria-activedescendant={flat.length > 0 ? optionId(active) : undefined}
          className={cn(
            'min-w-0 flex-1 font-sans text-[17px] web:text-[1.0625rem] text-foreground',
            Platform.select({ web: 'outline-none' }),
          )}
        />
        {/* eslint-disable-next-line i18next/no-literal-string -- a key name */}
        <Kbd>esc</Kbd>
      </View>

      {!query && recent.length > 0 ? (
        <View className="flex-row flex-wrap items-center gap-1.5 px-4 pt-2.5">
          <Text variant="caption" className="mr-1 text-subtle-foreground">
            {t('palette.recent')}
          </Text>
          {recent.map((r) => (
            <Pressable
              key={r}
              role="button"
              onPress={() => setQuery(r)}
              className={cn(
                'min-h-[26px] flex-row items-center gap-1 rounded-full border border-border px-2.5 active:bg-accent',
                Platform.select({ web: 'cursor-pointer hover:bg-accent' }),
              )}
            >
              <Icon name="history" size={12} color={themed.mutedForeground} />
              <Text className="font-sans text-xs text-foreground">{r}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}

      <ScrollView
        nativeID={LIST_ID}
        // React Native's Role union lacks `listbox`; react-native-web writes it through.
        role={'listbox' as Role}
        aria-label={t('palette.label')}
        keyboardShouldPersistTaps="handled"
        className="max-h-[min(460px,60vh)]"
        contentContainerClassName="px-2 pb-2.5 pt-1.5"
      >
        {groups.map((g) => (
          <View key={g.key} role="group" aria-label={t(GROUP_LABEL_KEY[g.key])}>
            <Text variant="eyebrow" aria-hidden className="px-2.5 pb-1.5 pt-3">
              {t(GROUP_LABEL_KEY[g.key])}
            </Text>
            {g.items.map((item, i) => (
              <Option
                key={item.id}
                item={item}
                index={g.start + i}
                active={g.start + i === active}
                query={query}
                onHover={setSelected}
                onRun={run}
              />
            ))}
            {g.note ? <GroupNote text={g.note} /> : null}
          </View>
        ))}
        {pending && !groups.some((g) => g.key === 'books') ? (
          <Text variant="caption" className="px-2.5 py-3">
            {t('palette.searching')}
          </Text>
        ) : null}
        {groups.length === 0 && !pending ? (
          <View className="items-center gap-1 px-4 py-7">
            <Text variant="label">{t('palette.empty', { query: query.trim() })}</Text>
            <Text variant="muted">{t('palette.emptyHint')}</Text>
          </View>
        ) : null}
      </ScrollView>

      <View className="flex-row flex-wrap items-center gap-4 border-t border-border bg-muted px-4 py-2.5">
        {(
          [
            { keys: ['↑', '↓'], label: t('palette.keys.move') },
            { keys: ['↵'], label: t('palette.keys.open') },
            { keys: ['esc'], label: t('palette.keys.close') },
          ] as const
        ).map(({ keys, label }) => (
          <View key={label} className="flex-row items-center gap-1">
            {keys.map((k) => (
              <Kbd key={k}>{k}</Kbd>
            ))}
            <Text variant="caption">{label}</Text>
          </View>
        ))}
        <View className="flex-1" />
        <Text variant="caption" accessibilityLiveRegion="polite">
          {servers
            ? t('palette.resultsOn', { count: flat.length, servers })
            : t('palette.results', { count: flat.length })}
        </Text>
      </View>
    </>
  );
}

/**
 * The web command palette (STYLEGUIDE section 8, "Command palette"): a combobox over a
 * grouped listbox - Actions, Books (or Continue listening), Series, Authors, Narrators,
 * Characters (met only; the rest counted), Go to - on the Dialog
 * primitive (focus trap, Esc, `aria-modal`). Open it with `usePalette().openPalette()`:
 * the top bar's omnisearch, ⌘K / Ctrl+K or `/` (`usePaletteShortcut`). Mounted once, by
 * the web shell; native tablets keep the omnisearch's jump to the Search tab.
 */
export function CommandPalette() {
  const open = usePalette((s) => s.open);
  const close = usePalette((s) => s.close);
  const phone = useLayout() === 'phone';
  return (
    <DialogPrimitive.Root open={open} onOpenChange={(next) => (next ? null : close())}>
      {open ? (
        <DialogPrimitive.Portal>
          <DialogOverlay
            className={cn(
              'absolute bottom-0 left-0 right-0 top-0 z-50 items-center bg-overlay',
              phone ? 'px-2 pt-2' : 'px-3 pt-3.5',
              Platform.select({ web: 'fixed animate-in fade-in-0 motion-reduce:animate-none' }),
            )}
          >
            <PaletteContent
              className={cn(
                'w-full max-w-[700px] overflow-hidden rounded-dialog border border-border bg-popover shadow-overlay',
                // Radix wraps the content in a shrink-to-fit node; a viewport width is
                // definite whatever it does (see dialog.tsx).
                Platform.select({
                  web: 'w-[min(700px,calc(100vw-1.5rem))] animate-in fade-in-0 zoom-in-95 motion-reduce:animate-none',
                }),
              )}
            >
              <PaletteBody />
            </PaletteContent>
          </DialogOverlay>
        </DialogPrimitive.Portal>
      ) : null}
    </DialogPrimitive.Root>
  );
}
