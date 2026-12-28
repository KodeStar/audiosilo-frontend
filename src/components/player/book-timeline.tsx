import { memo, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { type LayoutChangeEvent, Platform, View } from 'react-native';
import { GestureDetector } from 'react-native-gesture-handler';

import {
  bookmarkPins,
  chapterIndexAt,
  runState,
  type ScaleState,
} from '@/components/home/now-card-model';
import { Icon } from '@/components/ui/icon';
import { FOCUS_RING_CLASS, Text } from '@/components/ui/text';
import { drawingPointerEvents } from '@/components/ui/touch-target';
import { useSliderControl } from '@/components/ui/use-slider-control';
import { chapterLabel } from '@/lib/chapter-label';
import { formatClock } from '@/lib/format';
import { percentHeard } from '@/lib/progress-view';
import { quietly } from '@/lib/quietly';
import { cn } from '@/lib/utils';
import { chapterAt } from '@/playback/book-queue';
import {
  selectBookPosition,
  selectCurrentChapter,
  selectCurrentChapterIndex,
  usePlayer,
} from '@/playback/store';
import { useShownPlayer } from '@/playback/use-shown-player';
import { tabularNums } from '@/theme/tabular-nums';
import { useThemeColors } from '@/theme/use-theme-colors';

import {
  heardIn,
  runBox,
  SEGMENT_GAP,
  timelinePosition,
  timelineRuns,
} from './book-timeline-model';
import { Playhead, ScrubTip, useWebHoverFraction } from './scrub-parts';
import { useSeekLock } from './seek-lock';
import { scrubTarget, stepSegment } from './transport';
import type { BookPins } from './use-playing-pins';

const TRACK_H = 14;
/** The track's top without pins. */
const TRACK_TOP = 4;
/** The pin head and the room above the track it needs. */
const PIN_HEAD = 16;
const PIN_ROOM = PIN_HEAD + 4;
/** The playhead: 3 wide, 4 past the track at each end. */
const HEAD_W = 3;
const HEAD_OVER = 4;

/** Past chapters in ink, the current one in a pink tint under its heard part, the chapters
 * ahead on the track colour (high contrast moves it further from the page). */
const SEGMENT_CLASS: Record<ScaleState, string> = {
  past: 'bg-foreground/35',
  current: 'bg-brand/25',
  ahead: 'bg-track',
};

/** A pin head (a teardrop pointing down at its place) and its stem. */
function Pin({
  at,
  kind,
  stem,
}: {
  at: number;
  kind: 'bookmark' | 'note';
  /** From the head's foot to the track's foot. */
  stem: number;
}) {
  const themed = useThemeColors();
  return (
    <View
      pointerEvents={drawingPointerEvents()}
      testID={`timeline-${kind}`}
      className="absolute top-0 items-center"
      style={{ left: `${at * 100}%`, width: PIN_HEAD, marginLeft: -PIN_HEAD / 2 }}
    >
      <View
        className={cn(
          'items-center justify-center rounded-full rounded-bl-[2px]',
          kind === 'note' ? 'bg-community' : 'bg-foreground',
        )}
        style={{ width: PIN_HEAD, height: PIN_HEAD, transform: [{ rotate: '-45deg' }] }}
      >
        <View style={{ transform: [{ rotate: '45deg' }] }}>
          <Icon name={kind === 'note' ? 'notes' : 'bookmark'} size={9} color={themed.background} />
        </View>
      </View>
      <View
        className={cn('w-[1.5px]', kind === 'note' ? 'bg-community/40' : 'bg-foreground/35')}
        style={{ height: stem }}
      />
    </View>
  );
}

/** One segment (a chapter, or a run of them), memoised on its few numbers: as the
 * playhead moves only the current one redraws. Its box is its span of time (`runBox`);
 * the bar inside leaves `gap` points empty at its end, so the gap comes out of the run's
 * own span and never pushes the later segments away from their times. */
const Segment = memo(function Segment({
  left,
  width,
  gap,
  state,
  played,
}: {
  /** Where the run starts and how long it is, percent of the track. */
  left: number;
  width: number;
  /** Points left empty at its end (none for the last run). */
  gap: number;
  state: ScaleState;
  /** How much of the current segment is heard, 0..1. */
  played: number;
}) {
  return (
    <View
      testID={`timeline-segment-${state}`}
      className="absolute bottom-0 top-0"
      style={{ left: `${left}%`, width: `${width}%` }}
    >
      <View
        className={cn('flex-1 overflow-hidden rounded-[3px]', SEGMENT_CLASS[state])}
        style={{ marginRight: gap }}
      >
        {played > 0 ? (
          <View className="h-full rounded-[3px] bg-brand" style={{ width: `${played * 100}%` }} />
        ) : null}
      </View>
    </View>
  );
});

export type BookTimelineProps = {
  /** Chapter starts, whole-book seconds, ascending (none: the whole book is one). */
  starts: readonly number[];
  /** The current row when the caller knows its file. */
  current?: number;
  /** The chapter (index into `starts`) holding a whole-book second, as the caller's rows and
   * heading tell chapters sharing a start apart (`chapterAt`, `rowAt`), so the hover tip and
   * the value text name the one they do. Without it, the first of them. */
  chapterAtSecond?: (seconds: number) => number;
  /** The book's length, seconds. Nothing renders when it is unknown (<= 0). */
  total: number;
  /** The listener's place, whole-book seconds. */
  position: number;
  /** Chapter titles, by index (the hover tip and value text name the chapter). */
  titles?: readonly string[];
  /** Bookmark positions, whole-book seconds (ink pins). */
  bookmarks?: readonly number[];
  /** Note positions, whole-book seconds (community pins). */
  notes?: readonly number[];
  /** Seek to a whole-book position (a tap, a drag's release). */
  onSeek: (bookPosition: number) => void;
  /** Increment/decrement and the web arrow keys: next/previous chapter. */
  onStep: (direction: 1 | -1) => void;
  /** The seek lock is on (`useSeekLock`): the timeline shows the place and moves nothing. */
  onBlocked?: () => void;
  /** The accessible name (default "Whole-book timeline"). */
  accessibilityLabel?: string;
  /** Whether the scrub (or web hover) tip is showing: it floats over whatever sits just
   * above (the seek bar's times row), which the caller can make way for. */
  onTip?: (showing: boolean) => void;
  className?: string;
};

/**
 * The whole-book timeline (STYLEGUIDE section 8): one segment per chapter, placed by time
 * like the playhead, taps, the hover tip and the pins (`runBox`), with 2-point gaps
 * carved out of each segment's own end; past chapters in ink, the current one pink with
 * its heard part solid, a pink playhead; bookmark pins (ink) and note pins (community) on
 * stems above. On the web a hover names the chapter and the time. A tap or drag seeks (a
 * jump, so the Undo chip offers the way back by itself); a tap on a pin lands on it
 * exactly. Accessible as an adjustable "Whole-book timeline" whose steps are chapters.
 * Chapters too narrow to see merge with their neighbours by the measured width (the Now
 * card's `scaleRuns`).
 */
export function BookTimeline({
  starts,
  current,
  chapterAtSecond,
  total,
  position,
  titles,
  bookmarks,
  notes,
  onSeek,
  onStep,
  onBlocked,
  accessibilityLabel,
  onTip,
  className,
}: BookTimelineProps) {
  const { t } = useTranslation();
  const [width, setWidth] = useState(0);
  const [scrub, setScrub] = useState<number | null>(null);
  const known = total > 0;
  const { hover, hoverProps } = useWebHoverFraction(known);
  const at = Math.min(Math.max(0, position), Math.max(0, total));

  // The structure follows the chapters and the width only; the playhead picks the current
  // run and how much of it is heard.
  const runs = useMemo(() => timelineRuns(starts, total, width), [starts, total, width]);
  // The caller's rule reads its own rows, which are the runs' chapters only while there are
  // starts (none: the whole book is one run).
  const indexAt = (seconds: number) =>
    chapterAtSecond && starts.length > 0
      ? chapterAtSecond(seconds)
      : chapterIndexAt(starts, seconds);
  const chapter = current ?? indexAt(at);
  const pins = useMemo(
    () => ({
      bookmarks: bookmarkPins(bookmarks ?? [], total),
      notes: bookmarkPins(notes ?? [], total),
    }),
    [bookmarks, notes, total],
  );
  const hasPins = pins.bookmarks.length + pins.notes.length > 0;

  const nameAt = (seconds: number) => {
    if (starts.length === 0) return '';
    const index = seconds === at ? chapter : indexAt(seconds);
    return chapterLabel({ title: titles?.[index] ?? '', index }, t);
  };
  // A tap within a pin's head lands on its place.
  const snapToPin = (v: number) => {
    if (!(width > 0)) return v;
    const reach = (PIN_HEAD / 2 / width) * total;
    let best = v;
    let gap = reach;
    for (const p of [...(bookmarks ?? []), ...(notes ?? [])]) {
      if (Math.abs(p - v) <= gap) {
        best = p;
        gap = Math.abs(p - v);
      }
    }
    return best;
  };

  const control = useSliderControl({
    value: at,
    max: Math.max(0, total),
    step: total / 100,
    onStep,
    onValueCommit: onSeek,
    onPreview: setScrub,
    snapTap: snapToPin,
    accessibilityLabel: accessibilityLabel ?? t('player.timeline.label'),
    valueText: (v) =>
      [
        nameAt(v),
        t('player.timeline.value', {
          percent: percentHeard(v, total, false),
          position: formatClock(v),
          total: formatClock(total),
        }),
      ]
        .filter(Boolean)
        .join(', '),
    disabled: !known,
    onBlocked,
  });

  if (!known) return null;

  const top = hasPins ? PIN_ROOM : TRACK_TOP;
  const onLayout = (e: LayoutChangeEvent) => {
    control.controlProps.onLayout(e);
    setWidth(e.nativeEvent.layout.width);
  };
  const tipSeconds = scrub ?? (hover !== null ? hover * total : null);
  const stem = top - PIN_HEAD + TRACK_H;

  return (
    <View className={className}>
      {/* `pan-y` on the web (gesture-handler's default is `none`): a touch that starts on
          the timeline can still scroll the player's column; a sideways drag scrubs. */}
      <GestureDetector gesture={control.gesture} touchAction="pan-y">
        <View
          {...control.controlProps}
          {...hoverProps}
          onLayout={onLayout}
          className={cn(
            Platform.select({ web: `cursor-pointer rounded-md ${FOCUS_RING_CLASS}` }),
            onBlocked && Platform.select({ web: 'cursor-not-allowed' }),
          )}
        >
          <View style={{ height: top + TRACK_H + HEAD_OVER }}>
            {pins.bookmarks.map((f, i) => (
              <Pin key={`b${i}`} at={f} kind="bookmark" stem={stem} />
            ))}
            {pins.notes.map((f, i) => (
              <Pin key={`n${i}`} at={f} kind="note" stem={stem} />
            ))}
            <View className="absolute left-0 right-0" style={{ top, height: TRACK_H }}>
              {runs.map((r, i) => {
                const state = runState(r, chapter);
                const played = state === 'current' ? heardIn(r, at) : 0;
                const box = runBox(r, total);
                return (
                  <Segment
                    key={r.first}
                    left={box.left}
                    width={box.width}
                    gap={i < runs.length - 1 ? SEGMENT_GAP : 0}
                    state={state}
                    played={played}
                  />
                );
              })}
            </View>
            <Playhead
              track={control.track}
              width={HEAD_W}
              height={TRACK_H + HEAD_OVER * 2}
              top={top - HEAD_OVER}
            />
            {tipSeconds !== null && width > 0 ? (
              <ScrubTip
                x={(tipSeconds / total) * width}
                width={width}
                edge={60}
                bottom={TRACK_H + HEAD_OVER + 6}
                onTip={onTip}
              >
                <Text
                  className="font-sans text-xs text-primary-foreground"
                  style={tabularNums}
                  numberOfLines={1}
                >
                  {[nameAt(tipSeconds), formatClock(tipSeconds)].filter(Boolean).join(' · ')}
                </Text>
              </ScrubTip>
            ) : null}
          </View>
        </View>
      </GestureDetector>
    </View>
  );
}

/**
 * The whole-book timeline of the PLAYING book: its chapters, place, and the pins the
 * caller fetched once (`usePlayingPins`), seeking through the store (a jump: the Undo chip
 * follows by itself; never onto the very end, `scrubTarget`) and stepping by chapter
 * (`stepSegment`, the transport's own previous/next). Renders nothing with no book or a
 * book without a whole-book timeline (per-file books).
 */
export function PlayerBookTimeline({
  pins,
  onTip,
  className,
}: {
  pins?: BookPins;
  onTip?: (showing: boolean) => void;
  className?: string;
}) {
  const { t } = useTranslation();
  const queue = usePlayer((s) => s.nowPlaying?.queue ?? null);
  const total = queue?.total ?? 0;
  const seekBook = usePlayer((s) => s.seekBook);
  const lock = useSeekLock();
  const chapters = queue?.chapters;
  const { starts, titles } = useMemo(
    () => ({
      starts: (chapters ?? []).map((c) => c.book_offset),
      titles: (chapters ?? []).map((c) => chapterLabel(c, t)),
    }),
    [chapters, t],
  );
  const playing = useShownPlayer(selectCurrentChapter);
  // Positions in the chapter list, the timeline's runs (a chapter's own `index` need not be).
  const playingAt = useShownPlayer(selectCurrentChapterIndex);
  const current = playingAt >= 0 ? playingAt : undefined;
  // A hovered or scrubbed second names its chapter as the heading would there: among
  // chapters sharing the playing one's start (files of unknown length), the playing one.
  const chapterAtSecond = (seconds: number) => {
    const list = chapters ?? [];
    const at = chapterAt(list, seconds);
    const named = at && playing && at.book_offset === playing.book_offset ? playing : at;
    return named ? Math.max(0, list.indexOf(named)) : 0;
  };
  const position = useShownPlayer((s) => timelinePosition(selectBookPosition(s), total, starts));
  if (!queue || total <= 0) return null;
  return (
    <BookTimeline
      starts={starts}
      current={current}
      chapterAtSecond={chapterAtSecond}
      total={total}
      position={position}
      titles={titles}
      bookmarks={pins?.bookmarks}
      notes={pins?.notes}
      onSeek={(p) => quietly(seekBook(scrubTarget(p, total)))}
      onStep={(dir) => stepSegment(usePlayer.getState(), dir)}
      {...lock(t('player.timeline.label'))}
      onTip={onTip}
      className={className}
    />
  );
}
