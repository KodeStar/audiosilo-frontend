import { memo, useEffect, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { useServerInfo } from '@/api/hooks';
import { useOptionalApi } from '@/api/provider';
import { resolveAccountCid } from '@/components/account/account-model';
import { BookCover } from '@/components/library/book-cover';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Notice } from '@/components/ui/notice';
import { Text } from '@/components/ui/text';
import { toast } from '@/components/ui/toast';
import { formatCount } from '@/lib/format';
import { useLayout } from '@/lib/layout';
import { pushInShell } from '@/lib/open';
import { accountHref } from '@/lib/paths';
import { useNow } from '@/lib/use-now';
import { cn } from '@/lib/utils';
import { useProfileConnections } from '@/stores/profiles';
import { type Connection, useSession } from '@/stores/session';
import { watchLink } from '@/watch/link';
import { removeFromWatch, sendBookToWatch } from '@/watch/send';
import { useWatchStatus, watchErrorText } from '@/watch/use-watch';
import { forgetRow, ledgerRows, useWatchLedger } from '@/watch/watch-ledger';
import {
  serverServesWatch,
  watchAccountOf,
  type WatchCardStatus,
  watchCardStatus,
  watchSectionVisible,
  watchWording,
} from '@/watch/watch-model';
import {
  rowActions,
  sameBook,
  sameDetail,
  type WatchRow,
  type WatchRowPhase,
  watchRows,
} from '@/watch/watch-rows';
import { useWatchStore } from '@/watch/watch-store';

import { COVER, RowAction, RowFrame, SectionHead, sizeMeta } from './download-rows';
import { useWatchDownloadLink } from './use-watch-download-link';

/** Whose books the section shows: the connection named by a link here (the Send to watch toast, the
 * account card) while the person holds it, else their default one. */
function useSectionConnection(linked: string | undefined): Connection | null {
  const connections = useProfileConnections();
  const defaultId = useSession((s) => s.defaultConnectionId);
  const id = resolveAccountCid(
    undefined,
    linked ?? null,
    connections.map((c) => c.id),
    defaultId,
  );
  return connections.find((c) => c.id === id) ?? null;
}

/**
 * The Downloads page's "On your Apple Watch" (iOS) or "On your watch" (Android, Wear OS), with the
 * app on a paired watch, never for a kid's or a demo's account: what the phone sent, and what the
 * watch says it holds, for one account on this watch. Rules in `src/watch/watch-rows.ts`; on Wear OS
 * nothing is ever `failed` to send (a Data Layer item waits for the watch), and "delivered" means the
 * watch app took it. `onReveal` scrolls the page to it, once per link that
 * brought the listener here.
 */
export function WatchSection({ onReveal }: { onReveal: (y: number) => void }) {
  const { t } = useTranslation();
  const watch = useWatchStatus();
  const visit = useWatchDownloadLink();
  const connection = useSectionConnection(visit?.watch);
  const pairUntil = useWatchStore((s) => (connection ? s.pairUntil[connection.id] : undefined));
  const ledger = useWatchLedger((s) => s.ledger);
  const visible = !!connection && watchSectionVisible(watch, connection.user);
  // Send again only where the server still makes what a watch plays, as Send to watch asks.
  const serves = serverServesWatch(useServerInfo(connection?.id).data?.renditions);
  const sentRows = connection ? ledgerRows(ledger, watch.watchId, watchAccountOf(connection)) : [];
  const timed = pairUntil !== undefined || sentRows.some((r) => r.remove_at !== undefined);
  const now = useNow(timed ? 60_000 : 3_600_000, visible);
  const [removing, setRemoving] = useState<WatchRow | null>(null);
  const [y, setY] = useState<number | null>(null);
  const revealed = useRef<typeof visit>(null);

  useEffect(() => {
    if (!visible || !visit || y === null || revealed.current === visit) return;
    revealed.current = visit;
    onReveal(y);
  }, [visible, visit, y, onReveal]);

  if (!connection || !visible) return null;

  const account = watchAccountOf(connection);
  const rows = watchRows(sentRows, account, watch, now);
  const status = watchCardStatus(watch, connection, pairUntil, now);

  return (
    <View className="gap-3" testID="downloads-watch" onLayout={(e) => setY(e.nativeEvent.layout.y)}>
      <SectionHead
        title={t(watchWording(watchLink.kind, 'downloads.watch.title'))}
        sub={rows.length > 0 ? formatCount(rows.length) : undefined}
      />
      {status === 'signed-in' ? null : <WatchAway status={status} connection={connection} />}
      {rows.length > 0 ? (
        <Card className="overflow-hidden p-0">
          {rows.map((row, i) => (
            <WatchBookRow
              key={`${row.library_id}:${row.path}`}
              row={row}
              connection={connection}
              first={i === 0}
              serves={serves}
              onRemove={setRemoving}
            />
          ))}
        </Card>
      ) : status === 'signed-in' ? (
        <Text variant="muted">{t('downloads.watch.empty')}</Text>
      ) : null}
      <ConfirmDialog
        visible={!!removing}
        title={t('downloads.watch.remove.title')}
        message={removing ? t('downloads.watch.remove.message', { title: removing.title }) : ''}
        confirmLabel={t('downloads.watch.remove.confirm')}
        confirmIcon="trash"
        destructive
        onCancel={() => setRemoving(null)}
        onConfirm={() => {
          // The watch's news may have moved the row while this was open. Gone, it has nothing to
          // remove, and a `remove` left on its way would take the book if it came back.
          const current = removing && rows.find((r) => sameBook(r, removing));
          if (current && rowActions(current.phase).remove) {
            removeFromWatch(connection, current).catch((e: unknown) =>
              toast({ title: watchErrorText(e, connection.name, t) }),
            );
          }
          setRemoving(null);
        }}
      />
    </View>
  );
}

/** Why the list is not the watch's: it is not signed in to this account. Rows sent for this account
 * can still show under it (held on the watch), but never the other account's books. */
function WatchAway({ status, connection }: { status: WatchCardStatus; connection: Connection }) {
  const { t } = useTranslation();
  const server = connection.name;
  const body =
    status === 'other-account'
      ? t('downloads.watch.otherAccount', { server })
      : status === 'sent'
        ? t(watchWording(watchLink.kind, 'account.watch.sent'))
        : status === 'expired'
          ? t('account.watch.expired')
          : t('downloads.watch.signedOut', { server });
  return (
    <View className="gap-2">
      <Notice icon="watch" title={t('downloads.watch.notHere')} body={body} />
      <Button
        variant="outline"
        size="sm"
        className="self-start"
        title={t('downloads.watch.openAccount')}
        onPress={() => pushInShell(accountHref(connection.id))}
      />
    </View>
  );
}

/** Phases worth a second look, in the page's own warning and destructive colours. */
const PHASE_TONE: Partial<Record<WatchRowPhase, string>> = {
  failed: 'text-destructive',
  'send-failed': 'text-destructive',
  'remove-failed': 'text-destructive',
  stale: 'text-warning',
  'remove-unconfirmed': 'text-warning',
  'remove-refused': 'text-warning',
};

/** What a row says of where it stands: its phase, with how far it has come when the watch told it
 * (fe#241: "n of m files ready" while the server prepares, the percent while it downloads). The
 * watch fetches from the server by itself, so a download is "to your watch", never "sending". */
function phaseText(t: TFunction, row: WatchRow): string {
  if (row.detail?.kind === 'files') {
    return t('downloads.watch.phase.preparingFiles', {
      ready: row.detail.ready,
      count: row.detail.total,
    });
  }
  if (row.detail?.kind === 'percent') {
    return t('downloads.watch.phase.downloadingPercent', { percent: row.detail.percent });
  }
  return t(watchWording(watchLink.kind, `downloads.watch.phase.${row.phase}` as const));
}

/** The watch's news builds every row anew (a count of events waiting, a minute going by), so a row
 * that says the same stays as it is. `onRemove` is the section's state setter, always the same. */
const WatchBookRow = memo(
  function WatchBookRow({
    row,
    connection,
    first,
    serves,
    onRemove,
  }: {
    row: WatchRow;
    connection: Connection;
    first: boolean;
    /** The server makes what a watch plays (`serverServesWatch`): Send again is offered. */
    serves: boolean;
    onRemove: (row: WatchRow) => void;
  }) {
    const { t } = useTranslation();
    const server = connection.name;
    const phone = useLayout() === 'phone';
    const api = useOptionalApi(connection.id);
    const actions = rowActions(row.phase);
    const offerAgain = actions.sendAgain && !!api && serves;
    const sendAgain = () => {
      if (!api) return;
      sendBookToWatch(api, connection, row.library_id, {
        rel_path: row.path,
        title: row.title,
        author: row.author ?? '',
      }).catch((e: unknown) => toast({ title: watchErrorText(e, server, t) }));
    };
    const forget = () => {
      const account = watchAccountOf(connection);
      const { watchId } = useWatchStore.getState().status;
      if (watchId) forgetRow(watchId, account, row);
    };
    return (
      <RowFrame
        first={first}
        cover={
          <BookCover
            connectionId={connection.id}
            libraryId={row.library_id}
            path={row.path}
            width={COVER}
            title={row.title}
          />
        }
        title={row.title}
        meta={sizeMeta(t, server, row.phase === 'ready' ? (row.bytes ?? 0) : 0, false)}
        status={
          <>
            <Text variant="caption" className={cn(PHASE_TONE[row.phase])}>
              {phaseText(t, row)}
            </Text>
            {row.waiting ? (
              <Text variant="caption">
                {t(
                  row.waiting === 'wifi'
                    ? 'downloads.row.waitingWifi'
                    : `downloads.watch.waiting.${row.waiting}`,
                )}
              </Text>
            ) : row.detail?.kind === 'files' && row.detail.ready === 0 ? (
              <Text variant="caption">{t('downloads.watch.preparingQueueHint')}</Text>
            ) : null}
          </>
        }
        actions={
          <>
            {offerAgain ? (
              <RowAction
                variant="outline"
                icon="rotate"
                withIcon
                iconOnly={phone}
                title={t('downloads.watch.sendAgain')}
                accessibilityLabel={t('downloads.watch.sendAgainLabel', { title: row.title })}
                onPress={sendAgain}
              />
            ) : null}
            {actions.remove ? (
              <RowAction
                variant="ghost"
                icon="trash"
                iconOnly={phone || offerAgain}
                title={t('downloads.watch.remove.confirm')}
                accessibilityLabel={t('downloads.watch.removeLabel', { title: row.title })}
                onPress={() => onRemove(row)}
              />
            ) : null}
            {actions.dismiss ? (
              <RowAction
                variant="ghost"
                icon="close"
                iconOnly={phone}
                title={t('downloads.watch.dismiss')}
                accessibilityLabel={t('downloads.watch.dismissLabel', { title: row.title })}
                onPress={forget}
              />
            ) : null}
          </>
        }
      />
    );
  },
  (a, b) =>
    a.first === b.first &&
    a.serves === b.serves &&
    a.connection === b.connection &&
    a.row.library_id === b.row.library_id &&
    a.row.path === b.row.path &&
    a.row.title === b.row.title &&
    a.row.author === b.row.author &&
    a.row.bytes === b.row.bytes &&
    a.row.phase === b.row.phase &&
    sameDetail(a.row.detail, b.row.detail) &&
    a.row.waiting === b.row.waiting,
);
