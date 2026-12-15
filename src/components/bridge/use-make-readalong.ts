import { useTranslation } from 'react-i18next';

import { CapabilityError, useServerInfo } from '@/api/hooks';
import type { BridgeJob } from '@/api/types';
import { toast } from '@/components/ui/toast';
import { READALONG_ALIGN } from '@/lib/bridge-jobs';
import { mayMakeFromNarration, mayMakeReadalong } from '@/reader/readalong-gating';
import { useSession } from '@/stores/session';

import type { JobStatusModel } from './generate-status';
import { readalongOffer, readalongRefusalKey, readalongStatusJob } from './readalong-model';
import { useBridgeJobSurface } from './use-bridge-job-surface';
import type { GenerateTarget } from './use-generate';

/** Everything a surface needs to offer "Make read-along" for one book (see
 * `useMakeReadalong`). The job's status is `BridgeJobStatus`'s own read of the job list. */
export type MakeReadalongModel = JobStatusModel & {
  /** "Make read-along" shows now (`readalongOffer`). */
  offer: boolean;
  /** The book's ebook is the one made from its narration (Phase 3d): the confirmation's
   * words before its estimate is in. */
  narrationEbook: boolean;
  /** The Bridge makes read-alongs from the narration (`mayMakeFromNarration`): only then
   * does a narration ebook held back say its library's switch is off (`readalongBlockKey`). */
  narrationBridge: boolean;
  /** The confirmation is open (never while `allowed` is off: it closes with it). */
  confirming: boolean;
  setConfirming: (open: boolean) => void;
  /** Queue the job: true once queued, false (the confirmation stays open) when it could
   * not be. */
  queue: () => Promise<boolean>;
};

/** Whether a book's job list has a read-along job whose status shows: all the offer reads
 * of it, so a poll that only moves a job's progress re-renders nobody but the status. */
const showsJob = (jobs: BridgeJob[]) => readalongStatusJob(jobs) !== undefined;

/**
 * The player's "Make read-along" for one book (Bridge Phase 3c): who may
 * (`mayMakeReadalong`: an admin, the Bridge online with `readalong`, a server that serves
 * maps), whether it is offered (`readalongOffer`; `canMake`: the book has an ebook, or its
 * read-along is made from the narration, Phase 3d), and the writes (`readalong.align`,
 * params `{}`). `narrationEbook`: the book's ebook is the one made from its narration, so a
 * `no_ebook` refusal says its library's switch is off (while the Bridge makes read-alongs
 * from the narration, `narrationBridge`: without that feature the server refuses it the
 * same way). The jobs are never asked for someone who may not (a non-admin would get a
 * 403). A finished job reads the book and its map again (`useBridgeJobs`'
 * `refreshAfterFinish`), so the text takes the offer's place.
 */
export function useMakeReadalong({
  target,
  canMake,
  narrationEbook = false,
}: {
  target: GenerateTarget;
  canMake: boolean;
  narrationEbook?: boolean;
}): MakeReadalongModel {
  const { t } = useTranslation();
  const { connectionId, libraryId, path } = target;
  const user = useSession((s) => s.connections.find((c) => c.id === connectionId)?.user);
  const server = useServerInfo(connectionId).data;
  const allowed = mayMakeReadalong(user, server);
  const narrationBridge = mayMakeFromNarration(user, server);
  const surface = useBridgeJobSurface(target, allowed, showsJob);
  const { queueJob, setQueueing } = surface;

  const queue = async () => {
    setQueueing(true);
    try {
      await queueJob.mutateAsync({
        kind: READALONG_ALIGN,
        library_id: libraryId,
        path,
        params: {},
      });
      toast({ title: t('bridge.readalong.queued') });
      return true;
    } catch (e) {
      // A CapabilityError was never sent (the Bridge went offline meanwhile): the offer
      // goes with the flag, so there is nothing to say.
      if (!(e instanceof CapabilityError)) {
        toast({
          title: t(
            readalongRefusalKey(
              e,
              'bridge.generate.queueFailed',
              narrationEbook && narrationBridge,
            ),
          ),
        });
      }
      return false;
    } finally {
      setQueueing(false);
    }
  };

  return {
    target,
    allowed,
    offer: readalongOffer({
      allowed,
      canMake,
      jobsKnown: surface.jobsKnown,
      showsJob: surface.showsJob,
    }),
    narrationEbook,
    narrationBridge,
    confirming: surface.confirming,
    setConfirming: surface.setConfirming,
    queue,
    queueing: surface.queueing,
    cancel: surface.cancel,
    cancelling: surface.cancelling,
    retry: () => void queue(),
  };
}
