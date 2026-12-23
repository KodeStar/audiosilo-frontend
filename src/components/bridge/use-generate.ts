import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';

import { CapabilityError, qk, useServerInfo } from '@/api/hooks';
import type { BookRef, BridgeJob } from '@/api/types';
import { toast } from '@/components/ui/toast';
import { SIDECARS_GENERATE } from '@/lib/bridge-jobs';
import { useSession } from '@/stores/session';

import {
  bridgeRefusalKey,
  communityCovers,
  GENERATE_PARAMS,
  type GenerateContent,
  generateOffer,
  mayGenerate,
  queueInOrder,
  sameBook,
  statusJob,
} from './bridge-model';
import { useBridgeJobSurface } from './use-bridge-job-surface';

export type GenerateTarget = {
  connectionId: string;
  libraryId: number;
  /** The book's own path (`rel_path`): jobs are queued and listed by it. */
  path: string;
};

/** Everything a surface needs to offer "Generate characters and recaps" for one book (see
 * `useGenerate`). The job's status is `GenerateStatus`'s own read of the job list. */
export type GenerateModel = {
  target: GenerateTarget;
  /** This person may generate here (`mayGenerate`). Nothing renders without it. */
  allowed: boolean;
  /** The action the book offers now (`generateOffer`'s `generate` or `regenerate`). */
  offer: 'generate' | 'regenerate' | null;
  /** The community has both characters and recaps (`generateOffer`'s `covered`): no
   * action, only the line that says so (`GenerateCovered`), and no failed job's status
   * (`statusJob`'s `covered`; an open job's status shows instead of the line). */
  covered: boolean;
  /** The confirmation is open (never while `allowed` is off: it closes with it). */
  confirming: boolean;
  setConfirming: (open: boolean) => void;
  /** Queue `books` in order (the confirmation's choice): true once this book is queued (the
   * confirmation closes), false (it stays open, to press again) while it isn't. */
  queue: (books: readonly BookRef[]) => Promise<boolean>;
  queueing: boolean;
  cancel: (job: BridgeJob) => void;
  cancelling: boolean;
  /** Queue this book again after a failure. */
  retry: () => void;
};

/** Whether a book's job list has a job whose status shows (`statusJob`): all the offer
 * reads of it, so a poll that only moves a job's progress re-renders nobody but the
 * status. One for a book the community covers (a failed job gives way to the covered
 * line) and one for any other, each stable for the job list's `select`. */
const showsJob = (jobs: BridgeJob[]) => statusJob(jobs) !== undefined;
const showsJobCovered = (jobs: BridgeJob[]) => statusJob(jobs, true) !== undefined;

/**
 * The player's "Generate characters and recaps" for one book (Bridge Phase 1a): who may
 * (`mayGenerate`: an admin, the Bridge online with `sidecars`, `metadata` on), what the
 * book offers, and the writes. `content` is the book's characters and recaps as the
 * surface renders them (community or generated); `metaKnown` says its `/meta` answer is
 * in (or that none is asked for), so nothing is offered for a book whose metadata is
 * still on its way. The jobs are never asked for someone who may not generate (a
 * non-admin would get a 403); the job's status renders (and polls, while its screen is
 * focused) from `GenerateStatus`.
 */
export function useGenerate({
  target,
  content,
  metaKnown,
}: {
  target: GenerateTarget;
  content: GenerateContent | undefined;
  metaKnown: boolean;
}): GenerateModel {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { connectionId, libraryId, path } = target;
  const user = useSession((s) => s.connections.find((c) => c.id === connectionId)?.user);
  const server = useServerInfo(connectionId).data;
  const allowed = mayGenerate(user, server);
  // A failed job gives way to the covered line: read only once the metadata is in.
  const covers = metaKnown && communityCovers(content);
  const surface = useBridgeJobSurface(target, allowed, covers ? showsJobCovered : showsJob);
  const { queueJob, setQueueing } = surface;

  const kind = generateOffer({
    allowed,
    metaKnown,
    jobsKnown: surface.jobsKnown,
    showsJob: surface.showsJob,
    content,
  });
  const offer = kind === 'covered' ? null : kind;

  const queue = async (books: readonly BookRef[]) => {
    setQueueing(true);
    const { queued, error } = await queueInOrder(books, (book) =>
      queueJob.mutateAsync({ kind: SIDECARS_GENERATE, ...book, params: GENERATE_PARAMS }),
    );
    setQueueing(false);
    // The refusal stopped the run at books[queued.length]: another book of the series
    // (an earlier one, queued first, or a later one) isn't this one, so a refusal about its
    // own open job is never worded as this book's (`bridgeRefusalKey`'s `otherBook`).
    const refused = books[queued.length];
    const isThis = (b: BookRef) => sameBook(b, { library_id: libraryId, path });
    const otherBook = !!refused && !isThis(refused);
    // The refused book's estimate is read again (`useQueueBridgeJob`); another book's
    // refusal changes this one's series list too, so this book's is as well.
    if (error !== undefined && otherBook) {
      void qc.invalidateQueries({ queryKey: qk.bridgeEstimate(connectionId, libraryId, path) });
    }
    if (queued.length === 0) {
      // A CapabilityError was never sent (the Bridge went offline meanwhile): the button
      // goes with the flag, so there is nothing to say.
      if (!(error instanceof CapabilityError)) {
        toast({ title: t(bridgeRefusalKey(error, 'bridge.generate.queueFailed', otherBook)) });
      }
      return false;
    }
    if (error !== undefined) {
      // Stopped part-way: the books after the refusal aren't queued. Say why when the
      // Bridge said. While this book is among them, keep the confirmation open to press
      // again (the books already queued answer with their open job); once it is queued
      // (the whole series, refused at a later book), its status takes the dialog's place,
      // so the rest are queued from a later book.
      const thisQueued = books.slice(0, queued.length).some(isThis);
      toast({
        title: t('bridge.generate.queuedSome', { count: queued.length, total: books.length }),
        description: t(
          bridgeRefusalKey(
            error,
            thisQueued ? 'bridge.generate.queuedLaterFailed' : 'bridge.generate.queuedRestFailed',
            otherBook,
          ),
        ),
      });
      return thisQueued;
    }
    toast({
      title:
        queued.length > 1
          ? t('bridge.generate.queuedMany', { count: queued.length })
          : t('bridge.generate.queued'),
    });
    return true;
  };

  return {
    target,
    allowed,
    offer,
    covered: kind === 'covered',
    confirming: surface.confirming,
    setConfirming: surface.setConfirming,
    queue,
    queueing: surface.queueing,
    cancel: surface.cancel,
    cancelling: surface.cancelling,
    retry: () => void queue([{ library_id: libraryId, path }]),
  };
}
