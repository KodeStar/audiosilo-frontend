import type { ReadalongMap, ReadalongSpan } from '@/api/types';
import { pathKey } from '@/lib/paths';
import { isRecord } from '@/lib/storage-keys';
import { utf8Length } from '@/lib/utf8';
import { fileStartsOf } from '@/playback/book-queue';

import type { BookAudio } from './book-audio';
import { type CfiPoint, cfiPoint, compareCfi, pointWithin } from './cfi-order';

/**
 * The player's check of a read-along map (Bridge Phase 3c, `audiosilo-readalong/v1`) as the
 * server sends it (`client.readalong`) or a download kept it. The server checks only the
 * head (format, ebook sha256, audio files, coverage, `sections` an array); every span is
 * checked here, field by field: a `cfi` that starts `epubcfi(` and is at most 1024 bytes,
 * and finite times with `0 <= start <= end`. A span that fails is dropped (counted in
 * `dropped`), never the map; a section without an `href` string or a `spans` array is
 * dropped with its spans. The map's `gaps` and `audio_gaps` are not kept: the player does
 * not use them.
 */

/** The map's format, exactly. */
const READALONG_FORMAT = 'audiosilo-readalong/v1';

/** The longest CFI a span may carry, in UTF-8 bytes. */
export const MAX_READALONG_CFI_BYTES = 1024;

/** The most sections and spans the player takes from one map (the server bounds the file at
 * 16 MiB, about 80 000 sentences): anything past them is dropped. */
const MAX_SECTIONS = 10_000;
const MAX_SPANS = 200_000;
const MAX_HREF = 2048;

/** A map the player checked, with how many of its spans failed the check. */
export type CheckedReadalongMap = ReadalongMap & { dropped: number };

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** One span, checked; null when it fails. */
export function checkReadalongSpan(v: unknown): ReadalongSpan | null {
  if (!isRecord(v)) return null;
  const { cfi, start, end } = v;
  if (typeof cfi !== 'string' || !cfi.startsWith('epubcfi(') || !cfi.endsWith(')')) return null;
  if (utf8Length(cfi, MAX_READALONG_CFI_BYTES) > MAX_READALONG_CFI_BYTES) return null;
  if (!finite(start) || !finite(end) || start < 0 || start > end) return null;
  return { cfi, start, end };
}

/** A whole map, checked; null when it is no `audiosilo-readalong/v1` map at all. */
export function parseReadalongMap(data: unknown): CheckedReadalongMap | null {
  if (!isRecord(data) || data.format !== READALONG_FORMAT || !Array.isArray(data.sections)) {
    return null;
  }
  let dropped = 0;
  let total = 0;
  const sections: ReadalongMap['sections'] = [];
  for (const raw of data.sections.slice(0, MAX_SECTIONS)) {
    if (!isRecord(raw) || typeof raw.href !== 'string' || !Array.isArray(raw.spans)) {
      if (isRecord(raw) && Array.isArray(raw.spans)) dropped += raw.spans.length;
      continue;
    }
    const spans: ReadalongSpan[] = [];
    for (const s of raw.spans) {
      const span = total < MAX_SPANS ? checkReadalongSpan(s) : null;
      if (span) {
        spans.push(span);
        total++;
      } else dropped++;
    }
    sections.push({ href: raw.href.slice(0, MAX_HREF), spans });
  }
  const ebook = isRecord(data.ebook) ? data.ebook : {};
  const audio = isRecord(data.audio) ? data.audio : {};
  const coverage = isRecord(data.coverage) ? data.coverage : {};
  const generator = isRecord(data.generator) ? data.generator : {};
  const text = (v: unknown) => (typeof v === 'string' ? v : '');
  const share = (v: unknown) => (finite(v) ? Math.min(1, Math.max(0, v)) : 0);
  return {
    format: READALONG_FORMAT,
    ebook: { file: text(ebook.file), sha256: text(ebook.sha256) },
    audio: {
      duration: finite(audio.duration) && audio.duration > 0 ? audio.duration : 0,
      files: Array.isArray(audio.files)
        ? audio.files.flatMap((f) =>
            isRecord(f) && typeof f.path === 'string' && finite(f.duration)
              ? [{ path: f.path, duration: f.duration }]
              : [],
          )
        : [],
    },
    granularity: text(data.granularity),
    generator: { name: text(generator.name), version: text(generator.version) },
    generated_at: text(data.generated_at),
    coverage: { text: share(coverage.text), audio: share(coverage.audio) },
    sections,
    dropped,
  };
}

/** Whether a checked map has any sentence to follow. */
export function hasSpans(map: Pick<ReadalongMap, 'sections'>): boolean {
  return map.sections.some((s) => s.spans.length > 0);
}

/** A file start this close (seconds) to the map's moves nothing: the times are rounded to
 * 0.01, and nobody sees a highlight this late. */
const MIN_SHIFT_S = 0.05;

/** A sentence counts as started this long (seconds) before its time, as in the reader document
 * (its `START_SLACK`, reader/src/readalong.js, which says why): it opens on the one it lights. */
export const START_SLACK_S = 0.05;

/** Where each audio file of a map is in the book as it is played: its start in the map, and
 * its start and length there. */
type PlacedFile = { from: number; to: number; length: number };

/** A map's files placed on `audio`, matched by path (both are relative to the book's folder),
 * and whether any is moved; null when they are not the book's files, or one has no length in
 * the map. */
function placeFiles(
  files: ReadalongMap['audio']['files'],
  audio: BookAudio,
): { files: PlacedFile[]; moved: boolean } | null {
  if (files.length !== audio.files.length) return null;
  const byPath = new Map(audio.files.map((f) => [f.path, f]));
  const starts = fileStartsOf(files);
  const placed: PlacedFile[] = [];
  let moved = false;
  for (let i = 0; i < files.length; i++) {
    const { duration } = files[i];
    const path = pathKey(files[i].path);
    const file = byPath.get(path);
    // Each path once: a map naming one twice misses.
    if (!file || !byPath.delete(path) || !(duration > 0)) return null;
    placed.push({ from: starts[i], to: file.start, length: file.duration });
    moved ||= Math.abs(file.start - starts[i]) >= MIN_SHIFT_S;
  }
  return { files: placed, moved };
}

type MapSections = Pick<ReadalongMap, 'sections'>;
/** Each map's sentences as last placed (`mapOnAudio`), with the audio they were placed on. */
const placedMaps = new WeakMap<MapSections, { key: string; map: MapSections }>();

/**
 * A map with its times on the book's own timeline (fe#725). The map's are whole-book seconds
 * on the file lengths it was made with (`audio.files`), and another ffprobe can measure an MP3
 * a few hundredths of a second shorter: in a book of 100 files that adds up to seconds. So
 * each sentence is moved with the file it starts in, by the difference between the file's two
 * starts, and never leaves that file; one read on into the next file (a book cut mid-sentence)
 * ends there. On files that did not move, only a file's first sentence can: its rounded time is
 * often a few milliseconds before the file, and a tap on it then went to the end of the file
 * before, whose last sentence was lit (fe#732). The map itself when nothing moves: its
 * lengths are the book's, it has none, or its files are not the book's (`placeFiles`). Every
 * reader of a map's times goes through here. The same object for the same map and audio, so
 * a surface opened again neither walks it nor sends it again.
 */
export function mapOnAudio(
  map: Pick<ReadalongMap, 'sections' | 'audio'>,
  audio: BookAudio | null,
): MapSections {
  if (!audio) return map;
  const last = placedMaps.get(map);
  if (last?.key === audio.key) return last.map;
  const onBook = placeFiles(map.audio.files, audio);
  if (!onBook) return map;
  const { files, moved } = onBook;
  // The file a time is in. A start is rounded, so one just short of a file's is that file's.
  // Sentences come in order, nearly always: the search goes on from the last one's file.
  let at = 0;
  const fileAt = (t: number): number => {
    while (at > 0 && t < files[at].from - MIN_SHIFT_S) at--;
    while (at + 1 < files.length && t >= files[at + 1].from - MIN_SHIFT_S) at++;
    return at;
  };
  const place = (t: number, { from, to, length }: PlacedFile): number => {
    const inFile = Math.max(0, t - from);
    const seconds = to + (length > 0 ? Math.min(inFile, length) : inFile);
    // Never rounded to just before the file: played from there, a file's first sentence is the
    // end of the file before (and named by its chapter).
    return Math.max(to, Math.round(seconds * 1000) / 1000);
  };
  // The file a sentence starting in file `i` ends in: the next one when it reads on past its
  // own, unless the book plays another file in between.
  const endFile = (end: number, i: number): PlacedFile => {
    const file = files[i];
    const next = files.at(i + 1);
    const follows = next && Math.abs(next.to - (file.to + file.length)) < MIN_SHIFT_S;
    return follows && end > next.from ? next : file;
  };
  let changed = moved;
  const placeSpan = (span: ReadalongSpan): ReadalongSpan => {
    const { cfi, start, end } = span;
    const i = fileAt(start);
    if (moved) return { cfi, start: place(start, files[i]), end: place(end, endFile(end, i)) };
    const { to } = files[i];
    if (start >= to) return span;
    changed = true;
    return { cfi, start: to, end: Math.max(to, end) };
  };
  const sections = map.sections.map(({ href, spans }) => ({ href, spans: spans.map(placeSpan) }));
  const placed: MapSections = changed ? { sections } : map;
  placedMaps.set(map, { key: audio.key, map: placed });
  return placed;
}

/** What the reader document is sent of a map (`readalong {map}`): its sections' hrefs and
 * spans, nothing of the head. */
export type ReaderReadalongMap = { sections: { href: string; spans: ReadalongSpan[] }[] };

export function readerMapOf(map: Pick<ReadalongMap, 'sections'>): ReaderReadalongMap {
  return { sections: map.sections.map(({ href, spans }) => ({ href, spans })) };
}

/** Where the narration is at `t` (whole-book seconds) in a map: the CFI of the latest
 * sentence started by then (a reader opens there, then follows), or undefined before the
 * first. */
export function cfiAt(map: ReaderReadalongMap, t: number): string | undefined {
  let best: ReadalongSpan | undefined;
  for (const section of map.sections) {
    for (const span of section.spans) {
      if (span.start <= t + START_SLACK_S && (!best || span.start > best.start)) best = span;
    }
  }
  return best?.cfi;
}

/** A map's sentences in CFI order, each with where it starts (`timeAtCfi`), read once per map. */
type OrderedSpan = { point: CfiPoint; start: number };
const ordered = new WeakMap<Pick<ReadalongMap, 'sections'>, OrderedSpan[]>();

function spansInOrder(map: Pick<ReadalongMap, 'sections'>): OrderedSpan[] {
  let spans = ordered.get(map);
  if (!spans) {
    spans = [];
    for (const section of map.sections) {
      for (const span of section.spans) {
        const point = cfiPoint(span.cfi);
        if (point) spans.push({ point, start: span.start });
      }
    }
    // By the spine step first, then the path and the offset (`compareCfi`); a stable sort,
    // so two sentences at one place keep the map's order.
    spans.sort((a, b) => compareCfi(a.point, b.point));
    ordered.set(map, spans);
  }
  return spans;
}

/**
 * Where the narration reads a reading place (v2.8.0 B3b, "Listen from where you read"): the
 * `start` (whole-book seconds) of the last sentence whose CFI is at or before `cfi`, or
 * undefined before the first sentence, for a CFI that names no place, or a map with none.
 * `cfiAt`'s way back. A place at an element's start (KOReader's page at a chapter's start,
 * `epubcfi(/6/42!/4/2)`) is at the first sentence inside that element, not the sentence
 * before it. The map's spans are put in CFI order once per map (memoised by its identity).
 */
export function timeAtCfi(map: Pick<ReadalongMap, 'sections'>, cfi: string): number | undefined {
  const at = cfiPoint(cfi);
  if (!at) return undefined;
  const spans = spansInOrder(map);
  // The first sentence after the place (binary search), so the one before it is the last at
  // or before.
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (compareCfi(spans[mid].point, at) <= 0) lo = mid + 1;
    else hi = mid;
  }
  const next = spans[lo];
  if (next && pointWithin(at, next.point)) return next.start;
  return lo > 0 ? spans[lo - 1].start : undefined;
}
