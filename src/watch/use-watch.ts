import type { TFunction } from 'i18next';
import { useEffect, useRef } from 'react';
import { Alert } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';

import type { ApiClient } from '@/api/client';
import { useServerInfo } from '@/api/hooks';
import { useOptionalApi } from '@/api/provider';
import { pairingError } from '@/components/account/use-pairing';
import { dismissToast, toast } from '@/components/ui/toast';
import { formatBytes } from '@/lib/format';
import { openDownloads } from '@/lib/open';
import { useSession } from '@/stores/session';

import { watchLink } from './link';
import { originalQuality } from './original-quality';
import { sendBookToWatch, WatchBusyError, WatchSendError } from './send';
import {
  sendToWatchVisible,
  takesOriginals,
  watchAccountOf,
  type WatchableBook,
  type WatchStatus,
  watchWording,
} from './watch-model';
import { watchCopyOf } from './watch-rows';
import { pairEpoch, startWatchLink, useWatchStore } from './watch-store';

/** The watch as this phone knows it, followed while the app runs. */
export function useWatchStatus(): WatchStatus {
  useEffect(startWatchLink, []);
  return useWatchStore((s) => s.status);
}

/** What a failed send says: the watch's fault, the watch busy with another account's sign-in, or
 * the server's when the token was the problem. */
export function watchErrorText(e: unknown, server: string, t: TFunction): string {
  if (e instanceof WatchBusyError) {
    return t('account.watch.settingUpFor', { user: e.user, server: e.server });
  }
  return e instanceof WatchSendError ? t('account.watch.sendFailed') : pairingError(e, server, t);
}

type SendToWatch = (book: WatchableBook) => void;

/** What Send takes to the watch: the original files (their digest) or the watch copy. */
type WatchQuality = { original?: string };
type OriginalOffer = NonNullable<Awaited<ReturnType<typeof originalQuality>>>;

/** null cancels the send. A slow media lookup can be skipped for the watch copy, including when
 * the phone is offline and the watch can still reach the server. */
async function chooseWatchQuality(
  api: ApiClient,
  libraryId: number,
  book: WatchableBook,
  t: TFunction,
): Promise<WatchQuality | null> {
  const lookup = new AbortController();
  let progress: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const skipped = new Promise<WatchQuality | null>((resolve) => {
    timer = setTimeout(() => {
      progress = toast({
        title: t('library.bookActions.checkWatchQuality'),
        description: book.title,
        duration: null,
        action: { label: t('library.bookActions.watchCopy'), onPress: () => resolve({}) },
        onClose: () => resolve(null),
        closeLabel: t('common.cancel'),
      });
    }, 800);
  });
  const offer = await Promise.race<OriginalOffer | WatchQuality | null>([
    originalQuality(api, libraryId, book.rel_path, watchLink.isAAC, lookup.signal).then(
      (o) => o ?? {},
      () => ({}),
    ),
    skipped,
  ]);
  lookup.abort();
  clearTimeout(timer);
  if (progress !== undefined) dismissToast(progress);
  if (!offer || !('digest' in offer)) return offer;
  return new Promise((resolve) => {
    Alert.alert(
      book.title,
      t('library.bookActions.watchSizes', {
        original: formatBytes(offer.bytes),
        rendition: formatBytes(offer.renditionBytes),
      }),
      [
        { text: t('common.cancel'), style: 'cancel', onPress: () => resolve(null) },
        { text: t('library.bookActions.watchCopy'), isPreferred: true, onPress: () => resolve({}) },
        {
          text: t('library.bookActions.watchOriginal'),
          onPress: () => resolve({ original: offer.digest }),
        },
      ],
    );
  });
}

function useSendToWatchLinked(connectionId: string, libraryId: number): SendToWatch | null {
  const { t } = useTranslation();
  const choosing = useRef(false);
  useEffect(startWatchLink, []);
  // Only what a row needs, so the watch's own news (a book's progress, events waiting) re-renders
  // no book row.
  const link = useWatchStore(
    useShallow((s) => ({ paired: s.status.paired, installed: s.status.installed })),
  );
  const connection = useSession((s) => s.connections.find((c) => c.id === connectionId) ?? null);
  const renditions = useServerInfo(connectionId).data?.renditions;
  const api = useOptionalApi(connectionId);
  if (!api || !connection || !sendToWatchVisible(link, connection.user, renditions)) return null;
  return (book) => {
    if (choosing.current) return;
    const epoch = pairEpoch(connection.id);
    const { state } = useWatchStore.getState().status;
    const canChoose =
      takesOriginals(watchLink.kind, state) &&
      !watchCopyOf(state, watchAccountOf(connection), {
        library_id: libraryId,
        path: book.rel_path,
      }) &&
      (!book.codec || book.codec.toLowerCase() === 'aac');
    void (async () => {
      try {
        let quality: WatchQuality | null = {};
        if (canChoose) {
          // One choice at a time; once it is made (or the check skipped) the row takes taps again.
          choosing.current = true;
          try {
            quality = await chooseWatchQuality(api, libraryId, book, t);
          } finally {
            choosing.current = false;
          }
        }
        if (!quality || pairEpoch(connection.id) !== epoch) return;
        const { signInLeft } = await sendBookToWatch(
          api,
          connection,
          libraryId,
          book,
          quality.original,
        );
        toast({
          title: t('library.bookActions.sentToWatch'),
          description: signInLeft
            ? t(watchWording(watchLink.kind, 'library.bookActions.sentToWatchPair'))
            : book.title,
          action: {
            label: t('library.bookActions.sentToWatchShow'),
            onPress: () => openDownloads(connectionId),
          },
        });
      } catch (e) {
        toast({ title: watchErrorText(e, connection.name, t) });
      }
    })();
  };
}

/** Send to watch for a book of this connection, null where it isn't offered. Every book row
 * asks, so a platform with no watch link costs nothing: the choice is made once, at load. */
export const useSendToWatch: (connectionId: string, libraryId: number) => SendToWatch | null =
  watchLink.supported ? useSendToWatchLinked : () => null;
