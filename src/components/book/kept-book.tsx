import { View } from 'react-native';

import type { Book } from '@/api/types';
import { BookCover } from '@/components/library/book-cover';
import { Text } from '@/components/ui/text';
import { bookTitle } from '@/lib/paths';

/**
 * The last copy of a book this device has, as one of its lists named it (`listedBook`),
 * while the book's server isn't answering (fe#603): its cover, title and author, so a page
 * reloaded then still says which book it is. Its own details wait for the server.
 */
export function KeptBook({
  connectionId,
  book,
  path,
}: {
  connectionId: string;
  book: Pick<Book, 'library_id' | 'title' | 'author' | 'cover_version'>;
  path: string;
}) {
  const title = bookTitle(book.title, path);
  return (
    <View testID="kept-book" className="flex-row items-center gap-4 pt-2">
      <BookCover
        connectionId={connectionId}
        libraryId={book.library_id}
        path={path}
        coverVersion={book.cover_version}
        width={96}
        title={title}
        author={book.author}
      />
      <View className="min-w-0 flex-1 gap-1">
        <Text variant="heading" accessibilityRole="header" numberOfLines={3}>
          {title}
        </Text>
        {book.author ? (
          <Text variant="muted" numberOfLines={2}>
            {book.author}
          </Text>
        ) : null}
      </View>
    </View>
  );
}
