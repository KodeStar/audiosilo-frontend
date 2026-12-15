import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { useReadalongEstimate } from '@/api/hooks';
import { readRefusalState } from '@/components/layout/server-refusal-state';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogIcon,
  DialogTitle,
} from '@/components/ui/dialog';
import { ErrorNote } from '@/components/ui/query-state';
import { SkeletonText } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { formatDuration, formatLongDate } from '@/lib/format';
import { useDialogRead } from '@/lib/offline-state';
import { pathLeaf } from '@/lib/paths';
import { isNarrationEbook } from '@/reader/can-read';

import { Fact } from './generate-dialog';
import { BridgeJobStatus } from './generate-status';
import {
  readalongBlockKey,
  readalongRefusalKey,
  readalongStatusJob,
  readalongTranscriptKey,
} from './readalong-model';
import { type MakeReadalongModel, useMakeReadalong } from './use-make-readalong';
import type { GenerateTarget } from './use-generate';

/**
 * "Make read-along" under the companion Text tab's empty state (Bridge Phase 3c, admin
 * only; Generate's pattern): the button for an admin who may (`mayMakeReadalong`), the
 * job's status in its place while one runs or after it failed, nothing for anyone else.
 * Mounted only while the empty state shows, so its jobs poll only then.
 */
export function MakeReadalongOffer({
  target,
  canMake,
  narrationEbook = false,
  title,
  again = false,
}: {
  target: GenerateTarget;
  /** One can be made: the book has an ebook, or (Phase 3d) its estimate says the
   * read-along is made from the narration. */
  canMake: boolean;
  /** The book's ebook is the one a Bridge wrote from its narration (`isNarrationEbook`). */
  narrationEbook?: boolean;
  title?: string;
  /** The book has a map that can't be followed (stale, or not this ebook's): "Make the
   * read-along again". */
  again?: boolean;
}) {
  const { t } = useTranslation();
  const model = useMakeReadalong({ target, canMake, narrationEbook });
  if (!model.allowed) return null;
  return (
    <View className="items-center px-6">
      <BridgeJobStatus
        model={model}
        select={readalongStatusJob}
        words={{
          title: t('bridge.readalong.statusTitle'),
          parkedTitle: t('bridge.readalong.parkedTitle'),
          failedTitle: t('bridge.readalong.failedTitle'),
          testID: 'readalong',
        }}
        className="w-full"
      />
      {model.offer ? (
        <Button
          testID="readalong-make"
          variant="secondary"
          icon="sparkles"
          title={t(again ? 'bridge.readalong.makeAgain' : 'bridge.readalong.make')}
          onPress={() => model.setConfirming(true)}
        />
      ) : null}
      <MakeReadalongDialog model={model} title={title} />
    </View>
  );
}

/**
 * The confirmation before making a book's read-along (the console's `readalongDialogView`):
 * what the Bridge reads (the book's ebook and its audio, or, Phase 3d, only the audio, the
 * ebook written from its transcript), the transcription it takes (`readalongTranscriptKey`:
 * none while the Bridge keeps the book's transcript, else up to the whole audio), that no AI
 * agent is used, and that the result appears on this server. Make is held back, with the
 * reason (`readalongBlockKey`), for a book with no ebook whose read-along is not made from
 * the narration, a library the Bridge can't write, or an open generate, detect or
 * read-along job. The estimate is read afresh each time it opens.
 */
function MakeReadalongDialog({ model, title }: { model: MakeReadalongModel; title?: string }) {
  return (
    <Dialog open={model.confirming} onOpenChange={model.setConfirming}>
      {model.confirming ? <MakeBody model={model} title={title} /> : null}
    </Dialog>
  );
}

function MakeBody({ model, title }: { model: MakeReadalongModel; title?: string }) {
  const { t } = useTranslation();
  const { connectionId, libraryId, path } = model.target;
  const estimate = useReadalongEstimate(libraryId, path, connectionId);
  const { unread, offline } = useDialogRead(estimate);
  const data = estimate.data;
  const blocked = data ? readalongBlockKey(data) : null;
  const transcription = data ? readalongTranscriptKey(data) : null;
  // The ebook is (or will be) written from the narration: before the estimate is in, what
  // the book says.
  const narration = data
    ? data.from_narration === true || isNarrationEbook(data.ebook)
    : model.narrationEbook;

  const confirm = async () => {
    if (await model.queue()) model.setConfirming(false);
  };

  return (
    <DialogContent>
      <View className="flex-row items-start gap-3.5">
        <DialogIcon name="sparkles" />
        <DialogHeader className="flex-1">
          <DialogTitle>{t('bridge.readalong.title')}</DialogTitle>
          <DialogDescription>
            {narration
              ? title
                ? t('bridge.readalong.leadNarration', { title })
                : t('bridge.readalong.leadNarrationUntitled')
              : title
                ? t('bridge.readalong.lead', { title })
                : t('bridge.readalong.leadUntitled')}
          </DialogDescription>
        </DialogHeader>
      </View>

      {data ? (
        <View testID="readalong-estimate" className="gap-3">
          <Fact
            label={t('bridge.generate.source')}
            value={
              narration
                ? t('bridge.readalong.sourceNarration')
                : data.ebook
                  ? t('bridge.readalong.sourceBoth', { file: pathLeaf(data.ebook.path) })
                  : t('bridge.readalong.sourceAudio')
            }
          />
          {transcription ? (
            <Fact
              label={t('bridge.generate.transcription')}
              value={t(transcription.key, {
                value: 'seconds' in transcription ? formatDuration(transcription.seconds) : '',
                date: 'until' in transcription ? formatLongDate(new Date(transcription.until)) : '',
              })}
            />
          ) : null}
          <Fact label={t('bridge.generate.cost')} value={t('bridge.readalong.noAgent')} />
          <Fact label={t('bridge.generate.results')} value={t('bridge.generate.onThisServer')} />
          {blocked ? (
            <Text testID="readalong-blocked" variant="muted" className="text-warning">
              {t(blocked)}
            </Text>
          ) : null}
        </View>
      ) : unread === 'failed' ? (
        (readRefusalState(estimate.error, connectionId, () => model.setConfirming(false)) ?? (
          <View testID="readalong-estimate-failed">
            <ErrorNote
              message={t(readalongRefusalKey(estimate.error, 'bridge.generate.estimateFailed'))}
              onRetry={offline ? undefined : () => void estimate.refetch()}
            />
          </View>
        ))
      ) : offline ? null : (
        <SkeletonText lines={4} className="py-1" />
      )}

      {offline ? <Text variant="muted">{t('bridge.generate.offline')}</Text> : null}
      <DialogFooter>
        <Button
          title={t('common.cancel')}
          variant="ghost"
          onPress={() => model.setConfirming(false)}
        />
        <Button
          testID="readalong-confirm"
          title={t('bridge.readalong.confirm')}
          icon="sparkles"
          disabled={offline || !data || !!blocked}
          loading={!offline && model.queueing}
          onPress={() => void confirm()}
        />
      </DialogFooter>
    </DialogContent>
  );
}
