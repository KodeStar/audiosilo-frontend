import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import type { Chapter, Progress } from '@/api/types';
import { selectIsLoaded } from '@/components/player/playing-target';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { useDownloadEntry } from '@/downloads/store';
import { useOutOfReach } from '@/lib/server-away';
import { bookFileSpecs, holdsPlace } from '@/playback/book-queue';
import { describePlace, offerOf, type PlaceOffer, settledOffers } from '@/playback/place-reconcile';
import { answerOffer, getDeviceId, type ProgressSave, readMirror } from '@/playback/progress-sync';
import { answerAfterSpan, usePlayer } from '@/playback/store';
import { tabularNums } from '@/theme/tabular-nums';

export type Target = { connectionId: string; libraryId: number; path: string };

/**
 * Another device's place in this book to offer on the book page (Sync v2: `offerOf` over
 * the server's row, this device's acknowledged version and answered offers), measured from
 * `here` (where a press on the primary plays from), else null; undefined while this device's
 * id and mirror are still being read for a row that may hold one (nothing else offers
 * meanwhile: `PlaceOfferLine`). Reads them once per row. Null too while the book is loaded from
 * a partial download that ends before the place, as for the player's toast (`offerLoadedPlace`),
 * or would be (its server out of reach): a press would land at that end on the row's version and
 * move the other device's place back.
 */
export function useListeningOffer(
  target: Target,
  row: Progress | null | undefined,
  here: number | undefined,
): PlaceOffer | null | undefined {
  const [mine, setMine] = useState<
    { deviceId: string; mirror: ProgressSave | null } | 'unread' | null
  >(null);
  const { connectionId, libraryId, path } = target;
  const version = row?.version;
  const loaded = usePlayer((s) => (selectIsLoaded(target)(s) ? s.nowPlaying?.queue : undefined));
  const manifest = useDownloadEntry(connectionId, libraryId, path)?.manifest;
  const away = useOutOfReach()(connectionId);
  useEffect(() => {
    if (!row?.other_place && !row?.device_id) return;
    let live = true;
    void Promise.all([getDeviceId(), readMirror(connectionId, libraryId, path)])
      .then(([deviceId, mirror]) => live && setMine({ deviceId, mirror }))
      // Unread: no offer, but known to be none (a read of an earlier row still stands).
      .catch(() => live && setMine((m) => m ?? 'unread'));
    return () => {
      live = false;
    };
    // Read again when the row changes (a new version or other place).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectionId, libraryId, path, version, row?.other_place?.updated_at]);
  if (!row || mine === 'unread') return null;
  if (!mine) return row.other_place || row.device_id ? undefined : null;
  const from = here ?? mine.mirror?.position ?? row.position;
  const { deviceId, mirror } = mine;
  const offer = offerOf(row, deviceId, mirror?.ack_version, from, settledOffers(mirror));
  if (!offer) return null;
  // Not loaded, a press starts the part alone while its server is away (`playBook`).
  const queue =
    loaded ??
    (away && manifest?.endsBefore
      ? {
          partial: { bookDuration: 0 },
          tracks: bookFileSpecs(manifest.book, manifest.chapters ?? undefined),
        }
      : null);
  return queue && !holdsPlace(queue, offer.position) ? null : offer;
}

/**
 * The book page's line under its actions when another device left this book somewhere
 * else (Sync v2): "On Chris's Watch: Chapter 12, 4:10 · Play from there", for the `offer`
 * `useListeningOffer` found on `row` (`PlaceOfferLine` picks it over the reading offer).
 * Playing from there answers the offer (its row's version acknowledged, the place noted),
 * so it is not offered again; the player's toast offers the same place with Jump and Stay.
 */
export function ListeningOfferLine({
  target,
  row,
  offer,
  chapters,
  onPlay,
}: {
  target: Target;
  row: Progress;
  offer: PlaceOffer;
  chapters: Pick<Chapter, 'book_offset' | 'title'>[];
  onPlay: (position: number) => void;
}) {
  const { t } = useTranslation();
  const [answered, setAnswered] = useState<string | null>(null);
  if (answered === offer.key) return null;
  const place = describePlace(chapters, offer.position, { bare: true });
  const play = () => {
    setAnswered(offer.key);
    const { connectionId, libraryId, path } = target;
    // After the span this book still has open closes (`answerAfterSpan`): what was heard
    // before the answer is not sent on the row's version. The play is its move, made before
    // anything of the place left is stored.
    void answerAfterSpan(
      target,
      () =>
        // A mirror that could not be read is left as it is: the play still goes.
        answerOffer(connectionId, libraryId, path, row, offer.key).catch(() => undefined),
      () => onPlay(offer.position),
    );
  };
  return (
    <OfferLine
      testID="listening-offer"
      label={
        offer.deviceName
          ? t('book.placeOffer.device', { device: offer.deviceName, place })
          : t('book.placeOffer.unknown', { place })
      }
      action={t('book.placeOffer.play')}
      actionLabel={t('book.placeOffer.playLabel', { place })}
      onPress={play}
    />
  );
}

/** The look of the book page's place offer lines: the place in words, then a link-style
 * press (`ListeningOfferLine`, `ListenFromReadingLine`). */
export function OfferLine({
  testID,
  label,
  action,
  actionLabel,
  onPress,
}: {
  testID: string;
  label: string;
  action: string;
  actionLabel: string;
  onPress: () => void;
}) {
  return (
    <View testID={testID} className="flex-row flex-wrap items-center gap-x-2 gap-y-1">
      <Text variant="muted" style={tabularNums}>
        {label}
      </Text>
      <Button
        variant="link"
        size="sm"
        title={action}
        accessibilityLabel={actionLabel}
        onPress={onPress}
      />
    </View>
  );
}
