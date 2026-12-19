import { type ApiErrorKind, apiErrorKind } from '@/api/client';
import type { BridgeJob, ReadalongEstimate } from '@/api/types';
import {
  CHAPTERS_DETECT,
  isOpenJob,
  READALONG_ALIGN,
  SIDECARS_GENERATE,
  statusJobOf,
} from '@/lib/bridge-jobs';
import { isNarrationEbook } from '@/reader/can-read';

// The rules behind the player's "Make read-along" (Bridge Phase 3c, admin only, in the
// companion's Text tab): when it is offered, why it is held back, how a refusal reads.
// Pure, so each is tested on its own; who may is `mayMakeReadalong`
// (`src/reader/readalong-gating.ts`).

/** The `readalong.align` job a book's status shows: its newest one while it is open
 * (queued, running or parked) or once it failed. A cancelled or finished one shows nothing
 * (the offer is back, or the text is there). */
export function readalongStatusJob(jobs: readonly BridgeJob[] | undefined): BridgeJob | undefined {
  return statusJobOf(jobs, READALONG_ALIGN);
}

/**
 * Whether an admin who may (`allowed`) is offered "Make read-along" for a book: one can be
 * made for it (`canMake`: it has an ebook, or, Phase 3d, the estimate says it is made from
 * the narration), its jobs are known (no button that vanishes a moment later) and none
 * shows its status. The surface offers it only where no map can be followed (none, or a
 * stale one).
 */
export function readalongOffer(opts: {
  allowed: boolean;
  canMake: boolean;
  jobsKnown: boolean;
  showsJob: boolean;
}): boolean {
  return opts.allowed && opts.canMake && opts.jobsKnown && !opts.showsJob;
}

/** Why making is held back, in the app's words (`readalongBlockKey`): the server's refusal
 * codes, and the book's own read-along job already open (`readalong_open`). */
const BLOCK_KEY = {
  no_ebook: 'bridge.readalong.noEbook',
  library_not_writable: 'bridge.generate.notWritable',
  generate_open: 'bridge.readalong.generateOpen',
  detect_open: 'bridge.readalong.detectOpen',
  readalong_open: 'bridge.readalong.readalongOpen',
} as const satisfies Partial<Record<ApiErrorKind, string>>;

/** Not a server code: its `no_ebook` for a book whose ebook was made from the narration,
 * with its library's "Read-along from the narration" off since (Phase 3d). Said only while
 * the Bridge makes read-alongs from the narration (`mayMakeFromNarration`): without that
 * feature the server refuses the same way with the switch on, so the words would be wrong. */
const NARRATION_OFF = 'bridge.readalong.narrationOff';

export type ReadalongBlockKey = (typeof BLOCK_KEY)[keyof typeof BLOCK_KEY] | typeof NARRATION_OFF;

/** The open job kinds that hold Make back: those the server refuses a read-along job for
 * (its `refusedWhileOpen` for `readalong.align`: 409 `generate_open` / `detect_open`, one
 * engine book per audio on the Bridge), and the book's own read-along job (queued from the
 * console while the job list here had not seen it: queuing again would only answer that
 * job). */
const OPEN_JOB_KEY: Readonly<Record<string, ReadalongBlockKey>> = {
  [SIDECARS_GENERATE]: BLOCK_KEY.generate_open,
  [CHAPTERS_DETECT]: BLOCK_KEY.detect_open,
  [READALONG_ALIGN]: BLOCK_KEY.readalong_open,
};

/**
 * Why Make is held back in the confirmation, as words, else null: the book has no real
 * ebook and its read-along is not made from the narration (Phase 3d, `from_narration`; 409
 * `no_ebook`): none at all, or one made from the narration with its library's switch off
 * since (its own words while `narrationBridge`, the Bridge offering `readalong_narration`;
 * else `no_ebook`'s); the Bridge can't write the library (the map would have nowhere to
 * go); or an open job of a kind in `OPEN_JOB_KEY`. An older server sends no
 * `from_narration`, and a book with an ebook of its own needs none.
 */
export function readalongBlockKey(
  e: Pick<ReadalongEstimate, 'ebook' | 'writable' | 'open_job' | 'from_narration'>,
  narrationBridge = false,
): ReadalongBlockKey | null {
  if (e.from_narration !== true) {
    if (!e.ebook) return BLOCK_KEY.no_ebook;
    if (isNarrationEbook(e.ebook)) return narrationBridge ? NARRATION_OFF : BLOCK_KEY.no_ebook;
  }
  if (!e.writable) return BLOCK_KEY.library_not_writable;
  const job = e.open_job;
  return job && isOpenJob(job) && Object.hasOwn(OPEN_JOB_KEY, job.kind)
    ? OPEN_JOB_KEY[job.kind]
    : null;
}

/** The refusals a queue of `readalong.align` can meet, by `apiErrorKind`. */
const REFUSAL_KEY: Readonly<
  Partial<Record<ApiErrorKind, ReadalongBlockKey | 'bridge.generate.unavailable'>>
> = {
  ...BLOCK_KEY,
  kind_unavailable: 'bridge.generate.unavailable',
};

/** A refusal of making a book's read-along in the app's words (never the server's), else
 * `fallback`. `narrationEbook`: the book's ebook is the one made from its narration and the
 * Bridge makes read-alongs from the narration, so a `no_ebook` means its library's switch is
 * off (Phase 3d), not that it has none. */
export function readalongRefusalKey<F extends string>(
  error: unknown,
  fallback: F,
  narrationEbook = false,
) {
  const kind = apiErrorKind(error);
  if (kind === 'no_ebook' && narrationEbook) return NARRATION_OFF;
  return REFUSAL_KEY[kind] ?? fallback;
}

/** Whether the confirmation speaks of an ebook written from the narration: the job makes
 * one (`from_narration`, Phase 3d), or the book's ebook is one already. */
export function readalongFromNarration(
  e: Pick<ReadalongEstimate, 'ebook' | 'from_narration'>,
): boolean {
  return e.from_narration === true || isNarrationEbook(e.ebook);
}

/** The confirmation's transcription line (`readalongTranscriptKey`): its words, and the
 * hours (`seconds`, for `upTo`, `transcribes` and `again`) or the date the kept transcript
 * goes (`until`, RFC 3339, for `keptUntil`) they quote. */
export type ReadalongTranscriptLine = {
  key:
    | 'bridge.generate.noEstimate'
    | 'bridge.generate.noTranscription'
    | 'bridge.readalong.upTo'
    | 'bridge.readalong.transcribes'
    | 'bridge.readalong.again'
    | 'bridge.readalong.kept'
    | 'bridge.readalong.keptUntil';
  seconds?: number;
  until?: string;
};

/**
 * The transcription a read-along job takes, from its estimate. Phase 3d's `transcripts`
 * first: held, none (the Bridge uses the transcript it kept, until `until` when that reads
 * as a date); not held, it transcribes, up to the whole audio: "again" only where it did
 * before, for a read-along the book has (a stale one made again) or an ebook written from its
 * narration (server#705). Not known (null, or an older server with no field): up to
 * `asr_hours`, none at 0 (the Bridge kept the transcript). Without the Bridge's figures there
 * is no estimate of the hours.
 */
export function readalongTranscriptKey(
  e: Pick<ReadalongEstimate, 'figures' | 'asr_hours' | 'transcripts' | 'ebook' | 'readalong'>,
): ReadalongTranscriptLine {
  const t = e.transcripts;
  if (t?.held) {
    return t.until && Number.isFinite(Date.parse(t.until))
      ? { key: 'bridge.readalong.keptUntil', until: t.until }
      : { key: 'bridge.readalong.kept' };
  }
  const hours =
    e.figures === true && Number.isFinite(e.asr_hours) && e.asr_hours >= 0 ? e.asr_hours : null;
  if (hours === null) return { key: 'bridge.generate.noEstimate' };
  // Not held, the Bridge transcribes: 0 hours is no figure to quote.
  if (t) {
    if (hours === 0) return { key: 'bridge.generate.noEstimate' };
    const again = !!e.readalong || isNarrationEbook(e.ebook);
    return {
      key: again ? 'bridge.readalong.again' : 'bridge.readalong.transcribes',
      seconds: hours * 3600,
    };
  }
  if (hours === 0) return { key: 'bridge.generate.noTranscription' };
  return { key: 'bridge.readalong.upTo', seconds: hours * 3600 };
}
