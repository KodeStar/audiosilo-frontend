import { type ApiErrorCode, type ApiErrorKind, apiErrorKind } from '@/api/client';
import type {
  BookMetaGenerated,
  BookRef,
  BridgeEstimate,
  BridgeEstimateBook,
  BridgeJob,
  BridgeSeriesBook,
  ServerInfo,
  SidecarsGenerateParams,
  User,
} from '@/api/types';
import {
  CHAPTERS_DETECT,
  isBridgeAdmin,
  progressCounts,
  READALONG_ALIGN,
  SIDECARS_CONTRIBUTE,
  SIDECARS_GENERATE,
  statusJobOf,
} from '@/lib/bridge-jobs';
import { seriesPositionValue } from '@/lib/series-position';

// The rules behind the player's one Bridge action, "Generate characters and recaps"
// (Bridge Phase 1a): who may see it, when it is offered, how a job's state reads and the
// order books are queued in. Pure, so each is tested on its own.

/** The Bridge feature (`ServerInfo.bridge.features`) that offers `sidecars.generate`. */
const SIDECARS_FEATURE = 'sidecars';

/** What the player always asks for: the source the Bridge picks (the ebook beside the
 * audio when there is one) and results kept on this server. The player never offers to
 * contribute them to the community (the console does). */
export const GENERATE_PARAMS: SidecarsGenerateParams = { source: 'auto', contribute: 'local' };

/**
 * Whether this person may generate characters and recaps on this server: the player's
 * first admin-only UI (Bridge decision 9). An admin (never a household member, a kid's
 * account or a demo account, whatever their role says), on a server whose Bridge is online
 * and offers `sidecars`, with community metadata on (generated content is served through
 * `/meta`, so it needs it too). An older server has no `bridge` flag: never.
 */
export function mayGenerate(
  user: Pick<User, 'role' | 'is_demo' | 'managed_by' | 'member_kind'> | null | undefined,
  server: Pick<ServerInfo, 'capabilities' | 'bridge'> | null | undefined,
): boolean {
  if (!server || !isBridgeAdmin(user)) return false;
  const caps = server.capabilities;
  return (
    caps?.bridge === true &&
    caps.metadata === true &&
    (server.bridge?.features ?? []).includes(SIDECARS_FEATURE)
  );
}

/** What of a book's characters and recaps is in hand: the lists the page renders (the
 * community's, else the generated ones) and which of them were generated here. */
export type GenerateContent = {
  characters?: readonly unknown[];
  recaps?: readonly unknown[];
  generated?: BookMetaGenerated;
};

/** Whether the community (not this server's own files) has the book's characters and
 * recaps, per dimension: a list is the community's when it is there and was not generated
 * here. The server layers generated content only into a dimension the community lacks
 * (fill-only), so a generated list never stands for the community's. */
export function communityCoverage(content: GenerateContent | undefined): {
  characters: boolean;
  recaps: boolean;
} {
  return {
    characters: (content?.characters?.length ?? 0) > 0 && !content?.generated?.characters,
    recaps: (content?.recaps?.length ?? 0) > 0 && !content?.generated?.recaps,
  };
}

/** Whether the community has both the book's characters and its recaps
 * (`communityCoverage`): nothing to generate, the covered line instead. */
export function communityCovers(content: GenerateContent | undefined): boolean {
  const community = communityCoverage(content);
  return community.characters && community.recaps;
}

/**
 * Whether characters or recaps generated here show on the book (server#218, the one rule
 * the console reads from its estimate, `has.local` without `has.community`): a list the
 * page renders that `generated` marks. A file the community's list masks never reaches
 * `/meta`, so it counts for nothing, and a generated whole-book summary alone is no
 * recaps (`generated.recaps` marks it too, but no list shows).
 */
function generatedShown(content: GenerateContent | undefined): boolean {
  return (
    (!!content?.generated?.characters && (content.characters?.length ?? 0) > 0) ||
    (!!content?.generated?.recaps && (content.recaps?.length ?? 0) > 0)
  );
}

/** The `sidecars.generate` job a book's status shows: its newest one while it is open
 * (queued, running or parked) or once it failed. A cancelled or finished one shows
 * nothing (the button is back, or the tabs are there). A failed one gives way to the
 * covered line once the community has both (`covered`, `communityCovers`; server#218):
 * decided by the book's state now, not the job's time, since the community covering
 * the book leaves nothing to try again, however recent the failure. An open job still
 * shows (it can be cancelled). */
export function statusJob(
  jobs: readonly BridgeJob[] | undefined,
  covered = false,
): BridgeJob | undefined {
  const job = statusJobOf(jobs, SIDECARS_GENERATE);
  return covered && job?.state === 'failed' ? undefined : job;
}

/**
 * What a book offers an admin (Bridge Phase 1e, the one rule the console shares): while
 * the community lacks either characters or recaps, `regenerate` (quieter, the overflow
 * menu) when some generated here show (`generatedShown`), else `generate`. When the
 * community has both, `covered`: no Generate, a line that says so instead (old generated
 * files are masked by the community's anyway). Nothing until the book's metadata and its
 * jobs are known (no button that vanishes a moment later), or while a job shows its
 * status (`statusJob`, where a failure gives way to the covered line).
 */
export function generateOffer(opts: {
  allowed: boolean;
  metaKnown: boolean;
  jobsKnown: boolean;
  /** A job's status shows (`statusJob` has one). */
  showsJob: boolean;
  content: GenerateContent | undefined;
}): 'generate' | 'regenerate' | 'covered' | null {
  const { allowed, metaKnown, jobsKnown, showsJob, content } = opts;
  if (!allowed || !metaKnown || !jobsKnown || showsJob) return null;
  if (communityCovers(content)) return 'covered';
  return generatedShown(content) ? 'regenerate' : 'generate';
}

/** The order books are queued in: the chosen books before this one in reading order,
 * this one, then the chosen books after it (`seriesChoiceBooks`, or the fallback's
 * `earlier` while that switch is on), each once. Ids ascend in that order, so the Bridge
 * takes them in it. */
export function queueOrder(
  current: BookRef,
  before: readonly BookRef[],
  after: readonly BookRef[] = [],
): BookRef[] {
  const ref = (b: BookRef) => ({ library_id: b.library_id, path: b.path });
  const other = (b: BookRef) => !sameBook(b, current);
  return [...before.filter(other).map(ref), current, ...after.filter(other).map(ref)];
}

/** Whether two refs name the same book (library and path). */
export const sameBook = (a: BookRef, b: BookRef) =>
  a.library_id === b.library_id && a.path === b.path;

/** Queue `books` one after another (each waits for the one before, so their ids keep
 * the order), stopping at the first refusal: the books queued before it stay queued. */
export async function queueInOrder(
  books: readonly BookRef[],
  queue: (book: BookRef) => Promise<BridgeJob>,
): Promise<{ queued: BridgeJob[]; error?: unknown }> {
  const queued: BridgeJob[] = [];
  for (const book of books) {
    try {
      queued.push(await queue(book));
    } catch (error) {
      return { queued, error };
    }
  }
  return { queued };
}

// --- How a job reads ---------------------------------------------------------------

/** The engine's stage names (and the Bridge's own steps) the player has words for. */
const STAGES = [
  'inspecting',
  'splitting',
  'asr',
  // Bridge Phase 1d: a book with no chapter markers, transcribed in windows, gets its
  // chapters from the narration before the transcript is cleaned up.
  'chapter_detecting',
  'sanitizing',
  'qa_sweep',
  'qa_adjudicating',
  'retranscribing',
  // Bridge Phase 3c: a read-along job lines the ebook's sentences up with the transcript.
  'readalong_aligning',
  'markers_normalizing',
  'spelling_research',
  'correcting',
  'fact_pass',
  'synthesizing',
  'auditing',
  'fixing',
  'validating',
  'ready',
  // Every run passes it (a local one only saves its results): worded as saving.
  'contributing',
  'extracting',
  'chapter_mapping',
  'waiting',
  // Bridge Phase 1c: every run writes the book's description as it saves its results.
  'describing',
  'writing',
  'rescanning',
] as const;

export type GenerateStage = (typeof STAGES)[number] | 'working';

const KNOWN_STAGES: ReadonlySet<string> = new Set(STAGES);

/** The Bridge's own saving steps, and the engine stages before `ready`. A generate run
 * saves the chapters it found in the narration long before its end (Bridge Phase 1d),
 * sending these steps with the engine's stage at the time; the save at the end sends
 * them with the stage `done`. */
const SAVE_STEPS: ReadonlySet<string> = new Set(['writing', 'rescanning']);
const BEFORE_READY: ReadonlySet<string> = new Set(STAGES.slice(0, STAGES.indexOf('ready')));

/** The stage a job's progress names (its `step`, always set by the Bridge, else the
 * engine's `stage`), as one the player has words for: an unknown one (a newer Bridge)
 * reads as a generic "Working". A save step sent mid-run (the early chapters save) reads
 * as the engine's stage, never as "Saving the results" hours before the end. */
export function stageOf(progress: { step?: string; stage?: string } | null | undefined) {
  const step = progress?.step;
  const stage = progress?.stage;
  const name =
    step && SAVE_STEPS.has(step) && stage && BEFORE_READY.has(stage) ? stage : step || stage || '';
  return (KNOWN_STAGES.has(name) ? name : 'working') as GenerateStage;
}

/** The park codes the player names, grouped by what the admin would do about them. */
const PARK_REASON: Readonly<Record<string, ParkReason>> = {
  agent_unavailable: 'agent',
  agent_credential_refused: 'agent',
  agent_rate_limited: 'rateLimited',
  budget_exceeded: 'budget',
  book_not_writable: 'notWritable',
  // The Bridge's own park when the library's mapping stops being writable mid-job.
  library_not_writable: 'notWritable',
  asr_unavailable: 'asr',
  asr_decode_timeout: 'asr',
  // No ASR worker is connected, and the Bridge waits for one.
  asr_worker_waiting: 'worker',
  media_tools_unavailable: 'mediaTools',
  markers_not_confident: 'chapters',
  ebook_chapters_not_confident: 'chapters',
  ebook_no_chapters: 'chapters',
  // Bridge Phase 1d: no chapter headings were heard with confidence in the narration.
  chapters_not_detected: 'chaptersNotDetected',
  ebook_unreadable: 'ebook',
  core_needed: 'core',
  core_pending: 'core',
  contrib_unavailable: 'contrib',
  // A generate-and-share job that couldn't ask the server, just before filing, whether
  // the book is still to be shared (Contributions may have been turned off): the Bridge
  // asks again by itself about once a minute and carries on once the server answers.
  share_unconfirmed: 'share',
  manifest_changed: 'changed',
  qa_no_converge: 'review',
  fix_loop_exhausted: 'review',
  spelling_gate_failure: 'review',
  agent_validation_exhausted: 'review',
  supervisor_escalated: 'review',
  supervisor_budget: 'review',
};

export type ParkReason =
  | 'agent'
  | 'rateLimited'
  | 'budget'
  | 'notWritable'
  | 'asr'
  | 'worker'
  | 'mediaTools'
  | 'chapters'
  | 'chaptersNotDetected'
  | 'ebook'
  | 'core'
  | 'contrib'
  | 'share'
  | 'changed'
  | 'review'
  | 'other';

/** A park code as a short reason the player can say; an unknown code is `other`. */
export function parkReason(code: string | undefined): ParkReason {
  return code && Object.hasOwn(PARK_REASON, code) ? PARK_REASON[code] : 'other';
}

/** The park codes the Bridge resumes by itself once they pass, the server's
 * `transientParks` (internal/bridge/jobs.go): the agent's rate limit, a short outage of
 * the agent container, a wait for an ASR worker, and a share it couldn't confirm. */
const TRANSIENT_PARKS: ReadonlySet<string> = new Set([
  'agent_rate_limited',
  'agent_unavailable',
  'asr_worker_waiting',
  'share_unconfirmed',
]);

/** How a job's status reads: its phase, the stage, the counts and ETA when known, the
 * park's reason and when it resumes by itself, the failure's text. */
export type JobStatusView =
  | { phase: 'waiting' | 'stopping' }
  | {
      phase: 'running';
      stage: GenerateStage;
      done?: number;
      total?: number;
      etaSeconds?: number;
    }
  | {
      phase: 'parked';
      reason: ParkReason;
      /** The Bridge's own words for a park code the player doesn't know (`other`), so it
       * says why rather than nothing (server#218); the console shows the same. */
      hint?: string;
      retryAt?: Date;
      /** It resumes by itself (`TRANSIENT_PARKS`), whether or not `retryAt` names when, so
       * there is nothing to fix in the console. By the code, not the reason: `agent` also
       * groups a refused credential. */
      endsByItself: boolean;
    }
  | { phase: 'failed'; error: string };

/** How `job` reads (see {@link JobStatusView}). Counts show only as a sane pair, an ETA
 * only when positive. */
export function jobStatusView(job: BridgeJob): JobStatusView {
  const p = job.progress;
  if (job.state === 'failed') return { phase: 'failed', error: job.error.trim() };
  if (job.cancel_requested) return { phase: 'stopping' };
  if (job.state === 'needs_attention') {
    const retry = p?.park?.retry_at ? new Date(p.park.retry_at) : undefined;
    const code = p?.park?.code;
    const reason = parkReason(code);
    return {
      phase: 'parked',
      reason,
      hint: reason === 'other' ? p?.park?.hint?.trim() || undefined : undefined,
      retryAt: retry && Number.isFinite(retry.getTime()) ? retry : undefined,
      endsByItself: code !== undefined && TRANSIENT_PARKS.has(code),
    };
  }
  if (job.state !== 'running') return { phase: 'waiting' };
  return {
    phase: 'running',
    stage: stageOf(p),
    ...progressCounts(p),
    ...(typeof p?.eta_seconds === 'number' && p.eta_seconds > 0
      ? { etaSeconds: p.eta_seconds }
      : {}),
  };
}

// --- Refusals -----------------------------------------------------------------------

/** The Bridge's refusals the player names, by the server's error code (each one of
 * `API_ERROR_CODES`, so `apiErrorKind` can answer it). */
const REFUSAL_KEY = {
  library_not_writable: 'bridge.generate.notWritable',
  kind_unavailable: 'bridge.generate.unavailable',
  // Bridge Phase 1d: the book's chapters are still being found (a `chapters.detect` job
  // queued or working); a generate job queued after it reuses its transcription.
  detect_open: 'bridge.generate.detectOpen',
  // Bridge Phase 2b: the book's characters and recaps are being shared with the community
  // (a `sidecars.contribute` job queued or working, queued from the console; a queued one
  // held while the module is off never refuses); a generate run would replace what is filed.
  contribute_open: 'bridge.generate.contributeOpen',
  // Bridge Phase 3c: the book's read-along is being made (a `readalong.align` job queued or
  // working); a generate run reuses its transcription after it.
  readalong_open: 'bridge.generate.readalongOpen',
} as const satisfies Partial<Record<ApiErrorCode, string>>;

/** A refusal's words (`REFUSAL_KEY`'s values). */
type RefusalKey = (typeof REFUSAL_KEY)[keyof typeof REFUSAL_KEY];

/** `REFUSAL_KEY` read by any kind `apiErrorKind` answers: a kind it doesn't name is absent. */
const REFUSAL_BY_KIND: Readonly<Partial<Record<ApiErrorKind, RefusalKey>>> = REFUSAL_KEY;

/** The open job kinds the server refuses a generate job for, with the words of the refusal
 * it answers (the server's `refusedWhileOpen` for `sidecars.generate`): a `chapters.detect`
 * job (Bridge Phase 1d, 409 `detect_open`), a `sidecars.contribute` job (Phase 2b, 409
 * `contribute_open`) and a `readalong.align` job (Phase 3c, 409 `readalong_open`). A kind
 * not named here holds nothing back. */
const OPEN_JOB_REFUSAL: Readonly<
  Record<string, (typeof REFUSAL_KEY)['detect_open' | 'contribute_open' | 'readalong_open']>
> = {
  [CHAPTERS_DETECT]: REFUSAL_KEY.detect_open,
  [SIDECARS_CONTRIBUTE]: REFUSAL_KEY.contribute_open,
  [READALONG_ALIGN]: REFUSAL_KEY.readalong_open,
};

/** The refusals about an open job of the refused book (`OPEN_JOB_REFUSAL`'s): their words
 * name that book ("This book's characters and recaps..."). */
const BOOK_REFUSALS: ReadonlySet<RefusalKey> = new Set(Object.values(OPEN_JOB_REFUSAL));

/** A Bridge refusal in the app's words (never the server's): the library it can't write,
 * the kind it doesn't offer, a book whose chapters are still being found or whose
 * characters and recaps are being shared, else `fallback`. `otherBook`: the refused book
 * isn't the one on screen (an earlier book of the series, queued first), so a refusal about
 * its own open job, worded as this book's, reads as `fallback` instead. */
export function bridgeRefusalKey<F extends string>(error: unknown, fallback: F, otherBook = false) {
  const key = REFUSAL_BY_KIND[apiErrorKind(error)];
  return key && !(otherBook && BOOK_REFUSALS.has(key)) ? key : fallback;
}

/** Why Generate is held back, when it is: the Bridge can't write the library (its
 * results would have nowhere to go), the estimate's `open_job` is a kind the server would
 * refuse a generate job for (`OPEN_JOB_REFUSAL`: the book's chapters are still being found,
 * or its characters and recaps are being shared with the community), or its agent is known
 * not to be signed in. Without the Bridge's figures (`figures`) `agent_ready` is only a
 * default, and the server queues the job anyway (it waits for the agent), so an unknown
 * readiness holds nothing back. */
export function blockedReason(
  e: Pick<BridgeEstimate, 'writable' | 'agent_ready' | 'figures' | 'open_job'>,
) {
  if (!e.writable) return REFUSAL_KEY.library_not_writable;
  const kind = e.open_job?.kind;
  if (kind && Object.hasOwn(OPEN_JOB_REFUSAL, kind)) return OPEN_JOB_REFUSAL[kind];
  if (e.figures === true && !e.agent_ready) return 'bridge.generate.agentNotReady' as const;
  return null;
}

/** A figure the estimate quotes, or null for none (null, missing or not a number). */
function figure(v: number | null | undefined): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** What the confirmation quotes for a run (see `runEstimate`). */
export type RunEstimate = {
  /** How many books the run queues (this one and the others it takes with it). */
  books: number;
  /** Transcription hours in all: 0 when none is needed (an ebook), null when not known. */
  asrHours: number | null;
  /** The agent cost in all; null when any book has no estimate. */
  costUsd: number | null;
};

/**
 * What generating would take in all: this book's figures plus each other book's the
 * confirmation queues with it (`others`, the books `queueOrder` adds), so the quote covers
 * every run the button starts. An audio book's 0 transcription hours means "not known" (no
 * figures, or the audio's length unknown), never "none"; another book is always read from
 * its audio.
 */
export function runEstimate(
  e: Pick<BridgeEstimate, 'library_id' | 'path' | 'source' | 'asr_hours' | 'agent_cost_usd'>,
  others: readonly Pick<
    BridgeEstimateBook,
    'library_id' | 'path' | 'asr_hours' | 'agent_cost_usd'
  >[],
): RunEstimate {
  const hoursOf = (v: number | undefined) => {
    const h = figure(v);
    return h !== null && h > 0 ? h : null;
  };
  let asrHours = e.source === 'ebook' ? 0 : hoursOf(e.asr_hours);
  let costUsd = figure(e.agent_cost_usd);
  const rest = others.filter((b) => !sameBook(b, e));
  for (const b of rest) {
    const hours = hoursOf(b.asr_hours);
    asrHours = asrHours === null || hours === null ? null : asrHours + hours;
    const cost = figure(b.agent_cost_usd);
    costUsd = costUsd === null || cost === null ? null : costUsd + cost;
  }
  return { books: rest.length + 1, asrHours, costUsd };
}

// --- The series around the book (server#638) ---------------------------------------
// One rule with the console's generate-model.ts (seriesChoices, seriesChoiceBooks,
// seriesSentence, replaceWarning), its test vectors copied into bridge-model.test.ts. The
// server works out each book's state; the player has no describe offer.

/**
 * The confirmation's choice over the book's series: the missing books before it and then
 * it (`upTo`, the default), every missing book of the list in reading order (`whole`), or
 * the book alone (`just`).
 */
export type SeriesChoice = 'upTo' | 'whole' | 'just';

/** Where a listed book's place in the series starts (a range's start: "3-4" is 3). */
const placeStart = (b: BridgeSeriesBook) => seriesPositionValue(b.series_index) ?? NaN;

/**
 * The series' books split around the confirmation's book, in reading order, and `earlier`:
 * the ones before it that start below its place. A copy at its place, or a single book at
 * a range's start, is listed before it but is never generated first or built on (the
 * server's `earlier` alike).
 */
function aroundCurrent(books: readonly BridgeSeriesBook[]): {
  before: BridgeSeriesBook[];
  earlier: BridgeSeriesBook[];
  current?: BridgeSeriesBook;
  after: BridgeSeriesBook[];
} {
  const at = books.findIndex((b) => b.current);
  if (at < 0) return { before: [], earlier: [], after: [] };
  const current = books[at];
  const before = books.slice(0, at);
  const start = placeStart(current);
  return {
    before,
    earlier: before.filter((b) => !(placeStart(b) >= start)),
    current,
    after: books.slice(at + 1),
  };
}

/** Only a missing book is ever queued (a state a newer server adds never is). */
const missing = (b: BridgeSeriesBook) => b.state === 'missing';

/**
 * The choices worth offering, in order: `upTo` while an earlier book is missing, `whole`
 * while one after it is, and `just` beside either; none when every choice would queue the
 * book alone.
 */
export function seriesChoices(books: readonly BridgeSeriesBook[]): SeriesChoice[] {
  const { earlier, after } = aroundCurrent(books);
  const out: SeriesChoice[] = [];
  if (earlier.some(missing)) out.push('upTo');
  if (after.some(missing)) out.push('whole');
  return out.length ? [...out, 'just'] : [];
}

/** The choice the confirmation starts on: `upTo` when offered, else the book alone. */
export function defaultSeriesChoice(books: readonly BridgeSeriesBook[]): SeriesChoice {
  return seriesChoices(books)[0] === 'upTo' ? 'upTo' : 'just';
}

/**
 * The books a choice queues besides the confirmation's book, in reading order: only
 * missing ones (a book done, with an open generate job, busy with another job or that
 * couldn't be checked is never queued), `upTo` only the earlier ones. The book goes in its
 * place among them (`queueOrder`). `busy` is the busy books the choice passes over (its
 * range's, none for `just`), which the confirmation counts apart.
 */
export function seriesChoiceBooks(
  books: readonly BridgeSeriesBook[],
  choice: SeriesChoice,
): { before: BridgeSeriesBook[]; after: BridgeSeriesBook[]; busy: BridgeSeriesBook[] } {
  const { before, earlier, after } = aroundCurrent(books);
  const inBefore = choice === 'just' ? [] : choice === 'upTo' ? earlier : before;
  const inAfter = choice === 'whole' ? after : [];
  return {
    before: inBefore.filter(missing),
    after: inAfter.filter(missing),
    busy: [...inBefore, ...inAfter].filter((b) => b.state === 'busy'),
  };
}

const SERIES_STATES = [
  'done',
  'queued',
  'generating',
  'waiting',
  'busy',
  'missing',
  'unknown',
] as const;
type KnownSeriesState = (typeof SERIES_STATES)[number];

/** A listed book's state words (a done book's by where its recaps come from), or null for a
 * state a newer server adds. */
export function seriesStateKey(b: Pick<BridgeSeriesBook, 'state' | 'recaps_from'>) {
  if (b.state === 'done' && b.recaps_from === 'community') {
    return 'bridge.generate.series.state.doneCommunity' as const;
  }
  return (SERIES_STATES as readonly string[]).includes(b.state)
    ? (`bridge.generate.series.state.${b.state as KnownSeriesState}` as const)
    : null;
}

/** The series sentence's words (`seriesSentence`). */
export type SeriesSentence = {
  key:
    | 'bridge.generate.series.opens'
    | 'bridge.generate.series.waits'
    | 'bridge.generate.series.first'
    | 'bridge.generate.series.without'
    | 'bridge.generate.series.builds'
    | 'bridge.generate.series.communityOnly'
    | 'bridge.generate.series.busy'
    | 'bridge.generate.series.unchecked';
  values: { book: string; prev: string };
};

/**
 * The one sentence saying what the run builds on, from the nearest earlier book
 * (`aroundCurrent`): an open generate job there means it waits for that book and builds on
 * it; a missing one goes first when the choice queues it, else the book starts without it;
 * a done one is built on, unless its recaps are only the community's and the Bridge can't
 * build on those (the estimate's `can_carryover`, `carryover`): then the book runs as a
 * series opener; one busy with another job isn't generated now, so the book may start
 * without it (it never goes first); one that couldn't be checked (or in a state this
 * player doesn't know) may be missed. No book before it: it opens the series.
 */
export function seriesSentence(
  books: readonly BridgeSeriesBook[],
  choice: SeriesChoice,
  carryover: boolean,
): SeriesSentence {
  const { earlier, current } = aroundCurrent(books);
  const prev = earlier.at(-1);
  const values = { book: current?.series_index ?? '', prev: prev?.series_index ?? '' };
  if (!prev) return { key: 'bridge.generate.series.opens', values };
  switch (prev.state) {
    case 'queued':
    case 'generating':
    case 'waiting':
      return { key: 'bridge.generate.series.waits', values };
    case 'missing':
      return {
        key: choice === 'just' ? 'bridge.generate.series.without' : 'bridge.generate.series.first',
        values,
      };
    case 'busy':
      return { key: 'bridge.generate.series.busy', values };
    case 'done':
      return {
        key:
          prev.recaps_from === 'community' && !carryover
            ? 'bridge.generate.series.communityOnly'
            : 'bridge.generate.series.builds',
        values,
      };
    default:
      return { key: 'bridge.generate.series.unchecked', values };
  }
}

/**
 * The confirmation's warning that a run rewrites files the book has, as a key, or null for
 * none: any generated characters or recaps, and a hand-placed `recaps.json` holding only a
 * summary, which `has.local` doesn't count but `has.files` does (server#616), in words of
 * its own. From an older server (no `files`), `has.local` alone.
 */
export function replaceWarning(e: Pick<BridgeEstimate, 'has'>) {
  const { local, files = local } = e.has;
  if (local.characters || local.recaps || files.characters) {
    return 'bridge.generate.replaces' as const;
  }
  return files.recaps ? ('bridge.generate.replacesSummary' as const) : null;
}
