import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';

import type { Book, BookMetaWork } from '@/api/types';
import {
  descriptionIsLong,
  DisclosureChevron,
  GeneratedChip,
  type MatchedBookMeta,
} from '@/components/library/book-meta';
import { libraryBooksHref } from '@/components/library/books/books-view';
import { Attribution } from '@/components/player/companion/companion-pieces';
import { AnimatedPressable } from '@/components/ui/animated-pressable';
import { Card } from '@/components/ui/card';
import { CHIP_SLOP, chipClass } from '@/components/ui/filter-chip';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import type { LabelKind } from '@/lib/labels';
import { useLargeText } from '@/lib/text-scale';
import { openLibraryRoot } from '@/lib/open';
import { openExternalUrl } from '@/lib/support';
import { cn } from '@/lib/utils';
import { useLibrarySelection } from '@/stores/library-selection';
import { useThemeColors } from '@/theme/use-theme-colors';

import { aboutContent, type LabelGroup, librivoxUrl } from './book-details-model';

const GROUP_KEY = {
  genre: 'book.about.genres',
  tag: 'book.about.tags',
} as const satisfies Record<LabelKind, string>;

const OPEN_KEY = {
  genre: 'book.about.openGenre',
  tag: 'book.about.openTag',
} as const satisfies Record<LabelKind, string>;

/**
 * The Library's Books mode on one genre or tag of the book's library (a chip's press):
 * that library becomes the browse modes' pick, since Books mode shows the selected one,
 * then the Library tab's root opens on the filter (`libraryBooksHref`).
 */
export function openLabelBooks(
  connectionId: string,
  libraryId: number,
  kind: LabelKind,
  name: string,
) {
  useLibrarySelection.getState().select({ connectionId, libraryId });
  openLibraryRoot(libraryBooksHref({ [kind]: name }));
}

/**
 * The book page's About card (in the aside): the description (`aboutContent`, collapsed
 * past six lines; an undescribed book still reads complete), the production facts the
 * community or the server knows, and, beside community text, the server's attribution
 * line with "Improve this" (the work's page, opened in the browser). A description a
 * Bridge generated on this server wears the "Generated on this server" chip under the
 * eyebrow and never the credit or "Improve this". A matched book without community text
 * keeps the quiet "View on AudioSilo Meta" link. Then the book's genres and tags as
 * chips under their names, each opening the Library on it (`onOpenLabel`). A LibriVox
 * recording adds the quiet "Also free on LibriVox" link to its page (`librivoxUrl`)
 * under the other links out. Nothing in it is pink.
 */
export function BookAbout({
  book,
  meta,
  metaOffline,
  work,
  onOpenLabel,
}: {
  book: Book;
  /** The matched envelope (`matchedMeta`): the recording's facts and the link to
   * AudioSilo Meta need a real community match. */
  meta?: MatchedBookMeta;
  metaOffline?: boolean;
  /** The work every work-level field comes from (`bookMetaWork`): the matched work, or an
   * unmatched book's generated one. Required, with no fallback to `meta`'s work: a host
   * that left it out would drop an unmatched book's generated description, and a default
   * here made the React Compiler skip this component. */
  work: BookMetaWork | undefined;
  onOpenLabel: (kind: LabelKind, name: string) => void;
}) {
  const { t } = useTranslation();
  const themed = useThemeColors();
  const [expanded, setExpanded] = useState(false);
  // Under large text the label's fixed width (rem) grows with the words and leaves the
  // value too narrow for a whole word: stack them (fe#618).
  const large = useLargeText();
  const { text, source, details, labels } = aboutContent(book, work, meta?.recording, t);
  const canCollapse = descriptionIsLong(text);
  // The credit comes from the same work as the text it credits.
  const attribution = source === 'community' ? work?.attribution : undefined;
  const improveUrl = attribution?.source_url || meta?.web_url;
  const librivox = librivoxUrl(meta?.recording);
  // With the other links out, never alone: it comes from the matched recording, so a
  // matched envelope is always there with it.
  const librivoxLink = librivox ? (
    <QuietLink
      label={t('book.about.librivox')}
      color={themed.mutedForeground}
      onPress={() => void openExternalUrl(librivox)}
    />
  ) : null;

  return (
    <Card className="gap-2.5">
      <Text variant="eyebrow">{t('book.meta.about')}</Text>
      {source === 'generated' ? <GeneratedChip testID="about-generated-mark" /> : null}
      <View className="gap-1">
        <Text
          className="text-[15px] web:text-[0.9375rem] leading-6 text-foreground"
          numberOfLines={expanded || !canCollapse ? undefined : 6}
        >
          {text}
        </Text>
        {canCollapse ? (
          <AnimatedPressable
            onPress={() => setExpanded((v) => !v)}
            hitSlop={8}
            accessibilityRole="button"
            className="flex-row items-center gap-1 self-start py-0.5"
          >
            <Text className="font-sans-semibold text-sm text-foreground">
              {expanded ? t('book.meta.showLess') : t('book.meta.showMore')}
            </Text>
            <DisclosureChevron open={expanded} quiet />
          </AnimatedPressable>
        ) : null}
      </View>
      {metaOffline ? <Text variant="caption">{t('book.meta.offline')}</Text> : null}
      {details.length > 0 ? (
        <View className="mt-1 gap-1.5">
          {details.map((d) => (
            <View
              key={d.label}
              testID={`about-detail-${d.label}`}
              className={large ? 'gap-0.5' : 'flex-row gap-3'}
            >
              <Text variant="muted" className={large ? undefined : 'w-28 shrink-0'}>
                {d.label}
              </Text>
              <Text variant="label" className={large ? undefined : 'min-w-0 flex-1'}>
                {d.value}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
      {labels.length > 0 ? (
        <View className="mt-1 gap-2.5">
          {labels.map((g) => (
            <Labels key={g.kind} group={g} onOpen={onOpenLabel} />
          ))}
        </View>
      ) : null}
      {attribution ? (
        <View className="mt-1 gap-1">
          <Attribution attribution={attribution} />
          {improveUrl ? (
            <QuietLink
              label={t('book.about.improve')}
              color={themed.mutedForeground}
              onPress={() => void openExternalUrl(improveUrl)}
            />
          ) : null}
          {librivoxLink}
        </View>
      ) : meta ? (
        <View className="gap-1">
          <QuietLink
            label={t('book.meta.viewOnMeta')}
            color={themed.mutedForeground}
            onPress={() => void openExternalUrl(meta.web_url)}
          />
          {librivoxLink}
        </View>
      ) : null}
    </Card>
  );
}

/** One kind of label under its name ("Genres"): a wrapping row of chips. */
function Labels({
  group,
  onOpen,
}: {
  group: LabelGroup;
  onOpen: (kind: LabelKind, name: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <View className="gap-1.5" role="group" accessibilityLabel={t(GROUP_KEY[group.kind])}>
      <Text variant="muted">{t(GROUP_KEY[group.kind])}</Text>
      <View className="flex-row flex-wrap gap-2">
        {group.names.map((name) => (
          <LabelChip
            key={name}
            name={name}
            label={t(OPEN_KEY[group.kind], { name })}
            onPress={() => onOpen(group.kind, name)}
          />
        ))}
      </View>
    </View>
  );
}

/** A genre or tag as a pill (`chipClass`, unselected), opening the Library on it. */
function LabelChip({
  name,
  label,
  onPress,
}: {
  name: string;
  /** What a press does, for a screen reader ("Books in the genre Fantasy"). */
  label: string;
  onPress: () => void;
}) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="link"
      accessibilityLabel={label}
      hitSlop={CHIP_SLOP}
      className={cn(chipClass(), 'max-w-full')}
    >
      <Text
        className="font-sans-semibold text-[13px] web:text-[0.8125rem] text-foreground"
        numberOfLines={1}
      >
        {name}
      </Text>
    </Pressable>
  );
}

/** An underlined link out of the app in muted text. */
function QuietLink({
  label,
  color,
  onPress,
}: {
  label: string;
  color: string;
  onPress: () => void;
}) {
  return (
    <AnimatedPressable
      onPress={onPress}
      accessibilityRole="link"
      hitSlop={8}
      className="flex-row items-center gap-1 self-start py-1"
    >
      <Text variant="caption" className="underline">
        {label}
      </Text>
      <Icon name="arrow-up-right" size={11} color={color} />
    </AnimatedPressable>
  );
}
