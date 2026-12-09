import type { TriggerRef } from '@rn-primitives/dropdown-menu';
import { Fragment, type ReactElement, type Ref, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Platform, Pressable } from 'react-native';

import {
  CapabilityError,
  useBook,
  useCapability,
  useEditProgress,
  useIsPodcastLibrary,
  useMarkFinished,
  qk,
} from '@/api/hooks';
import type { Book, PodcastFetchStatus, Progress } from '@/api/types';
import { useCachedQueryData } from '@/api/use-cached-query-data';
import { RemoveDownloadConfirm } from '@/components/downloads/remove-download-confirm';
import { usePlayBook } from '@/components/player/use-play-book';
import { episodeRowState, offersEpisodeDownload } from '@/components/podcasts/podcast-model';
import { usePendingEpisodeFetch } from '@/components/podcasts/use-pending-episode-fetch';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  afterOverlayCloses,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Icon, type IconName } from '@/components/ui/icon';
import { FOCUS_RING_CLASS, Text } from '@/components/ui/text';
import { dismissToast, toast } from '@/components/ui/toast';
import { playFailedToast } from '@/components/player/play-failed';
import { useDownloadControls } from '@/downloads/use-download-controls';
import type { PendingEpisodeFetch } from '@/playback/episode-fetch';
import type { PlacedProgress } from '@/playback/progress-sync';
import {
  finishTakesEvent,
  leaveFinishedBook,
  reloadLeftBook,
  undoFinish,
  type UndoRef,
} from '@/playback/finish-route';
import { failureTitle } from '@/lib/failure-title';
import { useLayout } from '@/lib/layout';
import { useOpen } from '@/lib/open';
import { useLatestRef } from '@/lib/use-latest';
import { cn } from '@/lib/utils';
import { useThemeColors } from '@/theme/use-theme-colors';
import { useSendToWatch } from '@/watch/use-watch';

import { AddToCollectionDialog } from '../collections/collection-dialogs';
import { useQueueActions } from '../use-queue-actions';
import { bookStatus, unfinishedPosition } from './books-view';

/** The keys of `useBookActions`' own items (a screen's `extra` brings its own, as a
 * module's `bookActions` do through the book page's `extra`). Closed on purpose: it stays so
 * until a module needs one of its own here (Bridge Phase 2d). */
export type BookActionKey =
  'play' | 'queue' | 'collect' | 'download' | 'watch' | 'finish' | 'series';

/** One entry of a book's actions menu. `group` starts a new section (a separator). */
export type BookAction<K extends string = string> = {
  key: K;
  icon: IconName;
  label: string;
  onPress: () => void;
  destructive?: boolean;
  group?: boolean;
};

/** A quick change only shows its result. */
const PENDING_TOAST_MS = 600;

function pendingBookAction(title: string, description: string) {
  let id: number | undefined;
  const timer = setTimeout(() => {
    id = toast({ title, description, duration: null });
  }, PENDING_TOAST_MS);
  return () => {
    clearTimeout(timer);
    if (id !== undefined) dismissToast(id);
  };
}

/** The download item by the book's download state. */
const DOWNLOAD_ACTION = {
  remove: { icon: 'trash', label: 'library.bookActions.removeDownload' },
  cancel: { icon: 'circle-stop', label: 'library.bookActions.cancelDownload' },
  start: { icon: 'download', label: 'library.bookActions.download' },
} as const satisfies Record<string, { icon: IconName; label: string }>;

type Target = { connectionId: string; libraryId: number; book: Book; progress?: PlacedProgress };

/** The place a Mark as finished replaces as far as the page knows: the further of its
 * progress and the server's own row beside it (`PlacedProgress.server`, there when the page
 * shows this device's newer record), unfinished ones only. Its Undo never goes behind it:
 * another device's further place, stamped before this device's, is the server's all the
 * same. */
function heldPlace(progress: PlacedProgress | undefined): number | undefined {
  const places = [progress, progress?.server]
    .filter((p): p is Progress => !!p && !p.finished)
    .map((p) => p.position);
  return places.length > 0 ? Math.max(...places) : undefined;
}

/** The dialogs an action opens, which the menu's owner renders. */
export type BookActionDialogs = { openCollect: () => void; confirmRemove: () => void };

/** Whether this browser's verdict on `book` is unknown: on web, a list-shape book (`/books`,
 * `/fs`, shelves, tiles) carries no `direct_playable`, so it may be one that only plays
 * transcoded here and cannot be downloaded. Its full item says. */
function playabilityUnknown(book: Book): boolean {
  return Platform.OS === 'web' && book.direct_playable === undefined;
}

/** The menu's download item for `book` (`known`: its full item when it was looked up, else
 * the book as given, null while a lookup it waits for is on its way). A book: always. An
 * item of a podcast library: only once it is known to be an episode (a list shape carries no
 * `episode`; a show's folder is never one), and by the episode page's rule
 * (`offersEpisodeDownload`: not while it is not available, from `podcastFetch`, its fetch
 * status and the player's `pending` fetch of it). */
function offersDownload(
  known: Book | null,
  podcastLibrary: boolean,
  podcastFetch: boolean | undefined,
  pending: PendingEpisodeFetch | null,
): boolean {
  if (!known) return false;
  if (!known.episode) return !podcastLibrary;
  return offersEpisodeDownload(
    known.episode,
    episodeRowState(known.episode, pending, podcastFetch),
  );
}

/**
 * What can be done to a book from a list, each only where its server and this platform
 * allow it (a capability still unknown hides its item): Play or Resume, Add to / Remove
 * from Up next, Add to collection..., Download for offline / Remove download (a podcast
 * episode too, fe#166: `offersDownload`), Send to watch (iOS, a paired watch with the app,
 * `useSendToWatch`; never an episode), Mark as finished / not finished, More
 * in this series. `openCollect` opens the Add to
 * collection dialog and `confirmRemove` the remove-download confirm, both rendered by
 * the caller (`BookActionsMenu`): removing a download asks first, as everywhere.
 *
 * On web a list-shape `book` is looked up in full once `opened` (the menu was shown; not
 * per row of a list), and Download waits for it: offered only when the browser plays
 * the book directly, so the menu never offers a download that would be refused. So is an
 * item of a podcast library given without its `episode` (a tile's list shape), everywhere.
 * An episode's live fetch status is followed only while the menu is `open` (default:
 * `opened`), so a row never keeps a listener once its menu closed.
 */
export function useBookActions(
  { connectionId, libraryId, book, progress }: Target,
  { openCollect, confirmRemove }: BookActionDialogs,
  opened = false,
  open = opened,
): BookAction<BookActionKey>[] {
  const { t } = useTranslation();
  const path = book.rel_path;
  const play = usePlayBook();
  const { openSeries } = useOpen();
  const queue = useQueueActions(connectionId);
  const collections = useCapability('collections', connectionId) === true;
  const progressEdit = useCapability('progress_edit', connectionId);
  const edit = useEditProgress(connectionId);
  const markFinished = useMarkFinished(connectionId);
  // An item of a podcast library: by the item's `episode`, or for a list-shape book, by its
  // library's kind (never sent to a watch; downloaded once known to be an episode).
  const podcastLibrary = useIsPodcastLibrary(libraryId, connectionId);
  const podcastFetch = useCapability('podcast_fetch', connectionId);
  // The player's fetch of this item, when it is the one on its way (what the episode page reads).
  const pending = usePendingEpisodeFetch(connectionId, libraryId, path);
  const unknown = playabilityUnknown(book) || (podcastLibrary && !book.episode);
  // An empty path keeps the lookup off until it is wanted.
  const full = useBook(libraryId, unknown && opened ? path : '', connectionId);
  const known = unknown ? full.data : book;
  // A list row's `episode.fetch` is as old as the list; the episode page, the player's fetch
  // and a download's wait keep the live status in the cache. Followed there while the menu is
  // open (no observer per row, none left once it closed, never asked from here), so the menu
  // offers what the page does (fe#280).
  const live = useCachedQueryData<PodcastFetchStatus>(
    open &&
      !!known?.episode &&
      !known.episode.downloaded &&
      qk.podcastFetch(connectionId, libraryId, path),
  );
  const current =
    live && known?.episode ? { ...known, episode: { ...known.episode, fetch: live } } : known;
  const download = useDownloadControls(libraryId, path, known ?? book, undefined, connectionId);
  const episode = podcastLibrary || !!(known ?? book).episode;
  const status = bookStatus(progress);
  const sendToWatch = useSendToWatch(connectionId, libraryId);

  // A busy server says so (`failureTitle`): reached, to try again shortly.
  const failed = (e: unknown) => {
    if (e instanceof CapabilityError) return;
    toast({ title: failureTitle(e, t('library.bookActions.failed')) });
  };

  const ref = { connectionId, libraryId, path };
  // The progress of the latest render: a Retry of Mark as not finished, pressed later, takes
  // its place from the progress read since, not the one the failed tap saw (another device
  // may have moved the book).
  const latestProgress = useLatestRef(progress);

  // Mark the book finished by the route its server takes; resolves to whether it was. A
  // server that takes listening events: a `finish` event, offline too (fe#208), in the outbox
  // behind the close of the span the book was left with. Never a progress edit there: sent
  // over HTTP beside the outbox, it reached the server before that span did. An older server
  // with progress edits: the edit (no span waits there, and Undo is an edit too); one without:
  // the offline-aware save at the book's end.
  const recordFinished = async (): Promise<Pick<UndoRef, 'before'> | null> => {
    const viaEdit = progressEdit === true && !finishTakesEvent(connectionId);
    const recording = viaEdit
      ? edit.mutateAsync({ libraryId, path, edit: { finished: true } }).then(() => ({}))
      : markFinished.mutateAsync({
          libraryId,
          path,
          position: book.duration,
          duration: book.duration,
        });
    return recording
      .then((record) => record ?? {})
      .catch((error: unknown) => {
        failed(error);
        return null;
      });
  };

  // Not finished, at `position` (the Undo of Mark as finished, and Mark as not finished);
  // resolves to whether it was. A finish event still waiting in the outbox is taken back
  // before the edit (fe#208): sent after it, it finished the book again. One the server may
  // hold while it looks down can't be undone (fe#258): the book stays finished, and a toast
  // titled `unreachable` offers `retry`. `atPosition` for Mark as not finished: this device's
  // record goes to `position`, not to the one before a finish marked earlier.
  const unfinish = async (
    place: Pick<UndoRef, 'position' | 'before' | 'atPosition'>,
    unreachable: string,
    retry: () => void,
  ): Promise<boolean> => {
    const settled = pendingBookAction(t('library.bookActions.markingUnfinished'), book.title);
    const outcome = await undoFinish({ ...ref, ...place }, () =>
      edit.mutateAsync({ libraryId, path, edit: { finished: false, position: place.position } }),
    )
      .finally(settled)
      .catch((e: unknown) => {
        failed(e);
        return null;
      });
    if (outcome === 'unreachable') {
      toast({
        title: unreachable,
        description: book.title,
        action: { label: t('common.retry'), onPress: retry },
      });
    }
    return outcome === 'undone';
  };

  // Finished again (the Undo of Mark as not finished), the loaded book (or one starting)
  // stopped and unloaded first, its place saved (fe#258); a finish that failed loads it
  // again where it was (FE-1): left unloaded, the failure stopped the listening for nothing.
  const finishAgain = async () => {
    await leaveFinishedBook(ref);
    if (!(await recordFinished())) await reloadLeftBook(ref);
  };

  const onFinish = async () => {
    // A finish that waits on its server says so (FE-1): the menu has closed, and nothing
    // else shows the request. Only when it is slow, so a quick one shows one toast.
    const settled = pendingBookAction(t('library.bookActions.markingFinished'), book.title);
    // The loaded book stops first, its place saved before the finish (fe#258). That place is
    // the one Undo goes back to: the page's progress was read before that listening, and with
    // the book unloaded no later save moves an Undo there. A save skipped (another tab played
    // since, a guarded resume) still names the place the store held, never behind the one
    // the server held (`heldPlace`). That place alone for a book that was not loaded.
    const held = heldPlace(progress);
    const { left, recorded } = await leaveFinishedBook({ ...ref, held })
      .then(async (left) => ({ left, recorded: await recordFinished() }))
      .finally(settled);
    if (!recorded) {
      await reloadLeftBook(ref);
      return;
    }
    const place = { position: left ?? held ?? 0, before: recorded.before };
    const undo = () => void unfinish(place, t('library.bookActions.undoUnreachable'), undo);
    toast({
      title: t('library.bookActions.markedFinished'),
      description: book.title,
      action: progressEdit === true ? { label: t('queue.undo'), onPress: undo } : undefined,
    });
  };

  const onUnfinish = async () => {
    const position = unfinishedPosition(latestProgress.current, book.duration);
    const unreachable = t('library.bookActions.unfinishUnreachable');
    if (!(await unfinish({ position, atPosition: true }, unreachable, () => void onUnfinish())))
      return;
    toast({
      title: t('library.bookActions.markedUnfinished'),
      description: book.title,
      // Finished again: a book started since stops first, as on Mark as finished (FE-1).
      action: { label: t('queue.undo'), onPress: () => void finishAgain() },
    });
  };

  const out: BookAction<BookActionKey>[] = [
    {
      key: 'play',
      icon: 'play',
      label: t(status === 'progress' ? 'library.bookActions.resume' : 'library.bookActions.play'),
      onPress: () =>
        void play({ connectionId, libraryId, path }, { viaBookPage: true }).catch((err) =>
          playFailedToast(err),
        ),
    },
  ];
  if (queue.supported) {
    const queued = queue.isQueued(libraryId, path);
    out.push({
      key: 'queue',
      icon: 'queue',
      label: t(queued ? 'queue.removeLabel' : 'queue.addLabel'),
      onPress: () => void (queued ? queue.unqueue(libraryId, path) : queue.queue(libraryId, path)),
    });
  }
  if (collections) {
    out.push({
      key: 'collect',
      icon: 'layers',
      label: t('library.bookActions.collect'),
      onPress: openCollect,
    });
  }
  const s = download.status;
  // A download already there stays manageable; a new one waits for the verdict. Nothing
  // until the web's offline check has settled (fe#600, as `DownloadControl`): offered
  // before it, a Download in a browser that can't keep one said "Downloading" for nothing.
  if (
    download.supported &&
    download.checked &&
    (offersDownload(current ?? null, podcastLibrary, podcastFetch, pending) ||
      (s !== undefined && s !== 'error'))
  ) {
    const state =
      s === 'downloaded' ? 'remove' : s === 'downloading' || s === 'queued' ? 'cancel' : 'start';
    const run = {
      remove: confirmRemove,
      cancel: download.cancel,
      start: () => {
        download.start();
        toast({ title: t('library.bookActions.downloading'), description: book.title });
      },
    }[state];
    out.push({
      key: 'download',
      ...DOWNLOAD_ACTION[state],
      label: t(DOWNLOAD_ACTION[state].label),
      onPress: run,
    });
  }
  if (sendToWatch && !episode) {
    out.push({
      key: 'watch',
      icon: 'watch',
      label: t('library.bookActions.sendToWatch'),
      onPress: () => sendToWatch(book),
    });
  }
  if (status === 'finished') {
    if (progressEdit === true) {
      out.push({
        key: 'finish',
        icon: 'rotate',
        label: t('library.bookActions.markUnfinished'),
        onPress: () => void onUnfinish(),
        group: true,
      });
    }
  } else if (progressEdit !== undefined) {
    out.push({
      key: 'finish',
      icon: 'circle-check',
      label: t('library.bookActions.markFinished'),
      onPress: () => void onFinish(),
      group: true,
    });
  }
  if (book.series) {
    out.push({
      key: 'series',
      icon: 'library',
      label: t('library.bookActions.moreInSeries'),
      onPress: () => openSeries(connectionId, libraryId, { name: book.series }),
      group: !out.some((a) => a.group),
    });
  }
  return out;
}

/**
 * A book's actions (`useBookActions`, plus any `extra` the screen adds - a collection's
 * Move up / Remove), presented for the form factor: a dropdown menu on `trigger` on
 * tablet and desktop, the same items in a bottom sheet on a phone (`sheetOpen`). It
 * also renders the dialogs the actions open (Add to collection, the remove-download
 * confirm). `BookActionsButton` gives it a visible "..." trigger; a cover tile a hidden
 * anchor it opens through `triggerRef` (`TileActions`). `omit` leaves out items by key
 * (the book page, whose own buttons already play, queue, collect and download). With
 * nothing left to offer it renders nothing, its trigger included.
 */
export function BookActionsMenu({
  connectionId,
  libraryId,
  book,
  progress,
  extra = [],
  omit = [],
  trigger,
  triggerRef,
  sheetOpen,
  onSheetOpenChange,
  onCloseAutoFocus,
}: Target & {
  extra?: BookAction[];
  omit?: readonly BookActionKey[];
  trigger: ReactElement;
  triggerRef?: Ref<TriggerRef>;
  sheetOpen: boolean;
  onSheetOpenChange: (open: boolean) => void;
  /** Web: where focus goes when the menu closes (default: back to the trigger). */
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const { t } = useTranslation();
  const themed = useThemeColors();
  const phone = useLayout() === 'phone';
  const [collect, setCollect] = useState(false);
  const [removing, setRemoving] = useState(false);
  // Shown once (the sheet, or the menu): what the actions look up waits for it. Open now:
  // what they follow live (`useBookActions`).
  const [opened, setOpened] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  if (sheetOpen && !opened) setOpened(true);
  const actions = [
    ...useBookActions(
      { connectionId, libraryId, book, progress },
      { openCollect: () => setCollect(true), confirmRemove: () => setRemoving(true) },
      opened,
      phone ? sheetOpen : menuOpen,
    ).filter((a) => !omit.includes(a.key)),
    ...extra,
  ];
  if (actions.length === 0) return null;
  return (
    <>
      {phone ? (
        trigger
      ) : (
        <DropdownMenu
          onOpenChange={(open) => {
            setMenuOpen(open);
            if (open) setOpened(true);
          }}
        >
          <DropdownMenuTrigger ref={triggerRef} asChild>
            {trigger}
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" onCloseAutoFocus={onCloseAutoFocus}>
            {actions.map((a, i) => (
              <Fragment key={a.key}>
                {a.group && i > 0 ? <DropdownMenuSeparator /> : null}
                <DropdownMenuItem
                  icon={a.icon}
                  variant={a.destructive ? 'destructive' : 'default'}
                  onPress={a.onPress}
                >
                  <Text>{a.label}</Text>
                </DropdownMenuItem>
              </Fragment>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {phone ? (
        <Dialog open={sheetOpen} onOpenChange={onSheetOpenChange}>
          <DialogContent className="gap-2 px-3">
            <DialogHeader className="px-3 pb-1 pr-12">
              <DialogTitle numberOfLines={2}>{book.title}</DialogTitle>
            </DialogHeader>
            {actions.map((a) => (
              <Pressable
                key={a.key}
                accessibilityRole="button"
                onPress={() => {
                  onSheetOpenChange(false);
                  // The sheet is a dialog too: an action's own dialog opens once it closed.
                  afterOverlayCloses(a.onPress);
                }}
                className={cn(
                  'min-h-[48px] flex-row items-center gap-3 rounded-xl px-3 active:bg-accent',
                  a.group && 'mt-2',
                  Platform.select({
                    web: FOCUS_RING_CLASS,
                  }),
                )}
              >
                <Icon
                  name={a.icon}
                  size={18}
                  color={a.destructive ? themed.destructive : themed.mutedForeground}
                />
                <Text
                  className={cn(
                    'font-sans-medium text-[15px] web:text-[0.9375rem]',
                    a.destructive && 'text-destructive',
                  )}
                >
                  {a.label}
                </Text>
              </Pressable>
            ))}
          </DialogContent>
        </Dialog>
      ) : null}
      {collect ? (
        <AddToCollectionDialog
          open={collect}
          onOpenChange={setCollect}
          connectionId={connectionId}
          libraryId={libraryId}
          path={book.rel_path}
          title={book.title}
        />
      ) : null}
      <RemoveDownloadConfirm
        target={
          removing ? { connectionId, libraryId, path: book.rel_path, title: book.title } : null
        }
        onClose={() => setRemoving(false)}
        onRemoved={() =>
          toast({ title: t('library.bookActions.downloadRemoved'), description: book.title })
        }
      />
    </>
  );
}

/**
 * A book's "..." button and its actions (`BookActionsMenu`, `omit` leaving items out).
 * Sits beside (never inside) the row's own press target.
 */
export function BookActionsButton({
  extra,
  omit,
  ...target
}: Target & { extra?: BookAction[]; omit?: readonly BookActionKey[] }) {
  const { t } = useTranslation();
  const phone = useLayout() === 'phone';
  const [sheet, setSheet] = useState(false);
  return (
    <BookActionsMenu
      {...target}
      extra={extra}
      omit={omit}
      sheetOpen={sheet}
      onSheetOpenChange={setSheet}
      trigger={
        <Button
          variant="ghost"
          size="icon"
          icon="ellipsis"
          accessibilityLabel={t('library.bookActions.more', { title: target.book.title })}
          onPress={phone ? () => setSheet(true) : undefined}
        />
      }
    />
  );
}
