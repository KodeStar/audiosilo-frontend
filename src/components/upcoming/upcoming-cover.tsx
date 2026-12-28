import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PixelRatio, View } from 'react-native';

import { useCapability } from '@/api/hooks';
import { useOptionalApi } from '@/api/provider';
import { coverSizeFor } from '@/components/library/book-cover';
import { GhostCover } from '@/components/library/ghost-cover';
import { CoverImage } from '@/components/ui/cover-image';
import { drawingPointerEvents } from '@/components/ui/touch-target';
import { fnv1a } from '@/lib/fnv1a';
import { railPositionLabel } from '@/lib/series-position';
import type { SourcedUpcomingItem } from '@/lib/upcoming';

/**
 * An upcoming item's cover (Track U3): the ghost cover (STYLEGUIDE section 8: the book is
 * absent on the item's source server), with the work's real community cover drawn over it
 * once its server serves one (`GET /me/upcoming/cover`). The ghost stays underneath, so it shows
 * while the image loads, and alone when there is none or it fails to load. Sized like the
 * ghost (square, `width`).
 */
export function UpcomingCover({ item, width }: { item: SourcedUpcomingItem; width: number }) {
  const { t } = useTranslation();
  const api = useOptionalApi(item.connectionId);
  const covers = useCapability('upcoming_covers', item.connectionId);
  // From the item's own server (the connection whose row won the merge), only when it serves
  // covers (`upcoming_covers === true`, never while unknown) and the item has a `cover_url`.
  // The device never contacts the cover's host (the web player's CSP would refuse it anyway).
  const uri =
    covers === true && api && item.work.cover_url
      ? api.upcomingCoverUrl(item.work.id, {
          size: coverSizeFor(width, PixelRatio.get()) ?? 640,
          // The server caches the image for a day and its job can change a work's `cover_url`
          // in place: a new cover gets a new URL (the hash only, never the cover's address).
          version: fnv1a(item.work.cover_url),
        })
      : null;
  // The URI that failed (not a flag), so a recycled tile's next item starts afresh.
  const [failed, setFailed] = useState<string | null>(null);
  // Hidden from assistive tech: the tile or row around it carries the name and the same words,
  // and the ghost, a stop of its own, took a touch on the cover from that button (fe#739).
  const ghost = (
    <View
      aria-hidden
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{ width, height: width }}
    >
      <GhostCover
        title={item.work.title}
        position={railPositionLabel(item.series.position)}
        width={width}
        note={t('upcoming.fromServer', { server: item.connectionName })}
      />
    </View>
  );
  if (!uri || failed === uri) return ghost;
  return (
    <View style={{ width, height: width }}>
      {ghost}
      <View
        pointerEvents={drawingPointerEvents()}
        aria-hidden
        className="absolute inset-0 overflow-hidden rounded-cover"
      >
        <CoverImage
          source={{ uri, headers: api?.authHeaders() }}
          style={{ width: '100%', height: '100%' }}
          contentFit="cover"
          transition={150}
          recyclingKey={uri}
          onError={() => setFailed(uri)}
          testID="upcoming-cover-image"
        />
      </View>
    </View>
  );
}
