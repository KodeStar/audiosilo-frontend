import { ApiError } from '@/api/client';
import type { BridgeSeriesBook } from '@/api/types';
import i18n from '@/i18n';
import en from '@/i18n/locales/en.json';
import { ADMIN, bridgeEstimate, bridgeJob, bridgeServer } from '@/testing/bridge-fixtures';

import {
  blockedReason,
  bridgeRefusalKey,
  communityCoverage,
  generateOffer,
  jobStatusView,
  mayGenerate,
  parkReason,
  queueInOrder,
  defaultSeriesChoice,
  queueOrder,
  replaceWarning,
  runEstimate,
  type SeriesChoice,
  seriesChoiceBooks,
  seriesChoices,
  seriesSentence,
  seriesStateKey,
  stageOf,
  statusJob,
} from './bridge-model';

describe('mayGenerate (who sees the action)', () => {
  it('lets an admin generate where the Bridge offers sidecars and metadata is on', () => {
    expect(mayGenerate(ADMIN, bridgeServer())).toBe(true);
  });

  it('never shows it to a non-admin, a household member, a kid or a demo account', () => {
    const server = bridgeServer();
    expect(mayGenerate({ ...ADMIN, role: 'user' }, server)).toBe(false);
    // Members can't be admins today; the gate holds even if one ever were.
    expect(mayGenerate({ ...ADMIN, managed_by: { id: 2, username: 'owner' } }, server)).toBe(false);
    expect(mayGenerate({ ...ADMIN, member_kind: 'kid' }, server)).toBe(false);
    expect(mayGenerate({ ...ADMIN, member_kind: 'grownup' }, server)).toBe(false);
    expect(mayGenerate({ ...ADMIN, is_demo: true }, server)).toBe(false);
    // An ordinary account's null household fields don't count as a member.
    expect(mayGenerate({ ...ADMIN, managed_by: null, member_kind: null }, server)).toBe(true);
  });

  it('needs the bridge flag, the sidecars feature and metadata', () => {
    const caps = bridgeServer().capabilities;
    expect(mayGenerate(ADMIN, bridgeServer({ capabilities: { ...caps, bridge: false } }))).toBe(
      false,
    );
    expect(mayGenerate(ADMIN, bridgeServer({ capabilities: { ...caps, metadata: false } }))).toBe(
      false,
    );
    expect(
      mayGenerate(ADMIN, bridgeServer({ bridge: { version: '0.1.0', features: ['verify'] } })),
    ).toBe(false);
  });

  it('shows nothing for an older server without the flag, or while nothing is known', () => {
    const old = bridgeServer({
      capabilities: {
        admin_ui: true,
        web_player: true,
        transcode: false,
        upload: false,
        websocket: false,
        metadata: true,
      },
      bridge: undefined,
    });
    expect(mayGenerate(ADMIN, old)).toBe(false);
    expect(mayGenerate(ADMIN, undefined)).toBe(false);
    expect(mayGenerate(undefined, bridgeServer())).toBe(false);
    expect(mayGenerate(null, null)).toBe(false);
  });
});

describe('stage labels', () => {
  const STAGES = [
    'inspecting',
    'splitting',
    'asr',
    'chapter_detecting',
    'sanitizing',
    'qa_sweep',
    'qa_adjudicating',
    'retranscribing',
    'markers_normalizing',
    'spelling_research',
    'correcting',
    'fact_pass',
    'synthesizing',
    'auditing',
    'fixing',
    'validating',
    'ready',
    'contributing',
    'extracting',
    'chapter_mapping',
    'waiting',
    'describing',
    'writing',
    'rescanning',
  ];

  it('names every engine stage and Bridge step, each with English words', () => {
    for (const s of STAGES) {
      expect(stageOf({ step: s })).toBe(s);
      expect((en.bridge.stage as Record<string, string>)[stageOf({ step: s })]).toBeTruthy();
    }
  });

  // Every run passes the engine's contributing stage, a local one (all the player asks
  // for) only saving its results: never worded as offering them to the community.
  it('words the contributing stage as saving, not as contributing', () => {
    expect(en.bridge.stage.contributing).not.toMatch(/AudioSilo Meta|contribut/i);
  });

  // Bridge Phase 1d: a generate run saves the chapters it found long before its end; that
  // save's steps come with an engine stage before ready and read as that stage.
  it('words a save mid-run by the engine stage, never as saving the results', () => {
    expect(stageOf({ step: 'writing', stage: 'chapter_detecting' })).toBe('chapter_detecting');
    expect(stageOf({ step: 'rescanning', stage: 'sanitizing' })).toBe('sanitizing');
    expect(stageOf({ step: 'writing', stage: 'validating' })).toBe('validating');
    // An unknown engine stage with the step still reads as the step.
    expect(stageOf({ step: 'writing', stage: 'teleporting' })).toBe('writing');
  });

  it('reads the step first, then the engine stage, and an unknown one as Working', () => {
    expect(stageOf({ step: 'describing', stage: 'validating' })).toBe('describing');
    expect(stageOf({ step: 'writing', stage: 'contributing' })).toBe('writing');
    expect(stageOf({ step: 'rescanning', stage: 'done' })).toBe('rescanning');
    expect(stageOf({ stage: 'auditing' })).toBe('auditing');
    expect(stageOf({ step: 'teleporting' })).toBe('working');
    expect(stageOf(null)).toBe('working');
    expect(en.bridge.stage.working).toBe('Working');
  });
});

describe('parkReason', () => {
  it('groups the park codes into reasons the player can say, and the rest as other', () => {
    expect(parkReason('agent_unavailable')).toBe('agent');
    expect(parkReason('asr_worker_waiting')).toBe('worker');
    expect(parkReason('budget_exceeded')).toBe('budget');
    expect(parkReason('agent_credential_refused')).toBe('agent');
    expect(parkReason('book_not_writable')).toBe('notWritable');
    // The Bridge's own park when the library stops being writable mid-job.
    expect(parkReason('library_not_writable')).toBe('notWritable');
    expect(parkReason('ebook_no_chapters')).toBe('chapters');
    expect(parkReason('chapters_not_detected')).toBe('chaptersNotDetected');
    expect(parkReason('qa_no_converge')).toBe('review');
    expect(parkReason('core_needed')).toBe('core');
    expect(parkReason('share_unconfirmed')).toBe('share');
    expect(parkReason('a_new_code')).toBe('other');
    expect(parkReason(undefined)).toBe('other');
    // A code that names an Object member is no reason either.
    expect(parkReason('constructor')).toBe('other');
    expect(parkReason('toString')).toBe('other');
  });
});

describe('jobStatusView', () => {
  it('reads a running job: the stage, the counts and the time left', () => {
    const job = bridgeJob({
      progress: { step: 'asr', done: 12, total: 40, eta_seconds: 5400 },
    });
    expect(jobStatusView(job)).toEqual({
      phase: 'running',
      stage: 'asr',
      done: 12,
      total: 40,
      etaSeconds: 5400,
    });
  });

  it('drops counts that make no sense and an ETA that is not positive', () => {
    const job = bridgeJob({ progress: { step: 'asr', done: 50, total: 40, eta_seconds: 0 } });
    expect(jobStatusView(job)).toEqual({ phase: 'running', stage: 'asr' });
  });

  it('reads queued and claimed as waiting, and a cancel in flight as stopping', () => {
    expect(jobStatusView(bridgeJob({ state: 'queued' }))).toEqual({ phase: 'waiting' });
    expect(jobStatusView(bridgeJob({ state: 'claimed' }))).toEqual({ phase: 'waiting' });
    expect(jobStatusView(bridgeJob({ cancel_requested: true }))).toEqual({ phase: 'stopping' });
  });

  it('reads a park as its reason, with when it resumes by itself', () => {
    const job = bridgeJob({
      state: 'needs_attention',
      error: 'agent unavailable',
      progress: {
        step: 'synthesizing',
        park: { code: 'agent_rate_limited', retry_at: '2026-10-15T14:05:00Z' },
      },
    });
    expect(jobStatusView(job)).toEqual({
      phase: 'parked',
      reason: 'rateLimited',
      retryAt: new Date('2026-10-15T14:05:00Z'),
      endsByItself: true,
    });
    expect(
      jobStatusView(bridgeJob({ state: 'needs_attention', progress: { park: { code: 'x' } } })),
    ).toEqual({ phase: 'parked', reason: 'other', retryAt: undefined, endsByItself: false });
  });

  // The server's transientParks: the parks the Bridge resumes once they pass, each one a
  // reason the player can say. A refused credential shares the agent's reason but waits
  // for a person.
  it('says which parks end by themselves, as the server counts them', () => {
    const parked = (code?: string) =>
      jobStatusView(
        bridgeJob({ state: 'needs_attention', progress: { park: code ? { code } : undefined } }),
      );
    for (const code of [
      'agent_rate_limited',
      'agent_unavailable',
      'asr_worker_waiting',
      'share_unconfirmed',
    ]) {
      const view = parked(code);
      expect(view).toMatchObject({ phase: 'parked', endsByItself: true });
      expect(view).not.toMatchObject({ reason: 'other' });
    }
    for (const code of ['agent_credential_refused', 'budget_exceeded', 'a_new_code', undefined]) {
      expect(parked(code)).toMatchObject({ phase: 'parked', endsByItself: false });
    }
  });

  // server#218: a park code the player doesn't know says the Bridge's own words; a known
  // one keeps the player's.
  it("reads an unknown park with the Bridge's hint, a known one in the player's words", () => {
    const parked = (code: string) =>
      jobStatusView(
        bridgeJob({
          state: 'needs_attention',
          progress: { park: { code, hint: ' The disk is full. Free some space. ' } },
        }),
      );
    expect(parked('disk_full')).toEqual({
      phase: 'parked',
      reason: 'other',
      hint: 'The disk is full. Free some space.',
      retryAt: undefined,
      endsByItself: false,
    });
    expect(parked('budget_exceeded')).toEqual({
      phase: 'parked',
      reason: 'budget',
      retryAt: undefined,
      endsByItself: false,
    });
  });

  it('reads a failure as its error', () => {
    expect(jobStatusView(bridgeJob({ state: 'failed', error: ' disk full ' }))).toEqual({
      phase: 'failed',
      error: 'disk full',
    });
  });
});

describe('statusJob and generateOffer', () => {
  const open = bridgeJob({ id: 2, state: 'running' });

  it('shows the newest generate job while open or once failed, never a finished one', () => {
    expect(statusJob([open])).toBe(open);
    const failed = bridgeJob({ id: 3, state: 'failed' });
    expect(statusJob([open, failed])).toBe(failed);
    expect(statusJob([open, bridgeJob({ id: 4, state: 'done' })])).toBeUndefined();
    expect(statusJob([open, bridgeJob({ id: 4, state: 'cancelled' })])).toBeUndefined();
    expect(statusJob([bridgeJob({ kind: 'bridge.verify' })])).toBeUndefined();
  });

  it('lets a failed job give way to the covered line once the community has both', () => {
    const failed = bridgeJob({ id: 3, state: 'failed' });
    expect(statusJob([failed], true)).toBeUndefined();
    expect(statusJob([failed], false)).toBe(failed);
    // An open job still shows over the line: it can be cancelled.
    expect(statusJob([open], true)).toBe(open);
  });

  const base = {
    allowed: true,
    metaKnown: true,
    jobsKnown: true,
    showsJob: false,
  };

  it('offers Generate for a book with no characters or recaps at all', () => {
    expect(generateOffer({ ...base, content: undefined })).toBe('generate');
    expect(generateOffer({ ...base, content: { characters: [], recaps: [] } })).toBe('generate');
  });

  // The one offer rule (Bridge Phase 1e, shared with the console): a dimension is the
  // community's when it is there and was not generated here.
  const C = [{}];
  it.each([
    // [case, content, offer]
    ['community both', { characters: C, recaps: C }, 'covered'],
    [
      'community both, old generated flags masked',
      { characters: C, recaps: C, generated: { description: true } },
      'covered',
    ],
    // Also a generated file the community masks: it never reaches /meta, so no mark.
    ['community characters only', { characters: C }, 'generate'],
    ['community recaps only', { recaps: C }, 'generate'],
    [
      'community characters, generated recaps',
      { characters: C, recaps: C, generated: { recaps: true } },
      'regenerate',
    ],
    [
      'generated characters, community recaps',
      { characters: C, recaps: C, generated: { characters: true } },
      'regenerate',
    ],
    ['generated recaps only', { recaps: C, generated: { recaps: true } }, 'regenerate'],
    [
      'generated both',
      { characters: C, recaps: C, generated: { characters: true, recaps: true } },
      'regenerate',
    ],
    ['neither', {}, 'generate'],
    // A generated whole-book summary alone is no recaps (server#218): `generated.recaps`
    // marks it, but no list shows, as the console's `has.local.recaps` is false for it.
    [
      'generated summary only',
      { recaps: [], generated: { recaps: true, recap_summary: true } },
      'generate',
    ],
    [
      'community characters, generated summary only',
      { characters: C, generated: { recaps: true, recap_summary: true } },
      'generate',
    ],
  ] as const)('%s', (_label, content, offer) => {
    expect(generateOffer({ ...base, content })).toBe(offer);
  });

  it('offers nothing before the metadata and jobs are known, while a job shows, or when not allowed', () => {
    expect(generateOffer({ ...base, metaKnown: false, content: undefined })).toBeNull();
    expect(generateOffer({ ...base, jobsKnown: false, content: undefined })).toBeNull();
    expect(generateOffer({ ...base, showsJob: true, content: undefined })).toBeNull();
    expect(generateOffer({ ...base, allowed: false, content: undefined })).toBeNull();
  });

  it('reads community coverage per dimension, never from generated lists', () => {
    expect(communityCoverage(undefined)).toEqual({ characters: false, recaps: false });
    expect(communityCoverage({ characters: [{}], recaps: [] })).toEqual({
      characters: true,
      recaps: false,
    });
    expect(
      communityCoverage({ characters: [{}], recaps: [{}], generated: { characters: true } }),
    ).toEqual({ characters: false, recaps: true });
  });
});

describe('queueOrder and queueInOrder', () => {
  const current = { library_id: 1, path: 'Saga/Book 3' };
  const earlier = [
    {
      library_id: 1,
      path: 'Saga/Book 1',
      title: 'Book 1',
      series_index: '1',
      asr_hours: 1.5,
      agent_cost_usd: 10,
    },
    {
      library_id: 1,
      path: 'Saga/Book 2',
      title: 'Book 2',
      series_index: '2',
      asr_hours: 1.5,
      agent_cost_usd: 10,
    },
  ];

  it('queues the earlier books first, in reading order, then this one, then the later ones', () => {
    expect(queueOrder(current, earlier)).toEqual([
      { library_id: 1, path: 'Saga/Book 1' },
      { library_id: 1, path: 'Saga/Book 2' },
      current,
    ]);
    const later = [{ ...earlier[0], path: 'Saga/Book 4' }];
    expect(queueOrder(current, earlier, later)).toEqual([
      { library_id: 1, path: 'Saga/Book 1' },
      { library_id: 1, path: 'Saga/Book 2' },
      current,
      { library_id: 1, path: 'Saga/Book 4' },
    ]);
  });

  it('queues only this one with nothing chosen, and never this one twice', () => {
    expect(queueOrder(current, [])).toEqual([current]);
    const self = { ...earlier[0], path: current.path };
    expect(queueOrder(current, [self], [self])).toEqual([current]);
  });

  it('queues one after another, each waiting for the one before', async () => {
    const calls: string[] = [];
    let inFlight = 0;
    const queue = jest.fn(async (b: { path: string }) => {
      inFlight += 1;
      expect(inFlight).toBe(1);
      calls.push(b.path);
      await Promise.resolve();
      inFlight -= 1;
      return bridgeJob({ path: b.path });
    });
    const out = await queueInOrder(queueOrder(current, earlier), queue);
    expect(calls).toEqual(['Saga/Book 1', 'Saga/Book 2', 'Saga/Book 3']);
    expect(out.queued.map((j) => j.path)).toEqual(calls);
    expect(out.error).toBeUndefined();
  });

  it('stops at the first refusal, keeping what was queued before it', async () => {
    const refusal = new Error('409');
    const queue = jest.fn(async (b: { path: string }) => {
      if (b.path === 'Saga/Book 2') throw refusal;
      return bridgeJob({ path: b.path });
    });
    const out = await queueInOrder(queueOrder(current, earlier), queue);
    expect(queue).toHaveBeenCalledTimes(2);
    expect(out.queued.map((j) => j.path)).toEqual(['Saga/Book 1']);
    expect(out.error).toBe(refusal);
  });
});

describe('bridgeRefusalKey and blockedReason', () => {
  const refusal = (code: string) => new ApiError(409, 'refused', code);

  it("names the Bridge's refusals in the app's words, else the fallback", () => {
    expect(bridgeRefusalKey(refusal('library_not_writable'), 'x.fallback')).toBe(
      'bridge.generate.notWritable',
    );
    expect(bridgeRefusalKey(refusal('kind_unavailable'), 'x.fallback')).toBe(
      'bridge.generate.unavailable',
    );
    expect(bridgeRefusalKey(refusal('detect_open'), 'x.fallback')).toBe(
      'bridge.generate.detectOpen',
    );
    expect(bridgeRefusalKey(refusal('contribute_open'), 'x.fallback')).toBe(
      'bridge.generate.contributeOpen',
    );
    expect(bridgeRefusalKey(refusal('readalong_open'), 'x.fallback')).toBe(
      'bridge.generate.readalongOpen',
    );
    // A code the app doesn't name (a newer server's) falls back, never a missing key.
    expect(bridgeRefusalKey(refusal('some_newer_code'), 'x.fallback')).toBe('x.fallback');
    // One it knows but Generate never answers falls back too.
    expect(bridgeRefusalKey(refusal('generate_open'), 'x.fallback')).toBe('x.fallback');
    expect(bridgeRefusalKey(new Error('offline'), 'x.fallback')).toBe('x.fallback');
  });

  // An earlier book of the series, queued first, refused for an open job of its own: those
  // words name the book refused, and the one on screen isn't it.
  it("never words another book's open-job refusal as this book's", () => {
    for (const code of ['detect_open', 'contribute_open', 'readalong_open'])
      expect(bridgeRefusalKey(refusal(code), 'x.fallback', true)).toBe('x.fallback');
    // The library's and the Bridge's refusals are the same for every book.
    expect(bridgeRefusalKey(refusal('library_not_writable'), 'x.fallback', true)).toBe(
      'bridge.generate.notWritable',
    );
    expect(bridgeRefusalKey(refusal('kind_unavailable'), 'x.fallback', true)).toBe(
      'bridge.generate.unavailable',
    );
  });

  // Bridge Phase 1d: while a chapters.detect job is queued or working the server refuses a
  // generate job (409 detect_open), and its estimate names that job as `open_job`.
  it("holds Generate back while the book's chapters are still being found", () => {
    const detect = bridgeJob({ kind: 'chapters.detect', state: 'running' });
    expect(
      blockedReason({ writable: true, agent_ready: true, figures: true, open_job: detect }),
    ).toBe('bridge.generate.detectOpen');
    // The book's own open generate job holds nothing back here (its status shows instead).
    expect(
      blockedReason({ writable: true, agent_ready: true, figures: true, open_job: bridgeJob() }),
    ).toBeNull();
    // A library it can't write is still the first reason.
    expect(
      blockedReason({ writable: false, agent_ready: true, figures: true, open_job: detect }),
    ).toBe('bridge.generate.notWritable');
  });

  // Bridge Phase 3c: while a readalong.align job is queued or working the server refuses a
  // generate job (409 readalong_open), and the estimate names it as `open_job`.
  it("holds Generate back while the book's read-along is being made", () => {
    const align = bridgeJob({ kind: 'readalong.align', state: 'running' });
    expect(
      blockedReason({ writable: true, agent_ready: true, figures: true, open_job: align }),
    ).toBe('bridge.generate.readalongOpen');
  });

  // Bridge Phase 2b: while a sidecars.contribute job (queued from the console) is queued or
  // working the server refuses a generate job (409 contribute_open), and the estimate names
  // it as `open_job`.
  it("holds Generate back while the book's characters and recaps are being shared", () => {
    const contribute = bridgeJob({ kind: 'sidecars.contribute', state: 'queued' });
    expect(
      blockedReason({ writable: true, agent_ready: true, figures: true, open_job: contribute }),
    ).toBe('bridge.generate.contributeOpen');
    expect(
      blockedReason({ writable: false, agent_ready: true, figures: true, open_job: contribute }),
    ).toBe('bridge.generate.notWritable');
    // An open job of a kind the player doesn't know holds nothing back (the server decides).
    expect(
      blockedReason({
        writable: true,
        agent_ready: true,
        figures: true,
        open_job: bridgeJob({ kind: 'some.future_kind', state: 'queued' }),
      }),
    ).toBeNull();
  });

  it('holds Generate back for an unwritable library, then an agent known not ready', () => {
    expect(blockedReason({ writable: false, agent_ready: false, figures: true })).toBe(
      'bridge.generate.notWritable',
    );
    expect(blockedReason({ writable: true, agent_ready: false, figures: true })).toBe(
      'bridge.generate.agentNotReady',
    );
    expect(blockedReason({ writable: true, agent_ready: true, figures: true })).toBeNull();
  });

  // Without the Bridge's figures agent_ready is only a default: the server queues the job
  // anyway (it waits for the agent), so nothing is held back on a guess.
  it('holds nothing back on an agent readiness that is not known', () => {
    expect(blockedReason({ writable: true, agent_ready: false, figures: false })).toBeNull();
    expect(blockedReason({ writable: true, agent_ready: false })).toBeNull();
    expect(blockedReason({ writable: false, agent_ready: false })).toBe(
      'bridge.generate.notWritable',
    );
  });
});

describe('runEstimate (what the confirmation quotes)', () => {
  const earlier = [
    {
      library_id: 1,
      path: 'Saga/Book 1',
      title: 'Book 1',
      series_index: '1',
      asr_hours: 1.5,
      agent_cost_usd: 10,
    },
    {
      library_id: 1,
      path: 'Saga/Book 2',
      title: 'Book 2',
      series_index: '2',
      asr_hours: 1.25,
      agent_cost_usd: 8.5,
    },
  ];
  const estimate = bridgeEstimate({ path: 'Saga/Book 3' });

  it('quotes every run the button queues: this book and the others', () => {
    expect(runEstimate(estimate, earlier)).toEqual({ books: 3, asrHours: 5.25, costUsd: 34.5 });
  });

  it('quotes this book alone with nothing else chosen, and never counts it twice', () => {
    expect(runEstimate(estimate, [])).toEqual({ books: 1, asrHours: 2.5, costUsd: 16 });
    const self = { ...earlier[0], path: 'Saga/Book 3' };
    expect(runEstimate(estimate, [self])).toEqual({
      books: 1,
      asrHours: 2.5,
      costUsd: 16,
    });
  });

  it('reads an audio book with no transcription figure as not known, never as none', () => {
    expect(runEstimate(bridgeEstimate({ asr_hours: 0 }), []).asrHours).toBeNull();
    expect(runEstimate(bridgeEstimate({ source: 'ebook', asr_hours: 0 }), []).asrHours).toBe(0);
    // Another book is read from its audio: one without a figure makes the whole unknown.
    const unknown = [{ ...earlier[0], asr_hours: 0 }];
    expect(runEstimate(estimate, unknown).asrHours).toBeNull();
  });

  it('has no cost estimate when any book has none', () => {
    expect(runEstimate(bridgeEstimate({ agent_cost_usd: null }), []).costUsd).toBeNull();
    const unknown = [{ ...earlier[0], agent_cost_usd: null }];
    expect(runEstimate(estimate, unknown).costUsd).toBeNull();
  });
});

// The console's vectors (audiosilo-server admin-ui generate-model.test.ts, "the series in
// the generate dialog"), copied: one rule in both clients. The console's describe offer has
// no player side.
describe('the series in the confirmation (server#638)', () => {
  const sb = (index: string, over: Partial<BridgeSeriesBook> = {}): BridgeSeriesBook => ({
    library_id: 1,
    path: `S/${index}`,
    title: index,
    series_index: index,
    asr_hours: 1,
    agent_cost_usd: 1,
    state: 'missing',
    ...over,
  });
  const cur = (over: Partial<BridgeSeriesBook> = {}) => sb('3', { current: true, ...over });
  const paths = (books: readonly BridgeSeriesBook[]) => books.map((b) => b.path);
  const sentence = (
    books: BridgeSeriesBook[],
    choice: SeriesChoice = 'upTo',
    carryover = false,
  ) => {
    const p = seriesSentence(books, choice, carryover);
    return i18n.t(p.key, p.values);
  };

  it('offers up to here while an earlier book is missing, the whole series while a later one is, and the book alone beside them', () => {
    const books = [
      sb('1', { state: 'done', recaps_from: 'generated' }),
      sb('2'),
      cur(),
      sb('4'),
      sb('5', { state: 'unknown' }),
    ];
    expect(seriesChoices(books)).toEqual(['upTo', 'whole', 'just']);
    expect(defaultSeriesChoice(books)).toBe('upTo');
    expect(seriesChoices([sb('2', { state: 'queued' }), cur(), sb('4')])).toEqual([
      'whole',
      'just',
    ]);
    expect(defaultSeriesChoice([sb('2', { state: 'queued' }), cur(), sb('4')])).toBe('just');
    expect(seriesChoices([sb('2'), cur()])).toEqual(['upTo', 'just']);
    // Nothing else missing: no choice at all.
    expect(
      seriesChoices([sb('2', { state: 'generating' }), cur(), sb('4', { state: 'done' })]),
    ).toEqual([]);
    expect(seriesChoices([])).toEqual([]);
  });

  it('queues only missing books, around this one, in reading order', () => {
    const books = [
      sb('1'),
      sb('1.5', { state: 'queued', job_id: 4 }),
      sb('2', { state: 'waiting', job_id: 5 }),
      sb('2.5', { state: 'unknown' }),
      sb('2.7', { state: 'done', recaps_from: 'community' }),
      cur(),
      sb('4'),
      sb('5', { state: 'generating', job_id: 6 }),
      sb('6'),
      // A state a newer server adds is never queued either.
      sb('7', { state: 'archived' }),
    ];
    const up = seriesChoiceBooks(books, 'upTo');
    expect([paths(up.before), paths(up.after)]).toEqual([['S/1'], []]);
    const whole = seriesChoiceBooks(books, 'whole');
    expect([paths(whole.before), paths(whole.after)]).toEqual([['S/1'], ['S/4', 'S/6']]);
    const just = seriesChoiceBooks(books, 'just');
    expect([paths(just.before), paths(just.after)]).toEqual([[], []]);
    // The queue: the chosen earlier books, this one in its place, then the later ones.
    const current = { library_id: 1, path: 'S/3' };
    expect(queueOrder(current, whole.before, whole.after).map((b) => b.path)).toEqual([
      'S/1',
      'S/3',
      'S/4',
      'S/6',
    ]);
  });

  it('never queues a busy book under any choice, and counts the ones a choice passes over', () => {
    const books = [
      sb('1', { state: 'busy' }),
      sb('2'),
      sb('2.5', { state: 'busy' }),
      cur(),
      sb('4', { state: 'busy' }),
      sb('5'),
    ];
    expect(seriesChoices(books)).toEqual(['upTo', 'whole', 'just']);
    const up = seriesChoiceBooks(books, 'upTo');
    expect([paths(up.before), paths(up.after), paths(up.busy)]).toEqual([
      ['S/2'],
      [],
      ['S/1', 'S/2.5'],
    ]);
    const whole = seriesChoiceBooks(books, 'whole');
    expect([paths(whole.before), paths(whole.after), paths(whole.busy)]).toEqual([
      ['S/2'],
      ['S/5'],
      ['S/1', 'S/2.5', 'S/4'],
    ]);
    const just = seriesChoiceBooks(books, 'just');
    expect([paths(just.before), paths(just.after), paths(just.busy)]).toEqual([[], [], []]);
    // Busy books alone: nothing to choose, and none is ever queued.
    const allBusy = [sb('2', { state: 'busy' }), cur(), sb('4', { state: 'busy' })];
    expect(seriesChoices(allBusy)).toEqual([]);
    expect(defaultSeriesChoice(allBusy)).toBe('just');
    for (const choice of ['upTo', 'whole', 'just'] as const) {
      const { before, after } = seriesChoiceBooks(allBusy, choice);
      expect([...before, ...after]).toEqual([]);
    }
  });

  it('never takes a copy at its place, or a single book at a range start, as an earlier book', () => {
    // A copy of book 3 listed before it by path: not offered up to here, not built on.
    const copy = [sb('2', { state: 'done', recaps_from: 'generated' }), sb('3 copy'), cur()];
    copy[1].series_index = '3';
    expect(seriesChoices(copy)).toEqual([]);
    expect(paths(seriesChoiceBooks(copy, 'upTo').before)).toEqual([]);
    expect(sentence(copy)).toBe('Book 3 builds on book 2.');
    // Book 3 before the omnibus 3-4: the omnibus opens with it.
    const omnibus = [sb('2'), sb('3'), sb('3-4', { current: true })];
    expect(seriesChoices(omnibus)).toEqual(['upTo', 'just']);
    expect(paths(seriesChoiceBooks(omnibus, 'upTo').before)).toEqual(['S/2']);
    expect(sentence(omnibus)).toBe('Book 2 goes first; book 3-4 waits for it and builds on it.');
  });

  it('says in one sentence what the run builds on, from the nearest book before it', () => {
    expect(sentence([cur(), sb('4')])).toBe('Book 3 opens the series.');
    for (const state of ['queued', 'generating', 'waiting'] as const) {
      expect(sentence([sb('1'), sb('2', { state }), cur()])).toBe(
        'Book 3 will wait for book 2 and build on it.',
      );
    }
    expect(sentence([sb('2'), cur()], 'upTo')).toBe(
      'Book 2 goes first; book 3 waits for it and builds on it.',
    );
    expect(sentence([sb('2'), cur(), sb('4')], 'whole')).toBe(
      'Book 2 goes first; book 3 waits for it and builds on it.',
    );
    expect(sentence([sb('2'), cur()], 'just')).toBe(
      "Book 3 starts without book 2, so its recaps won't know what happened there.",
    );
    expect(sentence([sb('2', { state: 'done', recaps_from: 'generated' }), cur()])).toBe(
      'Book 3 builds on book 2.',
    );
    // Community recaps only: an opener, unless the Bridge builds on them.
    const community = [sb('2', { state: 'done', recaps_from: 'community' }), cur()];
    expect(sentence(community)).toBe(
      "Book 3 starts fresh: book 2's recaps are the community's, and the Bridge has no notes of it to build on.",
    );
    expect(sentence(community, 'upTo', true)).toBe('Book 3 builds on book 2.');
    expect(sentence([sb('2', { state: 'unknown' }), cur()])).toBe(
      "Book 2 couldn't be checked, so book 3 may start without it.",
    );
    // A state this player doesn't know reads as one that couldn't be checked.
    expect(sentence([sb('2', { state: 'archived' }), cur()])).toBe(
      "Book 2 couldn't be checked, so book 3 may start without it.",
    );
    // A busy book never goes first, whatever the choice.
    for (const choice of ['upTo', 'whole', 'just'] as const) {
      expect(sentence([sb('1'), sb('2', { state: 'busy' }), cur(), sb('4')], choice)).toBe(
        "Book 2 is busy with another job and isn't generated now, so book 3 may start without it.",
      );
    }
  });

  it("words each listed book's state, a done book's by where its recaps come from, and none for a state this player doesn't know", () => {
    expect(seriesStateKey({ state: 'done', recaps_from: 'generated' })).toBe(
      'bridge.generate.series.state.done',
    );
    expect(seriesStateKey({ state: 'done', recaps_from: 'community' })).toBe(
      'bridge.generate.series.state.doneCommunity',
    );
    for (const state of ['queued', 'generating', 'waiting', 'busy', 'missing', 'unknown']) {
      const key = seriesStateKey({ state });
      expect(key).toBe(`bridge.generate.series.state.${state}`);
      expect(i18n.exists(key!)).toBe(true);
    }
    expect(seriesStateKey({ state: 'archived' })).toBeNull();
  });

  it('warns a run rewrites what the book has, a summary-only recaps.json in words of its own (server#616)', () => {
    const none = { characters: false, recaps: false, description: false };
    const has = (local: typeof none, files?: typeof none) =>
      bridgeEstimate({ has: { community: none, local, ...(files ? { files } : {}) } });
    expect(replaceWarning(has(none, none))).toBeNull();
    expect(replaceWarning(has({ ...none, characters: true }))).toBe('bridge.generate.replaces');
    expect(replaceWarning(has({ ...none, recaps: true }, { ...none, recaps: true }))).toBe(
      'bridge.generate.replaces',
    );
    expect(replaceWarning(has(none, { ...none, characters: true }))).toBe(
      'bridge.generate.replaces',
    );
    expect(replaceWarning(has(none, { ...none, recaps: true }))).toBe(
      'bridge.generate.replacesSummary',
    );
    // An older server (no files): has.local alone.
    expect(replaceWarning(has(none))).toBeNull();
  });
});
