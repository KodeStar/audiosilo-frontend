import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ScrollView,
  type ScrollViewInstance,
  useWindowDimensions,
  View,
  type ViewProps,
} from 'react-native';

import { useBridgeEstimate } from '@/api/hooks';
import type { BridgeEstimateSeries, BridgeSeriesBook } from '@/api/types';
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
  useBodyCap,
} from '@/components/ui/dialog';
import { ErrorNote } from '@/components/ui/query-state';
import { RadioCard } from '@/components/ui/radio-card';
import { SkeletonText } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { Text } from '@/components/ui/text';
import { formatDuration, formatUsd } from '@/lib/format';
import { useDialogRead } from '@/lib/offline-state';
import { bookTitle, pathLeaf } from '@/lib/paths';
import { linesFor, useLargeText } from '@/lib/text-scale';
import { cn } from '@/lib/utils';
import { tabularNums } from '@/theme/tabular-nums';

import {
  blockedReason,
  bridgeRefusalKey,
  defaultSeriesChoice,
  queueOrder,
  replaceWarning,
  runEstimate,
  type SeriesChoice,
  seriesChoiceBooks,
  seriesChoices,
  seriesSentence,
  seriesStateKey,
} from './bridge-model';
import type { GenerateModel } from './use-generate';

/**
 * The confirmation before generating (Bridge Phase 1a): what the Bridge will read (the
 * ebook beside the audio, else the audio), the transcription time and the expected agent
 * cost of every run the button queues (or "no estimate yet"; a subscription's note), where
 * the results appear (always on this server: the player never offers to contribute them),
 * that a run rewrites the files the book has (`replaceWarning`, a summary-only
 * `recaps.json` included, server#616), and the book's series around it (server#638, the
 * console's dialog alike): each book's state, a choice of the missing books up to this one
 * (the default), the whole series or this book alone, queued in reading order, how many
 * books busy with another job the choice skips, and one sentence on what the run builds
 * on. From a server without the series list, a switch (on by default) queues the earlier
 * books without recaps first. Generate is held back, with the reason (`blockedReason`),
 * while the Bridge can't write the library, the book's chapters are still being found or
 * its characters and recaps are being shared (the estimate's `open_job`), or its agent is
 * known not to be ready. The estimate is read afresh each time it opens, again on Retry
 * after a failure, while a share holds Generate back (so the hold lifts once it ends) and
 * after a refused queue (`useBridgeEstimate`).
 *
 * The estimate scrolls within the body cap (`useBodyCap`) and never below a floor
 * (`BODY_FLOOR`, or its own height when shorter), so the header and the footer can't
 * squeeze it to nothing; under large text the header scrolls with it, since the header
 * alone can fill a phone's dialog there (a 32 px browser font, Android's 2x).
 */
export function GenerateDialog({ model, title }: { model: GenerateModel; title?: string }) {
  return (
    <Dialog open={model.confirming} onOpenChange={model.setConfirming}>
      {model.confirming ? <GenerateBody model={model} title={title} /> : null}
    </Dialog>
  );
}

/** The least of the window the estimate's scroller keeps, whatever the header and footer
 * take (it is never taller than its content). */
const BODY_FLOOR = 0.3;

/** The series list's cap under large text, of the window: two thirds of `BODY_FLOOR`, so
 * even a scroller held at its floor has room outside the list to drag. */
const LARGE_LIST_CAP = 0.2;

function GenerateBody({ model, title }: { model: GenerateModel; title?: string }) {
  const { t } = useTranslation();
  const { connectionId, libraryId, path } = model.target;
  const estimate = useBridgeEstimate(libraryId, path, connectionId);
  const [withEarlier, setWithEarlier] = useState(true);
  const [choice, setChoice] = useState<SeriesChoice>();
  const cap = useBodyCap();
  const { height } = useWindowDimensions();
  const large = useLargeText();
  // The scroller's content height: the floor is never taller than what it holds.
  const [content, setContent] = useState(0);
  const floor = Math.min(cap, Math.round(height * BODY_FLOOR), content);
  const { unread, offline } = useDialogRead(estimate);
  const data = estimate.data;
  const series = data?.series ?? undefined;
  // An older server sends no series list: its `earlier` behind a switch instead.
  const earlier = !series && data ? data.earlier : [];
  // A choice the list read again no longer offers (a refused queue reads it again) gives
  // way to the default.
  const seriesBooks = series?.books ?? [];
  const offered = seriesChoices(seriesBooks);
  const seriesChoice =
    choice && offered.includes(choice) ? choice : defaultSeriesChoice(seriesBooks);
  const chosen = series
    ? seriesChoiceBooks(seriesBooks, seriesChoice)
    : { before: withEarlier ? earlier : [], after: [], busy: [] };
  const blocked = data ? blockedReason(data) : null;
  const replaces = data ? replaceWarning(data) : null;
  const books = queueOrder({ library_id: libraryId, path }, chosen.before, chosen.after);
  // The figures quote every run the button queues (this book and the others with it).
  const run = data ? runEstimate(data, [...chosen.before, ...chosen.after]) : undefined;
  const about = (value: string) =>
    run && run.books > 1
      ? t('bridge.generate.forBooks', {
          count: run.books,
          value: t('bridge.generate.about', { value }),
        })
      : t('bridge.generate.about', { value });

  const confirm = async () => {
    if (await model.queue(books)) model.setConfirming(false);
  };

  // Under large text the icon goes above the words, which keep the dialog's width:
  // the header then scrolls below the close button, so it needs no room beside it.
  const header = (
    <View className={cn('gap-3.5', !large && 'flex-row items-start')}>
      <DialogIcon name="sparkles" />
      <DialogHeader className={large ? 'pr-0' : 'flex-1'}>
        <DialogTitle>{t('bridge.generate.title')}</DialogTitle>
        <DialogDescription>
          {title ? t('bridge.generate.lead', { title }) : t('bridge.generate.leadUntitled')}
        </DialogDescription>
      </DialogHeader>
    </View>
  );
  const body = data ? (
    <View testID="generate-estimate" className="gap-3">
      <Fact
        label={t('bridge.generate.source')}
        value={
          data.source === 'ebook'
            ? t('bridge.generate.sourceEbook', { file: pathLeaf(data.ebook ?? '') })
            : t('bridge.generate.sourceAudio')
        }
      />
      <Fact
        label={t('bridge.generate.transcription')}
        value={
          run?.asrHours === 0
            ? t('bridge.generate.noTranscription')
            : typeof run?.asrHours === 'number'
              ? about(formatDuration(run.asrHours * 3600))
              : t('bridge.generate.noEstimate')
        }
      />
      <Fact
        label={t('bridge.generate.cost')}
        value={
          typeof run?.costUsd === 'number'
            ? about(formatUsd(run.costUsd))
            : t('bridge.generate.noEstimate')
        }
        note={data.subscription ? t('bridge.generate.subscription') : undefined}
      />
      <Fact label={t('bridge.generate.results')} value={t('bridge.generate.onThisServer')} />
      {replaces ? (
        <Text testID="generate-replaces" variant="caption">
          {t(replaces)}
        </Text>
      ) : null}
      {series ? (
        <SeriesSection
          series={series}
          choices={offered}
          choice={seriesChoice}
          onChoice={setChoice}
          carryover={data.can_carryover === true}
          skipped={chosen.busy.length}
          large={large}
          listCap={large ? Math.round(height * LARGE_LIST_CAP) : undefined}
        />
      ) : null}
      {earlier.length > 0 ? (
        <View className="flex-row items-center gap-3 rounded-xl bg-muted p-3">
          <View className="min-w-0 flex-1 gap-0.5">
            <Text variant="label">{t('bridge.generate.earlier', { count: earlier.length })}</Text>
            <Text variant="caption" numberOfLines={linesFor(3, large)}>
              {earlier.map((b) => b.title || b.path).join(', ')}
            </Text>
          </View>
          <Switch
            testID="generate-earlier"
            checked={withEarlier}
            onCheckedChange={setWithEarlier}
            accessibilityLabel={t('bridge.generate.earlier', { count: earlier.length })}
          />
        </View>
      ) : null}
    </View>
  ) : unread === 'failed' ? (
    (readRefusalState(estimate.error, connectionId, () => model.setConfirming(false)) ?? (
      // No automatic retry (`useBridgeEstimate`): the admin asks again from here.
      <View testID="generate-estimate-failed">
        <ErrorNote
          message={t(bridgeRefusalKey(estimate.error, 'bridge.generate.estimateFailed'))}
          onRetry={offline ? undefined : () => void estimate.refetch()}
        />
      </View>
    ))
  ) : offline ? null : (
    <SkeletonText lines={4} className="py-1" />
  );

  return (
    <DialogContent>
      {large ? null : header}
      {/* Under large text the scroller starts below the close button (top-3 + h-10 past the
          card's p-6), so what scrolls up under the header's place never runs beneath it. */}
      <ScrollView
        testID="generate-body"
        className={large ? 'mt-7' : undefined}
        style={{ maxHeight: cap, minHeight: floor, flexShrink: 1 }}
        contentContainerClassName="gap-4"
        onContentSizeChange={(_w, h) => setContent(Math.ceil(h))}
      >
        {large ? header : null}
        {body}
      </ScrollView>

      {/* Why Generate is held back stays beside the button, never below the scroller's
          fold (a long series pushes the estimate's end out of view on a phone). */}
      {blocked ? (
        <Text testID="generate-blocked" variant="muted" className="text-warning">
          {t(blocked)}
        </Text>
      ) : null}
      {offline ? <Text variant="muted">{t('bridge.generate.offline')}</Text> : null}
      <DialogFooter>
        <Button
          title={t('common.cancel')}
          variant="ghost"
          onPress={() => model.setConfirming(false)}
        />
        <Button
          testID="generate-confirm"
          title={
            books.length > 1
              ? t('bridge.generate.confirmMany', { count: books.length })
              : t('bridge.generate.confirm')
          }
          icon="sparkles"
          disabled={offline || !data || !!blocked}
          loading={!offline && model.queueing}
          onPress={() => void confirm()}
        />
      </DialogFooter>
    </DialogContent>
  );
}

/**
 * The book's series around it (server#638): each book with its state (the list scrolls on
 * its own, this book brought into view), the choice of what to queue when there is one,
 * how many busy books the choice passes over, and the sentence on what the run builds on
 * (`carryover`: the Bridge builds on community recaps).
 */
function SeriesSection({
  series,
  choices,
  choice,
  onChoice,
  carryover,
  skipped,
  large,
  listCap,
}: {
  series: BridgeEstimateSeries;
  /** The choices offered (`seriesChoices`). */
  choices: readonly SeriesChoice[];
  choice: SeriesChoice;
  onChoice: (c: SeriesChoice) => void;
  carryover: boolean;
  /** The busy books the choice passes over (`seriesChoiceBooks`), counted apart. */
  skipped: number;
  large: boolean;
  /** The book list's height cap under large text, below the body's floor (a rem cap grows
   * with a browser font past the body, nesting a scroller as tall as its parent);
   * `undefined` keeps the usual 12 rem. */
  listCap: number | undefined;
}) {
  const { t } = useTranslation();
  const count = (c: SeriesChoice) => {
    const { before, after } = seriesChoiceBooks(series.books, c);
    return before.length + after.length;
  };
  const sentence = seriesSentence(series.books, choice, carryover);
  const title = t('bridge.generate.series.title', { name: series.name });
  // Bring this book into view once: scroll the list (never the dialog) by the least that
  // shows its row, so the books before it stay in view (its top first, for a row taller
  // than the list: a long title stacked under large text).
  const list = useRef<ScrollViewInstance>(null);
  const seen = useRef<{ height?: number; top?: number; bottom?: number; done?: boolean }>({});
  const reveal = () => {
    const s = seen.current;
    if (s.done || s.height === undefined || s.top === undefined || s.bottom === undefined) return;
    s.done = true;
    if (s.bottom > s.height) {
      list.current?.scrollTo({ y: Math.min(s.top, s.bottom - s.height), animated: false });
    }
  };
  return (
    <View testID="generate-series" className="gap-2.5 rounded-xl border border-border p-3">
      <Text variant="label">{title}</Text>
      <ScrollView
        ref={list}
        testID="generate-series-list"
        nestedScrollEnabled
        className={listCap === undefined ? 'max-h-48' : undefined}
        style={listCap === undefined ? undefined : { maxHeight: listCap }}
        contentContainerClassName="gap-1"
        onLayout={(e) => {
          seen.current.height = e.nativeEvent.layout.height;
          reveal();
        }}
      >
        {series.more_before ? (
          <Text variant="caption">{t('bridge.generate.series.moreBefore')}</Text>
        ) : null}
        {series.books.map((b) => (
          <SeriesRow
            key={`${b.library_id}:${b.path}`}
            book={b}
            large={large}
            onLayout={
              b.current
                ? (e) => {
                    const { y, height } = e.nativeEvent.layout;
                    seen.current.top = y;
                    seen.current.bottom = y + height;
                    reveal();
                  }
                : undefined
            }
          />
        ))}
        {series.more_after ? (
          <Text variant="caption">{t('bridge.generate.series.moreAfter')}</Text>
        ) : null}
      </ScrollView>
      {choices.length > 0 ? (
        <View
          role="radiogroup"
          aria-label={t('bridge.generate.series.choice')}
          accessibilityLabel={t('bridge.generate.series.choice')}
          className="gap-2"
        >
          {choices.map((c) => (
            <RadioCard
              key={c}
              testID={`generate-series-${c}`}
              selected={c === choice}
              title={t(`bridge.generate.series.${c}`)}
              body={
                c === 'just'
                  ? t('bridge.generate.series.justBody')
                  : t(`bridge.generate.series.${c}Body`, { count: count(c) })
              }
              onPress={() => onChoice(c)}
            />
          ))}
        </View>
      ) : null}
      {skipped > 0 ? (
        <Text testID="generate-series-skipped" variant="caption">
          {t('bridge.generate.series.skipped', { count: skipped })}
        </Text>
      ) : null}
      <Text testID="generate-series-sentence" variant="muted" className="text-foreground">
        {t(sentence.key, sentence.values)}
      </Text>
    </View>
  );
}

/**
 * One book of the series list: its place, its title (this book's marked) and its state.
 * Under large text the row stacks: the place and title wrap together between words, the
 * state on its own line below (beside them the title had a few letters' width, broken
 * mid-word: "Thre/e").
 */
function SeriesRow({
  book: b,
  large,
  onLayout,
}: {
  book: BridgeSeriesBook;
  large: boolean;
  onLayout?: ViewProps['onLayout'];
}) {
  const { t } = useTranslation();
  const key = seriesStateKey(b);
  const testID = b.current ? 'generate-series-current' : undefined;
  const title = (
    <>
      {bookTitle(b.title, b.path)}
      {b.current ? (
        <Text variant="muted">{` · ${t('bridge.generate.series.current')}`}</Text>
      ) : null}
    </>
  );
  const titleVariant = b.current ? 'label' : 'muted';
  const titleClass = b.current ? undefined : 'text-foreground';
  if (large) {
    return (
      <View testID={testID} className="gap-0.5" onLayout={onLayout}>
        <Text variant={titleVariant} className={titleClass}>
          <Text variant="caption" style={tabularNums}>{`${b.series_index} `}</Text>
          {title}
        </Text>
        {key ? <Text variant="caption">{t(key)}</Text> : null}
      </View>
    );
  }
  return (
    <View testID={testID} className="flex-row gap-2" onLayout={onLayout}>
      {/* A min width, never a fixed one, so a long place ("12.5") doesn't wrap; the state
          is capped so a long one (German's busy) wraps rather than squeezing the title to
          nothing on a phone. */}
      <Text variant="caption" className="min-w-8 text-right" style={tabularNums}>
        {b.series_index}
      </Text>
      <Text variant={titleVariant} className={cn('min-w-0 flex-1', titleClass)}>
        {title}
      </Text>
      <Text variant="caption" className="max-w-[40%] text-right">
        {key ? t(key) : ''}
      </Text>
    </View>
  );
}

/** One line of a Bridge job's estimate (Generate's, Make read-along's): what, then its
 * value and an optional quiet note. */
export function Fact({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <View className="gap-0.5">
      <Text variant="eyebrow">{label}</Text>
      <Text variant="body">{value}</Text>
      {note ? <Text variant="caption">{note}</Text> : null}
    </View>
  );
}
