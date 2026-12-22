import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import type { Book, BookMetaWork } from '@/api/types';
import { InTheHouseCard } from '@/components/house/in-the-house-card';
import type { MatchedBookMeta } from '@/components/library/book-meta';
import { BookVersions } from '@/components/library/book-versions';
import { Card } from '@/components/ui/card';
import { Text } from '@/components/ui/text';
import { useLargeText } from '@/lib/text-scale';
import { cn } from '@/lib/utils';
import { tabularNums } from '@/theme/tabular-nums';

import { BookAbout, openLabelBooks } from './book-about';
import type { ListeningFigures } from './book-page-model';
import { OtherRecordings } from './other-recordings';

/**
 * The book page's aside (the prototype's right column; between the hero and the tabs on
 * a narrow page): About, Other versions (only when there are), Other recordings in your
 * library (only when the server lists some), Your listening (once the book is started) and
 * In the house (only when someone who shares is on this book).
 */
export function BookAside({
  book,
  connectionId,
  meta,
  metaOffline,
  work,
  listening,
  className,
}: {
  book: Book;
  connectionId: string;
  meta?: MatchedBookMeta;
  metaOffline: boolean;
  /** The `bookMetaWork` value, About's every work-level field (the matched work, or an
   * unmatched book's generated one). */
  work: BookMetaWork | undefined;
  listening: ListeningFigures | null;
  className?: string;
}) {
  return (
    <View testID="book-aside" className={cn('gap-4', className)}>
      <BookAbout
        book={book}
        meta={meta}
        metaOffline={metaOffline}
        work={work}
        onOpenLabel={(kind, name) => openLabelBooks(connectionId, book.library_id, kind, name)}
      />
      <BookVersions book={book} connectionId={connectionId} />
      <OtherRecordings book={book} connectionId={connectionId} />
      {listening ? <YourListening figures={listening} /> : null}
      <InTheHouseCard
        connectionId={connectionId}
        libraryId={book.library_id}
        path={book.rel_path}
      />
    </View>
  );
}

/** Two figures a row; one under large text, where half a 320 px screen at a 32 px font
 * left a figure a few letters a line. */
function YourListening({ figures }: { figures: ListeningFigures }) {
  const { t } = useTranslation();
  const large = useLargeText();
  const rows = [
    { key: 'listened', label: t('book.listening.listened'), value: figures.listened },
    { key: 'speed', label: t('book.listening.speed'), value: figures.speed },
    { key: 'started', label: t('book.listening.started'), value: figures.started },
    { key: 'finished', label: t('book.listening.finished'), value: figures.finished },
    { key: 'smartSpeed', label: t('effects.bookSaved'), value: figures.smartSpeedSaved },
  ].filter((r): r is { key: string; label: string; value: string } => !!r.value);
  if (rows.length === 0) return null;
  return (
    <Card testID="book-listening" className="gap-3">
      <Text variant="eyebrow">{t('book.listening.title')}</Text>
      <View className="flex-row flex-wrap gap-y-3">
        {rows.map((r) => (
          <View
            key={r.key}
            testID={`book-listening-${r.key}`}
            className={cn(large ? 'w-full' : 'w-1/2 pr-2', 'gap-0.5')}
          >
            <Text variant="caption">{r.label}</Text>
            <Text
              className="font-display text-lg tracking-tight text-foreground"
              style={tabularNums}
            >
              {r.value}
            </Text>
          </View>
        ))}
      </View>
    </Card>
  );
}
