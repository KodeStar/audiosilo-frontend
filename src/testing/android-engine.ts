import type { BookRef, LoadedBook, NativeTrack } from '../../modules/audiosilo-player';

type Handler = (event: Record<string, unknown>) => void;
type EngineState = 'idle' | 'loading' | 'playing' | 'paused' | 'ended';
type EngineFile = { path: string; duration: number };
type EngineQueue = { files: EngineFile[]; book: BookRef; load?: number };

/** Turns of the promise queue until the engine tells that a load is ready, or a play sounds. */
const BUFFERS_FOR = 60;
/** Turns until JS hears of a press the app's own play crossed (`pauseCrossesPlay`). */
const HEARD_AFTER = 30;

/** `count` turns of the promise queue. */
export async function turns(count: number) {
  for (let i = 0; i < count; i++) await Promise.resolve();
}

/**
 * The Android playback module and its service, for a test of the store over the real native bridge
 * (`service.native.ts`): the events in the order `AudiosiloPlayerModule.kt` sends them, and what
 * Media3 does that a mock answering "done" hides:
 * - a queue that played out still wants to play (its playWhenReady stays on), and a load keeps
 *   that: the queue loaded then plays by itself;
 * - a play on an ended queue starts its last file over;
 * - a load tells its file and place before any state of its own;
 * - the app's own speed is told by no event;
 * - its answers and its events reach JS a moment later, so a press can cross a call of the app's.
 */
export class AndroidEngine {
  private handlers = new Map<string, Handler>();
  private queue: EngineQueue | null = null;
  private file = 0;
  private position = 0;
  private state: EngineState = 'idle';
  private playWhenReady = false;
  private loads = 0;
  /** Where sound began, each as `[file, position]`. */
  heard: [string, number][] = [];
  /** The places loaded, each as `[file, position]`. */
  loaded: [string, number][] = [];
  rate = 1;
  private crossed = false;

  /** What `jest.mock('../../modules/audiosilo-player')` answers with. */
  readonly module = {
    supportsIndexedSeek: true,
    addListener: (name: string, handler: Handler) => {
      this.handlers.set(name, handler);
      return { remove: () => void this.handlers.delete(name) };
    },
    setup: async () => {},
    setConfig: async () => {},
    setVolume: async () => {},
    getLoadedBook: async () => this.loadedBook(),
    holdPlayAtEnd: async () => {},
    load: async (
      tracks: NativeTrack[],
      index: number,
      position: number,
      _chapters: unknown,
      { load, ...book }: BookRef & { load?: number },
    ) => {
      const files = tracks.map((t) => ({
        path: t.id.slice(t.id.indexOf(':') + 1),
        duration: t.duration ?? 0,
      }));
      this.queue = { files, book, load };
      this.file = index;
      this.position = position;
      this.loaded.push([files[index].path, position]);
      this.tellPlace();
      this.send('onTrackChange', { index, duration: files[index].duration, position });
      this.prepare();
    },
    play: async () => {
      this.play();
      if (!this.crossed) return;
      this.crossed = false;
      void turns(HEARD_AFTER).then(() => this.send('onRemotePause', {}));
    },
    pause: async () => this.stopWanting(),
    setRate: async (rate: number) => {
      this.rate = rate;
    },
    seekTo: async (position: number, file?: number) => this.moveTo(file ?? this.file, position),
    skipToTrack: async (file: number, position: number) => this.moveTo(file, position),
    reset: async () => {
      this.queue = null;
      this.go('idle');
    },
  };

  /** The service resumed `book` by itself and played it to its end, no JS listening; a headset
   * paused it there since, unless its play is still `asked`. */
  playedOutAlone(book: BookRef, files: EngineFile[], asked = false): LoadedBook {
    this.queue = { files, book };
    this.file = files.length - 1;
    this.position = files[this.file].duration;
    this.state = 'ended';
    this.playWhenReady = asked;
    return this.loadedBook()!;
  }

  /** The loaded queue plays to its end. */
  playOut() {
    this.file = this.queue!.files.length - 1;
    this.position = this.queue!.files[this.file].duration;
    this.tellPlace();
    this.go('ended');
  }

  /** The playing file plays on for `seconds`, told by one tick. */
  playFor(seconds: number) {
    this.position += seconds;
    this.tellPlace();
  }

  /** Paused by a controller other than the app: a headset, the lock screen. */
  headsetPause() {
    this.send('onRemotePause', {});
    this.stopWanting();
  }

  /** A headset's pause reaches the engine as the app's next play is on its way there: the engine
   * takes the pause, then plays, and the app hears of the pause after its play is made. */
  pauseCrossesPlay() {
    this.crossed = true;
  }

  /** A headset's Play on an ended queue the store holds (`holdPlayAtEnd`), or its play/pause key. */
  headsetPlayAtEnd(toggles = false) {
    this.send('onPlayAtEnd', { toggles });
  }

  get playing(): boolean {
    return this.state === 'playing';
  }

  /** Where the engine is, as `[file, position]`. */
  get place(): [string, number] {
    return [this.queue?.files[this.file].path ?? '', this.position];
  }

  private moveTo(file: number, position: number) {
    this.file = file;
    this.position = position;
    this.tellPlace();
    this.prepare();
  }

  private play() {
    // Media3 (`Util.handlePlayButtonAction`): an ended player goes back to its item's start.
    const over = this.state === 'ended';
    if (over) {
      this.position = 0;
      this.tellPlace();
    }
    this.playWhenReady = true;
    this.prepare(over);
  }

  private stopWanting() {
    this.playWhenReady = false;
    this.go(this.state === 'playing' ? 'paused' : this.state);
  }

  private prepare(buffers = true) {
    const load = ++this.loads;
    this.go(buffers ? 'loading' : this.state);
    void turns(BUFFERS_FOR).then(() => {
      if (load === this.loads) this.ready();
    });
  }

  /** Buffered: it plays if it is to, over the end of a file into the next. */
  private ready() {
    if (!this.queue || this.state === 'ended' || this.state === 'playing') return;
    if (!this.playWhenReady) return this.go('paused');
    const { files } = this.queue;
    if (this.position >= files[this.file].duration) {
      this.go('playing');
      if (this.file === files.length - 1) return this.go('ended');
      this.file++;
      this.position = 0;
      this.tellPlace();
    }
    this.heard.push(this.place);
    this.go('playing');
  }

  private go(state: EngineState) {
    this.state = state;
    this.send('onState', { state, playWhenReady: this.playWhenReady });
  }

  private tellPlace() {
    const { file: trackIndex, position } = this;
    const duration = this.queue!.files[trackIndex].duration;
    this.send('onProgress', { trackIndex, position, duration });
  }

  private send(name: string, event: Record<string, unknown>) {
    const { book, load } = this.queue ?? {};
    this.handlers.get(name)?.({ ...event, ...(book && { book }), ...(load && { load }) });
  }

  private loadedBook(): LoadedBook | null {
    if (!this.queue) return null;
    const ended = this.state === 'ended';
    return {
      ...this.queue.book,
      files: this.queue.files.map((f) => f.path),
      trackIndex: this.file,
      position: this.position,
      rate: this.rate,
      playing: this.playWhenReady && !ended && this.state !== 'idle',
      ...(ended && { ended, askedAtEnd: this.playWhenReady }),
    };
  }
}
