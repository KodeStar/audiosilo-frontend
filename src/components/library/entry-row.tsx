import { Link } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { isFavouriteOf } from '@/api/favourite-match';
import { useFavourites } from '@/api/hooks';
import type { FsEntry } from '@/api/types';
import { Icon } from '@/components/ui/icon';
import { PressableRow } from '@/components/ui/row-surface';
import { Text } from '@/components/ui/text';
import { formatBitrate, formatDurationFull } from '@/lib/format';
import { bookHref, libraryHref } from '@/lib/paths';
import { linesFor, useLargeText, WRAP_BETWEEN_WORDS } from '@/lib/text-scale';
import { cn } from '@/lib/utils';
import { useThemeColors } from '@/theme/use-theme-colors';

import { GlyphTile } from './glyph-tile';
import { useFavouriteAction } from './use-favourite-action';

/** One row in the filesystem browse view: a folder (muted glyph tile, drill in) or
 * an audio file (blue glyph tile, opens the book). A book folder, indexed or one the
 * server flags `pending_book` (not scanned yet, read on demand by the book screen),
 * keeps the folder glyph and opens the book. `connectionId` is the browse scope's
 * server, so drilling in / opening a book stays on the same connection. */
export function EntryRow({
  entry,
  connectionId,
  libraryId,
}: {
  entry: FsEntry;
  connectionId: string;
  libraryId: number;
}) {
  const themed = useThemeColors();
  const { t } = useTranslation();
  // Under large text the name and its line wrap instead of ending in "..." (the browse
  // list sizes its rows to them then, fe#267).
  const large = useLargeText();
  const isDir = entry.is_dir;
  const { data: favourites } = useFavourites();
  const toggleFavourite = useFavouriteAction();
  const isFavourite = !!favourites?.some((f) => isFavouriteOf(f, libraryId, entry.path));
  // Plain folders drill in; book folders (indexed or pending) and audio leaves open
  // the book screen.
  const opensBook = !isDir || entry.is_book || entry.pending_book;
  const href = opensBook
    ? bookHref(connectionId, libraryId, entry.path)
    : libraryHref(connectionId, libraryId, entry.path);
  // Show what's on disk - the name the user gave the folder/file - as the title,
  // so sibling parts ("CD 1", "CD 2", …) stay distinct. The grabbed book metadata
  // (title, author) goes underneath when it adds something the name doesn't.
  const title = entry.name;
  const bitrate = formatBitrate(entry.size, entry.duration);
  const dirMeta = entry.pending_book
    ? t('library.entryRow.notScanned')
    : [entry.is_book && entry.title && entry.title !== entry.name ? entry.title : '', entry.author]
        .filter(Boolean)
        .join(' · ');
  const meta = isDir
    ? dirMeta
    : `${t('library.entryRow.duration', { value: formatDurationFull(entry.duration) })}${
        bitrate ? `   ${t('library.entryRow.bitrate', { value: bitrate })}` : ''
      }`;

  // The heart must NOT be inside the Link: a nested press bubbles to the Link's
  // anchor on web and navigates into the row. So the navigable area (icon + text
  // + chevron) and the heart are siblings within the row.
  //
  // Under large text the siblings yield to the name (fe#305: at a 32 px browser font on a
  // 320 px screen it was one letter per line beside the rem-sized tile, chevron and
  // heart): the glyph tile goes, and the row wraps, so the heart takes a line of its own
  // when the link would have less than its basis beside it. The link also shrinks: alone on
  // its line, a row narrower than its basis (9rem is 288 px at a 32 px font) still holds it.
  return (
    <View className={cn('my-1 w-full flex-row items-center gap-2', large && 'flex-wrap')}>
      <Link href={href} asChild>
        <PressableRow
          accessibilityRole="link"
          className={cn(
            'flex-row items-center gap-3 px-3 py-2',
            large ? 'shrink grow basis-36' : 'flex-1',
          )}
        >
          {large ? null : (
            <GlyphTile icon={isDir ? 'folder' : 'book'} tone={isDir ? 'muted' : 'info'} />
          )}
          <View className="flex-1">
            <Text
              variant="label"
              numberOfLines={linesFor(1, large)}
              style={large ? WRAP_BETWEEN_WORDS : undefined}
            >
              {title}
            </Text>
            {meta ? (
              <Text variant="caption" numberOfLines={linesFor(1, large)}>
                {meta}
              </Text>
            ) : null}
          </View>
          <Icon name="chevron-right" size={16} />
        </PressableRow>
      </Link>
      <PressableRow
        onPress={() =>
          toggleFavourite({
            libraryId,
            path: entry.path,
            on: !isFavourite,
            pendingBook: entry.pending_book,
          })
        }
        hitSlop={8}
        accessibilityRole="button"
        accessibilityLabel={
          isFavourite ? t('library.favourite.remove') : t('library.favourite.add')
        }
        className={cn('h-11 w-11 items-center justify-center', large && 'ml-auto')}
      >
        <Icon
          name={isFavourite ? 'heart-solid' : 'heart'}
          size={18}
          color={isFavourite ? themed.brand : undefined}
        />
      </PressableRow>
    </View>
  );
}
