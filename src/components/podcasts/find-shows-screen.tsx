import { router } from 'expo-router';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { useCapability, useLibrariesOf, useServerInfo } from '@/api/hooks';
import { refusedServer } from '@/api/server-read-error';
import { OfflineState } from '@/components/layout/offline-state';
import { ServerRefusal } from '@/components/layout/server-refusal-state';
import { useCid } from '@/api/provider';
import { pageGutter } from '@/components/library/cover-layout';
import { ContentScope } from '@/components/layout/content-scope';
import { useMiniPlayerInset } from '@/components/player/mini-player';
import { TabPageScroll } from '@/components/shell/tab-page-scroll';
import { EmptyState } from '@/components/ui/empty-state';
import { RowSkeletonList } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { SegmentedControl } from '@/components/ui/toggle-group';
import { useDialogRead } from '@/lib/offline-state';
import { useLayout } from '@/lib/layout';
import { type FindShowsSection, parseFindShowsParams } from '@/lib/paths';
import { useRouteParams } from '@/lib/route-params';
import { usePageTitle } from '@/lib/use-page-title';

import { AddShowsUnavailable } from './add-shows-unavailable';
import { DirectorySearch } from './directory-search';
import { availableSections, resolveSection } from './find-shows-model';
import { FollowByUrl } from './follow-by-url';
import { FollowRequests } from './follow-requests';
import { OpmlImportPanel } from './opml-import-panel';
import { useAddShowsAccess } from './shows-actions';
import { useOpmlImport } from './use-opml-import';

/**
 * Find shows (Bridge Phase 2d-2): `/find-shows?connection=&library=[&section=]`
 * (`findShowsHref`), adding shows to one podcast library, scoped to its own
 * `?connection=`. Its sections: a directory search (`podcast_discovery`), a feed's
 * address (always), an OPML list (`podcast_opml`). Every one ends in a follow, so the
 * page is for a listener who may follow (`useAddShowsAccess`); a kid's account, the
 * demo or a server that can't follow now get a sentence instead, an admin the reason and
 * where to put it right (`AddShowsUnavailable`). A link naming a library
 * the server does not have (a link without `?connection=` reads the default server's) gets
 * the broken-link sentence, never a follow into another library. An import carries on
 * while another section shows, and ends with the page.
 */
export function FindShowsScreen() {
  return (
    <ContentScope>
      <FindShowsContent />
    </ContentScope>
  );
}

const SECTION_LABEL = {
  search: 'podcasts.find.sections.search',
  address: 'podcasts.find.sections.address',
  import: 'podcasts.find.sections.import',
} as const;

function FindShowsContent() {
  const { t } = useTranslation();
  const params = parseFindShowsParams(useRouteParams());
  // A link without `?connection=` is the default connection's (`useCid`), as on the book
  // and series pages.
  const cid = useCid();
  usePageTitle(t('podcasts.find.title'));
  const access = useAddShowsAccess(cid);
  const discovery = useCapability('podcast_discovery', cid);
  const opml = useCapability('podcast_opml', cid);
  // The import lives for the page, whichever section shows.
  const importer = useOpmlImport(cid, params?.libraryId ?? 0);
  const librariesRead = useLibrariesOf(cid);
  const libraries = librariesRead.data;
  const librariesOffline = useDialogRead(librariesRead).offline;
  const linked = params?.libraryId;
  const lacksLinked = !!libraries && !libraries.some((l) => l.id === linked);
  // A kept list may predate the linked library, and one whose last read failed is read
  // again only on a reconnect or a focus. So when the page opens on a library (or moves to
  // another) with such a list and nothing settled since, it reads the list once more, and
  // calls the library missing only from a read since then. Once per library, and only for
  // a listener who may add shows (the other pages never use the list). The server leaves
  // podcast libraries out while podcasts are off, so a list read then says nothing once
  // they are back: the page counts as opened again.
  const { dataUpdatedAt, errorUpdatedAt } = librariesRead;
  const unavailable = access === 'unavailable';
  const page = `${cid}:${linked}:${unavailable}`;
  const [opened, setOpened] = useState({ page, dataUpdatedAt, errorUpdatedAt });
  if (opened.page !== page) setOpened({ page, dataUpdatedAt, errorUpdatedAt });
  const readSinceOpened = dataUpdatedAt > opened.dataUpdatedAt;
  const settledSinceOpened = readSinceOpened || errorUpdatedAt > opened.errorUpdatedAt;
  const stale = !settledSinceOpened && (!!librariesRead.error || lacksLinked);
  const askedFor = useRef<string | null>(null);
  const { isFetching: librariesFetching, refetch: readLibraries } = librariesRead;
  useEffect(() => {
    if (unavailable) askedFor.current = null;
    if (linked === undefined || access !== 'allowed' || askedFor.current === page) return;
    if (!stale || librariesOffline || librariesFetching) return;
    askedFor.current = page;
    void readLibraries();
  }, [
    linked,
    access,
    unavailable,
    page,
    stale,
    librariesOffline,
    librariesFetching,
    readLibraries,
  ]);

  if (!params) return <EmptyState icon="microphone" title={t('library.detail.badLink')} />;
  if (access === 'unknown') {
    return <FindShowsAccessState connectionId={cid} />;
  }
  if (unavailable) return <AddShowsUnavailable connectionId={cid} />;
  if (access !== 'allowed') {
    return (
      <EmptyState
        icon="microphone"
        title={access === 'kid' ? t('podcasts.find.kid') : t('podcasts.find.demo')}
      />
    );
  }

  // A library the server lacks, only from a settled read since the page opened on it
  // (above). A books library is the server's to refuse (`not_podcast_library`). While the
  // list waits for the network or failed, the page stays as for a list not read yet: each
  // section says what became of its own reads, and replacing the page would drop a typed
  // address, kept results or a running import with its Stop.
  if (
    lacksLinked &&
    readSinceOpened &&
    !librariesFetching &&
    !librariesOffline &&
    !librariesRead.error
  ) {
    return (
      <View testID="find-shows-library-missing">
        <EmptyState icon="microphone" title={t('library.detail.badLink')} />
      </View>
    );
  }

  const offered = availableSections({ discovery, opml });
  const section = resolveSection(params.section, offered);
  const libraryId = params.libraryId;
  const header = (
    <View className="gap-4 pb-5 pt-5">
      <Text variant="display" role="heading">
        {t('podcasts.find.title')}
      </Text>
      {offered.length > 1 ? (
        <SegmentedControl<FindShowsSection>
          scrollable
          options={offered.map((s) => ({ value: s, label: t(SECTION_LABEL[s]) }))}
          value={section}
          onChange={(next) => router.setParams({ section: next })}
          accessibilityLabel={t('podcasts.find.sectionsLabel')}
          className="max-w-full self-start"
        />
      ) : null}
    </View>
  );
  // Its own for each library: a Dismiss sends one request after another, and the rest must not
  // go to the server the page moved to meanwhile (the ids are each server's own).
  const requests = (
    <FollowRequests key={`requests:${cid}:${libraryId}`} connectionId={cid} libraryId={libraryId} />
  );

  switch (section) {
    case 'search':
      return (
        <DirectorySearch
          key={`${cid}:${libraryId}`}
          connectionId={cid}
          libraryId={libraryId}
          header={header}
          footer={requests}
        />
      );
    case 'import':
      return (
        <FindShowsScroll header={header} testID="find-shows-import">
          <OpmlImportPanel opml={importer} connectionId={cid} libraryId={libraryId} />
        </FindShowsScroll>
      );
    default:
      return (
        <FindShowsScroll header={header} testID="find-shows-address">
          <FollowByUrl key={`${cid}:${libraryId}`} connectionId={cid} libraryId={libraryId} />
          {requests}
        </FindShowsScroll>
      );
  }
}

/** The capability check has no answer yet. A held or failed read needs its own state. */
function FindShowsAccessState({ connectionId }: { connectionId: string }) {
  const { t } = useTranslation();
  const info = useServerInfo(connectionId);
  // `offline`: a server's failed answer (an `ApiError`) is `failed` whatever the network
  // does since, but its Retry can't work until the network is back.
  const { unread, offline } = useDialogRead(info);
  // The last failure, kept while a read after it runs (`asking`).
  const [failure, setFailure] = useState<unknown>(null);
  if (info.error && info.error !== failure) setFailure(info.error);
  if (unread === 'offline') return <OfflineState hint={t('common.offlinePage')} />;
  // Asked again after a failure: a read with nothing kept goes back to pending with no
  // error, so only its count of failures still says so (as `failedRead` in hooks.ts). The
  // sentence stays with its Retry busy, never the skeleton for the whole ask. Not after a
  // refusal, which offers no Retry: the read again is a sign-in's (or a focus's), and that
  // sentence would say the check failed while it runs.
  const asking =
    info.data === undefined &&
    info.errorUpdateCount > 0 &&
    info.isFetching &&
    !refusedServer(connectionId, failure);
  if (unread === 'failed' || asking) {
    const refusal = refusedServer(connectionId, info.error);
    if (refusal) return <ServerRefusal {...refusal} />;
    return (
      <EmptyState
        icon="server"
        title={t('podcasts.find.accessFailed')}
        action={
          offline
            ? undefined
            : {
                label: t('common.retry'),
                onPress: () => void info.refetch(),
                loading: info.isFetching,
              }
        }
      />
    );
  }
  return (
    <View className="p-4">
      <RowSkeletonList />
    </View>
  );
}

/** The page's scroller for a section without a long list (a feed address, an import):
 * the tab page scroller with the page head, then `children`, in the search list's
 * gutters. */
function FindShowsScroll({
  header,
  children,
  testID,
}: {
  header: ReactNode;
  children: ReactNode;
  testID?: string;
}) {
  const gutter = pageGutter(useLayout());
  const paddingBottom = useMiniPlayerInset();
  return (
    <TabPageScroll
      testID={testID}
      gutter={false}
      contentContainerStyle={{ paddingHorizontal: gutter, paddingBottom: paddingBottom + 24 }}
    >
      {header}
      {children}
    </TabPageScroll>
  );
}
