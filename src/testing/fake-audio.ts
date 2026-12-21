/** The steps of a media element's natural end, in the browser's order (`FakeAudio.reachEndWith`). */
export const END_STEPS = ['timeupdate', 'pause', 'ended'] as const;
export type EndStep = (typeof END_STEPS)[number];

/**
 * A fake `<audio>` for the web engine's tests. Models the parts of HTMLMediaElement the engine
 * leans on, including the load algorithm's reset of `currentTime` and of `playbackRate` to
 * `defaultPlaybackRate` (which is what a transcoded seek, a new src each time, runs into), its
 * silent pause (no 'pause' event, so a pause() inside a load fires none either), and the
 * natural end's 'pause' before 'ended'.
 */
export class FakeAudio {
  static all: FakeAudio[] = [];
  /** Every `src` set, with the `crossOrigin` in force when it was. */
  srcLog: { src: string; crossOrigin: string | null }[] = [];
  crossOrigin: string | null = null;
  private source = '';
  get src() {
    return this.source;
  }
  set src(value: string) {
    this.source = value;
    this.srcLog.push({ src: value, crossOrigin: this.crossOrigin });
  }
  preload = '';
  volume = 1;
  currentTime = 0;
  duration = Number.NaN;
  paused = true;
  ended = false;
  readyState = 0;
  /** A MediaError once the source failed (set with `fail()`), else null. */
  error: { code: number } | null = null;
  playbackRate = 1;
  defaultPlaybackRate = 1;
  loads = 0;
  plays = 0;
  private listeners = new Map<string, Set<() => void>>();
  constructor() {
    FakeAudio.all.push(this);
  }
  addEventListener(type: string, fn: () => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: () => void) {
    this.listeners.get(type)?.delete(fn);
  }
  emit(type: string) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn();
  }
  load() {
    this.loads++;
    this.error = null;
    this.currentTime = 0;
    this.ended = false;
    this.paused = true; // silently: the load algorithm fires no 'pause'
    this.playbackRate = this.defaultPlaybackRate;
  }
  play() {
    this.plays++;
    this.paused = false;
    return Promise.resolve();
  }
  pause() {
    if (this.paused) return; // already paused: no event
    this.paused = true;
    this.emit('pause');
  }
  /** Play out to the end of the resource: the element pauses itself, then ends. */
  reachEnd() {
    this.ended = true;
    this.pause();
    this.emit('ended');
  }
  /** `reachEnd` with a press made at one step of it: at the last `timeupdate` (the element has
   * ended, its own pause still to come), at that pause or at `ended`. What the press awaits
   * settles before the next event, as a browser runs microtasks between two events. */
  async reachEndWith(step: EndStep, press: () => unknown) {
    const at = async (now: EndStep) => {
      if (now === step) void press();
      for (let i = 0; i < 20; i++) await Promise.resolve();
    };
    this.ended = true;
    await at('timeupdate');
    this.pause();
    await at('pause');
    this.emit('ended');
    await at('ended');
  }
  /** The source failed to load: the element errors (MEDIA_ERR_SRC_NOT_SUPPORTED). */
  fail() {
    this.error = { code: 4 };
    this.emit('error');
  }
  removeAttribute(name: string) {
    if (name === 'src') this.src = '';
  }
}
