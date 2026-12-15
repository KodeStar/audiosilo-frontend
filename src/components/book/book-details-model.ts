import type { TFunction } from 'i18next';

import type {
  Book,
  BookFile,
  BookMetaRecording,
  BookMetaWork,
  ChaptersResponse,
} from '@/api/types';
import { getLocale } from '@/i18n/locale';
import { bitrateKbps, formatReleaseDate } from '@/lib/format';
import { bookLabels, LABEL_KINDS, type LabelKind } from '@/lib/labels';
import { httpUrl, urlEndpoint } from '@/lib/url-host';
import { codecLabel } from '@/playback/transcode';
import { isNarrationEbook } from '@/reader/can-read';

import { fileName } from './book-page-model';

/**
 * The Details tab's rules (the prototype's `DetailsPanel`): how this device plays the
 * book, its files with codec, bitrate and length, and where it lives; and the aside's
 * About card. Pure.
 */

/** Files listed before the rest fold into "and N more files". */
export const FILES_SHOWN = 6;

export type FileRow = {
  key: string;
  /** The file's path inside the book's folder (a disc folder stays). */
  name: string;
  codec: string;
  /** Average kilobits a second (`bitrateKbps`), or null when not derivable. */
  kbps: number | null;
  /** Seconds (0 when unknown). */
  duration: number;
};

/**
 * The book's files: the chapters response's (the full list), else the item's, else the
 * book itself as one file (a single-file book, or a book whose files aren't known yet).
 * The codec is the book's: the server probes one per book.
 */
export function fileRows(
  book: Pick<Book, 'rel_path' | 'size' | 'duration' | 'codec' | 'files'>,
  chapterData?: Pick<ChaptersResponse, 'files' | 'codec'>,
): FileRow[] {
  const codec = codecLabel(chapterData?.codec || book.codec);
  const files: Pick<BookFile, 'rel_path' | 'size' | 'duration'>[] = chapterData?.files?.length
    ? chapterData.files
    : book.files?.length
      ? book.files
      : [{ rel_path: book.rel_path, size: book.size, duration: book.duration }];
  return files.map((f) => ({
    key: f.rel_path,
    name: fileName(f.rel_path, book.rel_path),
    codec,
    kbps: bitrateKbps(f.size, f.duration),
    duration: Math.max(0, f.duration || 0),
  }));
}

/** The rows to show: the first `FILES_SHOWN` (all once `expanded`), and how many are
 * folded away. */
export function visibleFiles<T>(rows: readonly T[], expanded: boolean) {
  if (expanded || rows.length <= FILES_SHOWN) return { shown: rows, hidden: 0 };
  return { shown: rows.slice(0, FILES_SHOWN), hidden: rows.length - FILES_SHOWN };
}

/**
 * How this device plays the book: from a download on this device (the original files),
 * converted by the server for this browser (web only, exactly playback's rule:
 * `useNeedsWebTranscode`), or the original file streamed as it is. Native always plays
 * the original.
 */
export type PlaybackMode = 'local' | 'converted' | 'direct';

export function playbackMode(input: { downloaded: boolean; transcoded: boolean }): PlaybackMode {
  if (input.downloaded) return 'local';
  return input.transcoded ? 'converted' : 'direct';
}

/** A book's genres or tags as the About card shows them: the names, one per label. */
export type LabelGroup = { kind: LabelKind; names: string[] };

/** Where the About card's text came from (`aboutContent`), in the order it is picked: the
 * community's description (CC BY-SA, which needs the attribution beside it), the book's
 * own or its work's core description, the description a Bridge generated on this server
 * (Bridge Phase 1c: the "Generated on this server" chip, never the community's credit),
 * else the sentence naming who wrote and reads the book. */
export type AboutSource = 'community' | 'own' | 'generated' | 'fallback';

/** What the About card says (`aboutContent`). */
export type AboutContent = {
  /** Never empty: an undescribed book still reads complete. */
  text: string;
  /** Where `text` came from. */
  source: AboutSource;
  /** The production facts the community or the server knows, in words. */
  details: { label: string; value: string }[];
  /** The book's genres, then its tags, each kind only when it has some (an older
   * server sends neither). */
  labels: LabelGroup[];
};

/**
 * A language as the sources give it, in words: a code ("en", "eng", "pt-BR") named in
 * the app's language where the platform can (`Intl.DisplayNames`, which Hermes may
 * lack), else the value as it is (a name, "English", or a code there is no name for).
 */
export function languageName(value: string, locale: string = getLocale()): string {
  const v = value.trim();
  const Names = (Intl as { DisplayNames?: typeof Intl.DisplayNames }).DisplayNames;
  if (!Names || !/^[a-z]{2,3}([-_][a-z0-9]{2,8})*$/i.test(v)) return v;
  try {
    const name = new Names([locale], { type: 'language' }).of(v.replace(/_/g, '-'));
    return name && name.toLowerCase() !== v.toLowerCase()
      ? name.charAt(0).toLocaleUpperCase(locale) + name.slice(1)
      : v;
  } catch {
    return v;
  }
}

/** The book's genres and tags for its chips, as the server sends them (already clean:
 * each label once, no blanks), each kind only when it has some. */
export function labelGroups(book: Pick<Book, 'genres' | 'tags'>): LabelGroup[] {
  return LABEL_KINDS.map((kind) => ({ kind, names: bookLabels(book, kind) })).filter(
    (g) => g.names.length > 0,
  );
}

/** The book's publisher: the server's own, else the community recording's (the About
 * card and the hero's facts). */
export function bookPublisher(
  book: Pick<Book, 'publisher'>,
  recording: Pick<BookMetaRecording, 'publisher'> | undefined,
): string | undefined {
  return book.publisher?.trim() || recording?.publisher;
}

/** When the book was released: the community recording's date (this audiobook's own
 * release), else the server's `published`, which a match fills with the year the work was
 * first published (the About card and the credits, one order). */
export function bookReleased(
  book: Pick<Book, 'published'>,
  recording: Pick<BookMetaRecording, 'release_date'> | undefined,
): string | undefined {
  return recording?.release_date || book.published || undefined;
}

/** The About text of a book nothing describes: who wrote it and who reads it, so it
 * still reads complete. */
function undescribed(book: Pick<Book, 'title' | 'author' | 'narrator'>, t: TFunction): string {
  if (book.author && book.narrator)
    return t('book.about.fallbackBoth', {
      title: book.title,
      author: book.author,
      narrator: book.narrator,
    });
  if (book.author)
    return t('book.about.fallbackAuthor', { title: book.title, author: book.author });
  return t('book.about.none');
}

/**
 * The About card's content: the community's description, else the server's own (the
 * admin-edited value), else the work's core description, else the description a Bridge
 * generated on this server, else a sentence naming who wrote and reads the book (the
 * order is `AboutSource`'s, picked once); then the production facts (publisher, release,
 * first published, language, abridged), each only when known, the server's own value
 * before the community's, and an ebook a Bridge wrote from the narration (Phase 3d: a real
 * one gets no row, Read already says it); then the book's genres and tags. Every
 * work-level field is read from `work` (the `bookMetaWork` value: the matched work, or an
 * unmatched book's generated one); `recording`, the match's, gives the rest.
 */
export function aboutContent(
  book: Pick<
    Book,
    | 'title'
    | 'author'
    | 'narrator'
    | 'description'
    | 'published'
    | 'publisher'
    | 'language'
    | 'abridged'
    | 'genres'
    | 'tags'
    | 'ebook'
  >,
  work:
    | Pick<
        BookMetaWork,
        | 'community_description'
        | 'description'
        | 'first_published'
        | 'generated'
        | 'generated_description'
      >
    | undefined,
  recording: Pick<BookMetaRecording, 'release_date' | 'publisher' | 'abridged'> | undefined,
  t: TFunction,
): AboutContent {
  const shared = work?.community_description?.text?.trim();
  const own = book.description?.trim() || work?.description?.trim();
  const generated = work?.generated?.description
    ? work.generated_description?.text?.trim()
    : undefined;
  const [source, text]: [AboutSource, string] = shared
    ? ['community', shared]
    : own
      ? ['own', own]
      : generated
        ? ['generated', generated]
        : ['fallback', undescribed(book, t)];
  const details: AboutContent['details'] = [];
  const publisher = bookPublisher(book, recording);
  if (publisher) details.push({ label: t('book.meta.publisher'), value: publisher });
  // Dates read the listener's way (`formatReleaseDate`: "26 Jun 2012" in en-GB), at the
  // precision given; a value that is no date shows as it came.
  const released = bookReleased(book, recording);
  if (released)
    details.push({ label: t('book.meta.released'), value: formatReleaseDate(released) });
  // The same date twice says nothing more (fe#291): one row, "Released".
  if (work?.first_published && work.first_published !== released)
    details.push({
      label: t('book.meta.firstPublished'),
      value: formatReleaseDate(work.first_published),
    });
  const language = book.language?.trim();
  if (language) details.push({ label: t('book.meta.language'), value: languageName(language) });
  // Absent is unknown, never "No": only a value someone gave says either way. The
  // community only ever claims true (its false is also "not recorded"), as the server
  // reads it.
  const abridged =
    typeof book.abridged === 'boolean'
      ? book.abridged
      : recording?.abridged === true
        ? true
        : undefined;
  if (typeof abridged === 'boolean')
    details.push({
      label: t('book.meta.abridged'),
      value: abridged ? t('book.about.yes') : t('book.about.no'),
    });
  if (isNarrationEbook(book.ebook))
    details.push({ label: t('book.meta.ebook'), value: t('book.meta.ebookNarration') });
  return {
    text,
    source,
    details,
    labels: labelGroups(book),
  };
}

/** The hosts a LibriVox link may go to: LibriVox's own pages and the Internet Archive,
 * which holds its files (each with its subdomains). */
const LIBRIVOX_HOSTS = ['librivox.org', 'archive.org'];

/**
 * Where the About card's "Also free on LibriVox" goes (LibriVox L5): the matched
 * recording's LibriVox page, only when it is an absolute http(s) URL (`httpUrl`: its scheme
 * goes out lower-cased, which the in-app browser on iOS needs) on LibriVox's or the
 * Internet Archive's host, with no user before the host (fe#291: the link is labelled
 * LibriVox, so it must go there). The server already drops any other, so this is the second
 * check, kept because the link leaves the app. `undefined` hides the link (no LibriVox
 * release, or an older server). The envelope carries one recording, the book's own match
 * (the server falls back to the work's first when the lookup names none), so there is no
 * list here to pick from.
 */
export function librivoxUrl(
  recording: Pick<BookMetaRecording, 'librivox'> | undefined,
): string | undefined {
  const url = httpUrl(recording?.librivox?.url ?? '');
  const at = url ? urlEndpoint(url) : null;
  if (!url || !at || at.userinfo) return undefined;
  return LIBRIVOX_HOSTS.some((h) => at.host === h || at.host.endsWith(`.${h}`)) ? url : undefined;
}
