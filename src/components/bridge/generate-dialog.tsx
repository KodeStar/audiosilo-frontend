import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, type ScrollViewInstance, View } from 'react-native';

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
import { pathLeaf } from '@/lib/paths';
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
 */
export function GenerateDialog({ model, title }: { model: GenerateModel; title?: string }) {
  return (
    <Dialog open={model.confirming} onOpenChange={model.setConfirming}>
      {model.confirming ? <GenerateBody model={model} title={title} /> : null}
    </Dialog>
  );
}

function GenerateBody({ model, title }: { model: GenerateModel; title?: string }) {
  const { t } = useTranslation();
  const { connectionId, libraryId, path } = model.target;
  const estimate = useBridgeEstimate(libraryId, path, connectionId);
  const [withEarlier, setWithEarlier] = useState(true);
  const [choice, setChoice] = useState<SeriesChoice>();
  const cap = useBodyCap();
  const { unread, offline } = useDialogRead(estimate);
  const data = estimate.data;
  const series = data?.series ?? undefined;
  // An older server sends no series list: its `earlier` behind a switch instead.
  const earlier = !series && data ? data.earlier : [];
  // A choice the list read again no longer offers (a refused queue reads it again) gives
  // way to the default.
  const seriesBooks = series?.books ?? [];
  const seriesChoice =
    choice && seriesChoices(seriesBooks).includes(choice)
      ? choice
      : defaultSeriesChoice(seriesBooks);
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

  return (
    <DialogContent>
      <View className="flex-row items-start gap-3.5">
        <DialogIcon name="sparkles" />
        <DialogHeader className="flex-1">
          <DialogTitle>{t('bridge.generate.title')}</DialogTitle>
          <DialogDescription>
            {title ? t('bridge.generate.lead', { title }) : t('bridge.generate.leadUntitled')}
          </DialogDescription>
        </DialogHeader>
      </View>

      {data ? (
        <ScrollView style={{ maxHeight: cap, flexShrink: 1 }}>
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
                choice={seriesChoice}
                onChoice={setChoice}
                carryover={data.can_carryover === true}
                skipped={chosen.busy.length}
              />
            ) : null}
            {earlier.length > 0 ? (
              <View className="flex-row items-center gap-3 rounded-xl bg-muted p-3">
                <View className="min-w-0 flex-1 gap-0.5">
                  <Text variant="label">
                    {t('bridge.generate.earlier', { count: earlier.length })}
                  </Text>
                  <Text variant="caption" numberOfLines={3}>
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
            {blocked ? (
              <Text testID="generate-blocked" variant="muted" className="text-warning">
                {t(blocked)}
              </Text>
            ) : null}
          </View>
        </ScrollView>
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
      )}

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

/** Each state's words in the series list. */
const STATE_KEY = {
  done: 'bridge.generate.series.state.done',
  queued: 'bridge.generate.series.state.queued',
  generating: 'bridge.generate.series.state.generating',
  waiting: 'bridge.generate.series.state.waiting',
  busy: 'bridge.generate.series.state.busy',
  missing: 'bridge.generate.series.state.missing',
  unknown: 'bridge.generate.series.state.unknown',
} as const;

/** A listed book's state words (a done book's by where its recaps come from), or none for a
 * state a newer server adds. */
function stateKey(b: BridgeSeriesBook) {
  if (b.state === 'done' && b.recaps_from === 'community') {
    return 'bridge.generate.series.state.doneCommunity' as const;
  }
  return Object.hasOwn(STATE_KEY, b.state) ? STATE_KEY[b.state as keyof typeof STATE_KEY] : null;
}

/**
 * The book's series around it (server#638): each book with its state (the list scrolls on
 * its own, this book brought into view), the choice of what to queue when there is one,
 * how many busy books the choice passes over, and the sentence on what the run builds on
 * (`carryover`: the Bridge builds on community recaps).
 */
function SeriesSection({
  series,
  choice,
  onChoice,
  carryover,
  skipped,
}: {
  series: BridgeEstimateSeries;
  choice: SeriesChoice;
  onChoice: (c: SeriesChoice) => void;
  carryover: boolean;
  /** The busy books the choice passes over (`seriesChoiceBooks`), counted apart. */
  skipped: number;
}) {
  const { t } = useTranslation();
  const choices = seriesChoices(series.books);
  const count = (c: SeriesChoice) => {
    const { before, after } = seriesChoiceBooks(series.books, c);
    return before.length + after.length;
  };
  const sentence = seriesSentence(series.books, choice, carryover);
  const title = t('bridge.generate.series.title', { name: series.name });
  // Bring this book into view once: scroll the list (never the dialog) by the least that
  // shows its row, so the books before it stay in view.
  const list = useRef<ScrollViewInstance>(null);
  const seen = useRef<{ height?: number; bottom?: number; done?: boolean }>({});
  const reveal = () => {
    const s = seen.current;
    if (s.done || s.height === undefined || s.bottom === undefined) return;
    s.done = true;
    if (s.bottom > s.height) list.current?.scrollTo({ y: s.bottom - s.height, animated: false });
  };
  return (
    <View testID="generate-series" className="gap-2.5 rounded-xl border border-border p-3">
      <Text variant="label">{title}</Text>
      <ScrollView
        ref={list}
        nestedScrollEnabled
        className="max-h-48"
        contentContainerClassName="gap-1"
        onLayout={(e) => {
          seen.current.height = e.nativeEvent.layout.height;
          reveal();
        }}
      >
        {series.more_before ? (
          <Text variant="caption">{t('bridge.generate.series.moreBefore')}</Text>
        ) : null}
        {series.books.map((b) => {
          const key = stateKey(b);
          return (
            <View
              key={`${b.library_id}:${b.path}`}
              testID={b.current ? 'generate-series-current' : undefined}
              className="flex-row gap-2"
              onLayout={
                b.current
                  ? (e) => {
                      const { y, height } = e.nativeEvent.layout;
                      seen.current.bottom = y + height;
                      reveal();
                    }
                  : undefined
              }
            >
              <Text variant="caption" className="w-8 text-right" style={tabularNums}>
                {b.series_index}
              </Text>
              <Text
                variant={b.current ? 'label' : 'muted'}
                className={cn('min-w-0 flex-1', !b.current && 'text-foreground')}
              >
                {b.title || pathLeaf(b.path)}
                {b.current ? (
                  <Text variant="muted">{` · ${t('bridge.generate.series.current')}`}</Text>
                ) : null}
              </Text>
              <Text variant="caption">{key ? t(key) : ''}</Text>
            </View>
          );
        })}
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
