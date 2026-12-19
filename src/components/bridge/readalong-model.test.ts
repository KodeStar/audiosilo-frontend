import { ApiError } from '@/api/client';
import { READALONG_ALIGN } from '@/lib/bridge-jobs';
import {
  bridgeJob,
  NARRATION_EBOOK,
  narrationEstimate,
  readalongEstimate,
  TRANSCRIPT_UNTIL,
} from '@/testing/bridge-fixtures';

import {
  readalongBlockKey,
  readalongFromNarration,
  readalongOffer,
  readalongRefusalKey,
  readalongStatusJob,
  readalongTranscriptKey,
} from './readalong-model';

const job = (over: Parameters<typeof bridgeJob>[0]) =>
  bridgeJob({ kind: READALONG_ALIGN, ...over });

describe('readalongStatusJob', () => {
  it("shows the newest read-along job while open or once failed, never another kind's", () => {
    expect(readalongStatusJob([job({ id: 2, state: 'queued' })])?.id).toBe(2);
    expect(readalongStatusJob([job({ id: 3, state: 'failed' })])?.id).toBe(3);
    expect(readalongStatusJob([job({ state: 'done' })])).toBeUndefined();
    expect(readalongStatusJob([job({ state: 'cancelled' })])).toBeUndefined();
    expect(readalongStatusJob([bridgeJob({ state: 'running' })])).toBeUndefined();
  });
});

describe('readalongOffer', () => {
  const base = { allowed: true, canMake: true, jobsKnown: true, showsJob: false };
  it('offers it once the jobs are known, with no status showing, for a book it can be made for', () => {
    expect(readalongOffer(base)).toBe(true);
    expect(readalongOffer({ ...base, allowed: false })).toBe(false);
    expect(readalongOffer({ ...base, canMake: false })).toBe(false);
    expect(readalongOffer({ ...base, jobsKnown: false })).toBe(false);
    expect(readalongOffer({ ...base, showsJob: true })).toBe(false);
  });
});

describe('readalongBlockKey', () => {
  const e = { ebook: { path: 'a.epub', size: 1 }, writable: true };
  it('holds nothing back for a writable book with an ebook and no open job', () => {
    expect(readalongBlockKey(e)).toBeNull();
    // A finished job of its own holds nothing back.
    expect(readalongBlockKey({ ...e, open_job: job({ state: 'done' }) })).toBeNull();
  });
  it('holds back on its own open read-along job too', () => {
    expect(readalongBlockKey({ ...e, open_job: job({ state: 'running' }) })).toBe(
      'bridge.readalong.readalongOpen',
    );
    expect(readalongBlockKey({ ...e, ebook: null })).toBe('bridge.readalong.noEbook');
  });
  it('names the refusal the server would answer', () => {
    expect(readalongBlockKey({ ...e, writable: false })).toBe('bridge.generate.notWritable');
    expect(readalongBlockKey({ ...e, open_job: bridgeJob() })).toBe(
      'bridge.readalong.generateOpen',
    );
    expect(
      readalongBlockKey({
        ...e,
        open_job: bridgeJob({ kind: 'chapters.detect', state: 'queued' }),
      }),
    ).toBe('bridge.readalong.detectOpen');
    // An ended job of those kinds holds nothing back; an unknown kind neither.
    expect(readalongBlockKey({ ...e, open_job: bridgeJob({ state: 'done' }) })).toBeNull();
    expect(
      readalongBlockKey({ ...e, open_job: bridgeJob({ kind: 'sidecars.contribute' }) }),
    ).toBeNull();
  });
});

describe('readalongBlockKey from the narration (Phase 3d)', () => {
  it('holds nothing back for a book with no ebook whose read-along is made from the narration', () => {
    expect(readalongBlockKey(narrationEstimate())).toBeNull();
    // Nor for its narration ebook, made again with the switch still on.
    expect(readalongBlockKey(narrationEstimate({ ebook: NARRATION_EBOOK }))).toBeNull();
  });

  it("holds a book with no ebook back when it isn't, and a narration ebook in its own words", () => {
    expect(readalongBlockKey(narrationEstimate({ from_narration: false }), true)).toBe(
      'bridge.readalong.noEbook',
    );
    const off = narrationEstimate({ ebook: NARRATION_EBOOK, from_narration: false });
    expect(readalongBlockKey(off, true)).toBe('bridge.readalong.narrationOff');
    // A Bridge that makes none from the narration is refused the same way, the switch on:
    // its library's switch is not the reason.
    expect(readalongBlockKey(off)).toBe('bridge.readalong.noEbook');
  });

  it('still names the other refusals for a read-along made from the narration', () => {
    expect(readalongBlockKey(narrationEstimate({ writable: false }))).toBe(
      'bridge.generate.notWritable',
    );
    expect(readalongBlockKey(narrationEstimate({ open_job: bridgeJob() }))).toBe(
      'bridge.readalong.generateOpen',
    );
  });

  it('reads a 3c-era estimate with neither field as before', () => {
    expect(readalongBlockKey(readalongEstimate())).toBeNull();
    expect(readalongBlockKey(readalongEstimate({ ebook: null }))).toBe('bridge.readalong.noEbook');
  });
});

describe('readalongFromNarration', () => {
  it('speaks of the narration when the job makes the ebook or the book has one made', () => {
    expect(readalongFromNarration(narrationEstimate())).toBe(true);
    expect(readalongFromNarration(readalongEstimate({ ebook: NARRATION_EBOOK }))).toBe(true);
    expect(readalongFromNarration(readalongEstimate())).toBe(false);
    expect(readalongFromNarration(readalongEstimate({ ebook: null }))).toBe(false);
  });
});

describe('readalongTranscriptKey', () => {
  it('says none while the Bridge keeps the transcript, until when it can', () => {
    expect(readalongTranscriptKey(narrationEstimate())).toEqual({
      key: 'bridge.readalong.keptUntil',
      until: TRANSCRIPT_UNTIL,
    });
    expect(
      readalongTranscriptKey(narrationEstimate({ transcripts: { held: true, until: null } })),
    ).toEqual({ key: 'bridge.readalong.kept' });
    expect(
      readalongTranscriptKey(narrationEstimate({ transcripts: { held: true, until: 'soon' } })),
    ).toEqual({ key: 'bridge.readalong.kept' });
  });

  it('says it transcribes, up to the whole audio, when the Bridge keeps none', () => {
    const again = narrationEstimate({ transcripts: { held: false, until: null } });
    // server#705: never "again" for a book not known to have been transcribed.
    expect(readalongTranscriptKey(again)).toEqual({
      key: 'bridge.readalong.transcribes',
      seconds: 3.5 * 3600,
    });
    // Made before: a read-along the book has, or an ebook written from its narration.
    for (const made of [
      { ...again, readalong: { state: 'stale' as const } },
      { ...again, ebook: NARRATION_EBOOK },
    ]) {
      expect(readalongTranscriptKey(made)).toEqual({
        key: 'bridge.readalong.again',
        seconds: 3.5 * 3600,
      });
    }
    expect(readalongTranscriptKey({ ...again, figures: false })).toEqual({
      key: 'bridge.generate.noEstimate',
    });
    expect(readalongTranscriptKey({ ...again, asr_hours: 0 })).toEqual({
      key: 'bridge.generate.noEstimate',
    });
  });

  it('reads a transcript not known (null, or a 3c-era estimate) as before', () => {
    for (const e of [readalongEstimate(), narrationEstimate({ transcripts: null })]) {
      expect(readalongTranscriptKey(e)).toEqual({
        key: 'bridge.readalong.upTo',
        seconds: 3.5 * 3600,
      });
      expect(readalongTranscriptKey({ ...e, asr_hours: 0 })).toEqual({
        key: 'bridge.generate.noTranscription',
      });
      expect(readalongTranscriptKey({ ...e, figures: false })).toEqual({
        key: 'bridge.generate.noEstimate',
      });
      expect(readalongTranscriptKey({ ...e, asr_hours: Number.NaN })).toEqual({
        key: 'bridge.generate.noEstimate',
      });
    }
  });
});

describe('readalongRefusalKey', () => {
  it("says a narration ebook's no_ebook is its library's switch, any other book's as none", () => {
    const noEbook = new ApiError(409, 'x', 'no_ebook');
    expect(readalongRefusalKey(noEbook, 'f', true)).toBe('bridge.readalong.narrationOff');
    expect(readalongRefusalKey(noEbook, 'f')).toBe('bridge.readalong.noEbook');
    // Another refusal of a narration ebook's job keeps its own words.
    expect(readalongRefusalKey(new ApiError(409, 'x', 'detect_open'), 'f', true)).toBe(
      'bridge.readalong.detectOpen',
    );
  });

  it("words the server's refusals, else the fallback", () => {
    expect(readalongRefusalKey(new ApiError(409, 'x', 'generate_open'), 'f')).toBe(
      'bridge.readalong.generateOpen',
    );
    expect(readalongRefusalKey(new ApiError(409, 'x', 'kind_unavailable'), 'f')).toBe(
      'bridge.generate.unavailable',
    );
    expect(readalongRefusalKey(new Error('x'), 'f')).toBe('f');
  });
});
