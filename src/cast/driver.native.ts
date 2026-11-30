import { NativeModules, Platform } from 'react-native';
import GoogleCast, {
  type CastSession,
  type MediaLoadRequest,
  type MediaStatus,
  PlayServicesState,
  RemoteMediaClient,
} from 'react-native-google-cast';

import { withTimeout as rejectAfter } from '@/lib/with-timeout';

import { fromSdkStatus, nativeLoadRequest, type SdkStatus } from './sdk-shapes';
import {
  type CastDriver,
  type CastMediaStatus,
  type CastRemote,
  type CastSessionEvent,
  READ_TIMEOUT_MS,
} from './types';

/** How long (ms) a status request with no answer yet is shared by the reads after it. */
const STALE_READ_MS = 10_000;
/** How long (ms) the Play services check waits for its answer (`supported`): the library asks
 * on the UI thread, which a cold start can keep busy for seconds. No answer by then is not
 * known yet, and is asked again (`startCastSync`). */
const SUPPORT_READ_TIMEOUT_MS = 5_000;

/** Does this binary have the Cast module? The JS bundle can be newer than the installed binary
 * (a store build that predates casting): then there is no `RNGCCastContext`, and every call
 * into the library would throw, so nothing here touches it. */
function moduleInBinary(): boolean {
  return NativeModules.RNGCCastContext != null && NativeModules.RNGCRemoteMediaClient != null;
}

/** `p`'s value, else `fallback` once `ms` pass first or when it fails. */
function withTimeout<T, F>(p: Promise<T>, ms: number, fallback: F): Promise<T | F> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

/** The Play services check on its way (`supported`), one at a time: asked again while the UI
 * thread is still busy, it waits on the same answer instead of queueing another call behind it.
 * Dropped once it settles, and given up once older than `STALE_READ_MS` (an answer that never
 * comes must not hide the Cast button for good). */
let playServicesCheck: { done: Promise<PlayServicesState | null>; at: number } | null = null;

function askPlayServices(): Promise<PlayServicesState | null> {
  // Monotonic: a wall clock set back would keep a lost check "fresh" for good.
  const now = performance.now();
  if (playServicesCheck && now - playServicesCheck.at < STALE_READ_MS) {
    return playServicesCheck.done;
  }
  const check = { done: GoogleCast.getPlayServicesState(), at: now };
  playServicesCheck = check;
  const drop = () => {
    if (playServicesCheck === check) playServicesCheck = null;
  };
  check.done.then(drop, drop);
  return check.done;
}

/** One connected session's controls over react-native-google-cast's `RemoteMediaClient`.
 * Status comes from its events (`onMediaStatusUpdated`, `onMediaProgressUpdated`), which the
 * library's docs prefer over its getters on Android. */
function remoteOf(client: RemoteMediaClient): CastRemote {
  // One status request on its way at a time: the service reads on each progress tick, and a
  // native call that never answers (react-native-google-cast #577) must not have another
  // stacked behind it every time a read times out. One older than `STALE_READ_MS` is given
  // up, so a single lost answer does not blind the session for good.
  let reading: { done: Promise<CastMediaStatus | null>; at: number } | null = null;
  return {
    load: (request) => client.loadMedia(nativeLoadRequest(request) as MediaLoadRequest),
    play: () => client.play(),
    pause: () => client.pause(),
    seek: (position) => client.seek({ position }),
    setRate: (rate) => client.setPlaybackRate(rate),
    stop: () => client.stop(),
    // getMediaStatus reads the last receiver message. Ask the receiver for a sample first.
    readStatus: () => {
      // Monotonic: a wall clock set back would keep a lost request "fresh" for good.
      const now = performance.now();
      if (!reading || now - reading.at > STALE_READ_MS) {
        const done = client
          .requestStatus()
          .then(() => client.getMediaStatus())
          .then((s) => fromSdkStatus(s as SdkStatus | null))
          .finally(() => {
            if (reading?.done === done) reading = null;
          });
        reading = { done, at: now };
      }
      // No answer is `undefined`, never `null` (no media): `CastStatusRead`.
      return withTimeout(reading.done, READ_TIMEOUT_MS, undefined);
    },
    onStatus: (handler) => {
      const sub = client.onMediaStatusUpdated((s: MediaStatus | null) =>
        handler(fromSdkStatus(s as SdkStatus | null)),
      );
      return () => sub.remove();
    },
    onProgress: (handler) => {
      const sub = client.onMediaProgressUpdated(handler, 1);
      // The library starts its iOS progress timer only when a media status arrives, and a
      // session resumed after a relaunch got its status before anything listened (and a
      // receiver that simply plays sends no more): ask for one, so the ticks start now.
      void client.requestStatus().catch(() => undefined);
      return () => sub.remove();
    },
  };
}

async function deviceNameOf(session: CastSession): Promise<string | undefined> {
  const device = await withTimeout(session.getCastDevice(), READ_TIMEOUT_MS, null);
  return device?.friendlyName || undefined;
}

/** The library keeps one `RemoteMediaClient` per session object; the app keeps one for all,
 * so a progress listener is never registered twice. */
let sharedClient: RemoteMediaClient | null = null;
function client(): RemoteMediaClient {
  sharedClient ??= new RemoteMediaClient();
  return sharedClient;
}

/**
 * The native Cast driver (react-native-google-cast 4.9.1, the Google Cast SDKs for iOS and
 * Android, the Default Media Receiver). Discovery, the device chooser and the session are the
 * SDK's (its `CastButton`); this reports the session's life and drives its media.
 */
export const castDriver: CastDriver = {
  async supported() {
    if (!moduleInBinary()) return false;
    if (Platform.OS !== 'android') return true;
    // A device without Google Play services (or with a broken one) can't cast; the library
    // already guards its own init there, so this only hides the button. Only an answer says
    // so (one the library has no name for, null, included): none in time is not known yet.
    try {
      const state = await rejectAfter(askPlayServices(), SUPPORT_READ_TIMEOUT_MS, 'unanswered');
      return state === PlayServicesState.SUCCESS;
    } catch {
      return null;
    }
  },

  async init() {
    return moduleInBinary();
  },

  subscribe(handler: (event: CastSessionEvent) => void) {
    if (!moduleInBinary()) return () => {};
    const sm = GoogleCast.getSessionManager();
    // A start is reported once its device name is read (up to READ_TIMEOUT_MS): a session
    // that ended (or failed, or was replaced by another start) meanwhile must not be reported
    // as started after its end, which would leave the app "connected" to nothing.
    let generation = 0;
    const connected = (type: 'started' | 'resumed') => (session: CastSession) => {
      const gen = generation;
      void deviceNameOf(session).then((deviceName) => {
        if (gen === generation) handler({ type, remote: remoteOf(client()), deviceName });
      });
    };
    const moved = (event: CastSessionEvent) => {
      generation++;
      handler(event);
    };
    const subs = [
      sm.onSessionStarting(() => moved({ type: 'starting' })),
      sm.onSessionStarted(connected('started')),
      sm.onSessionResumed(connected('resumed')),
      sm.onSessionStartFailed((_s, error) => moved({ type: 'startFailed', error })),
      sm.onSessionSuspended(() => handler({ type: 'suspended' })),
      sm.onSessionEnding(() => moved({ type: 'ending' })),
      sm.onSessionEnded((_s, error) => moved({ type: 'ended', error })),
    ];
    return () => {
      for (const s of subs) s.remove();
    };
  },

  async current() {
    if (!moduleInBinary()) return null;
    const session = await withTimeout(
      GoogleCast.getSessionManager().getCurrentCastSession(),
      READ_TIMEOUT_MS,
      null,
    );
    if (!session) return null;
    return { remote: remoteOf(client()), deviceName: await deviceNameOf(session) };
  },

  async endSession(stopCasting) {
    if (!moduleInBinary()) return;
    await GoogleCast.getSessionManager()
      .endCurrentSession(stopCasting)
      .catch(() => undefined);
  },
};
