// Every service mocked: the test is about starting them all, in order, and stopping all
// but the car (never stopped).
const mockCalls: string[] = [];
const service = (name: string) => () => {
  mockCalls.push(`start ${name}`);
  return () => mockCalls.push(`stop ${name}`);
};
jest.mock('@/playback/auto-sleep-controller', () => ({ startAutoSleep: service('autoSleep') }));
// The options the drift watch was started with (`late` on the web's after-paint start).
const mockDriftOptions: unknown[] = [];
jest.mock('@/playback/drift-controller', () => ({
  startDriftWatch: (o: unknown) => {
    mockDriftOptions.push(o);
    return service('drift')();
  },
}));
jest.mock('@/stores/settings', () => ({ followDownloadSettings: service('downloadSettings') }));
jest.mock('@/downloads/keep-ahead-controller', () => ({ startKeepAhead: service('keepAhead') }));
jest.mock('@/downloads/latest-episodes-controller', () => ({
  startLatestEpisodes: service('latestEpisodes'),
}));
jest.mock('@/downloads/store', () => ({
  startChapterRefresh: service('chapters'),
  startItemRefresh: service('item'),
}));
jest.mock('@/playback/jump-undo', () => ({ startJumpUndo: service('jumpUndo') }));
jest.mock('@/playback/place-reconcile', () => ({ startPlaceReconcile: service('reconcile') }));
jest.mock('@/playback/listening-sync', () => ({ startListeningSync: service('listeningSync') }));
jest.mock('@/playback/annotation-outbox', () => ({ startBookmarkSync: service('bookmarkSync') }));
jest.mock('@/playback/queue-replays', () => ({ startQueueReplays: service('queueReplays') }));
jest.mock('@/playback/other-tab-notice', () => ({ startOtherTabNotice: service('otherTab') }));
jest.mock('@/playback/finish-changes-elsewhere', () => ({
  startFinishChangesElsewhere: service('undone'),
}));
jest.mock('@/playback/removed-in-other-tab', () => ({
  startRemovedInOtherTab: service('removedInOtherTab'),
}));
jest.mock('@/playback/partial-download-notice', () => ({
  startPartialDownloadNotice: service('partialDownload'),
}));
jest.mock('@/api/address-runner', () => ({ startAddressRouting: service('addresses') }));
jest.mock('@/widgets/widget-sync', () => ({ startWidgetSync: service('widget') }));
jest.mock('@/car/car-controller', () => ({ startCarSync: () => void mockCalls.push('start car') }));
jest.mock('@/cast/cast-session', () => ({ startCastSync: service('cast') }));
jest.mock('@/components/player/book-ended-listener', () => ({
  BookEndedRoute: () => null,
  startBookEndWatch: service('bookEnd'),
}));
jest.mock('@/components/player/companion/reveal-listener', () => ({
  CompanionRevealListener: () => null,
}));
jest.mock('@/components/player/shake-to-extend-listener', () => ({
  ShakeToExtendListener: () => null,
}));
jest.mock('@/components/librivox/fetch-watcher', () => ({
  LibrivoxFetchWatcher: () => {
    const { View } = jest.requireActual('react-native');
    return <View testID="librivox-fetch-watcher" />;
  },
}));

/* eslint-disable import/first */
import { render, screen } from '@testing-library/react-native';

import { RootListeners, RootServices, startRootServices } from './root-services-impl';
/* eslint-enable import/first */

describe('startRootServices', () => {
  it('starts every service in order and stops all but the car', () => {
    mockDriftOptions.length = 0;
    const stop = startRootServices();
    // Native's start, at the first commit: not a late one.
    expect(mockDriftOptions).toEqual([{ late: false }]);
    expect(mockCalls).toEqual([
      'start bookEnd',
      'start autoSleep',
      'start drift',
      'start downloadSettings',
      'start keepAhead',
      'start latestEpisodes',
      'start chapters',
      'start item',
      'start jumpUndo',
      'start reconcile',
      'start listeningSync',
      'start bookmarkSync',
      'start queueReplays',
      'start otherTab',
      'start undone',
      'start removedInOtherTab',
      'start partialDownload',
      'start addresses',
      'start widget',
      'start car',
      'start cast',
    ]);
    mockCalls.length = 0;
    stop();
    expect(mockCalls).toEqual([
      'stop bookEnd',
      'stop autoSleep',
      'stop drift',
      'stop downloadSettings',
      'stop keepAhead',
      'stop latestEpisodes',
      'stop chapters',
      'stop item',
      'stop jumpUndo',
      'stop reconcile',
      'stop listeningSync',
      'stop bookmarkSync',
      'stop queueReplays',
      'stop otherTab',
      'stop undone',
      'stop removedInOtherTab',
      'stop partialDownload',
      'stop addresses',
      'stop widget',
      'stop cast',
    ]);
  });
});

describe('RootListeners', () => {
  it('watches the LibriVox fetches a page followed, on every screen (fe#293)', async () => {
    await render(<RootListeners />);
    expect(screen.getByTestId('librivox-fetch-watcher')).toBeTruthy();
  });
});

describe('RootServices (the web mounts it after the first paint)', () => {
  beforeEach(() => {
    mockCalls.length = 0;
  });

  it('starts the services when it mounts and stops them when it goes', async () => {
    mockDriftOptions.length = 0;
    const view = await render(<RootServices />);
    // After the paint: a book already playing is still the drift watch's to offer on.
    expect(mockDriftOptions).toEqual([{ late: true }]);
    expect(mockCalls).toContain('start autoSleep');
    expect(mockCalls).toContain('start cast');
    // The web's listeners come with it.
    expect(screen.getByTestId('librivox-fetch-watcher')).toBeTruthy();
    mockCalls.length = 0;
    await view.unmount();
    expect(mockCalls).toContain('stop autoSleep');
    expect(mockCalls).toContain('stop cast');
  });
});
