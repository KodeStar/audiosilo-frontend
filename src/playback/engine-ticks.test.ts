import {
  engineTick,
  engineTicker,
  engineTimeout,
  engineTimeoutsTick,
  nativeTick,
  tickNatively,
} from './engine-ticks';

/** `seconds` of engine events, one a second, with no JS timer firing (Android with the
 * screen off). */
function eventsOnly(seconds: number) {
  for (let i = 0; i < seconds; i++) {
    jest.setSystemTime(Date.now() + 1_000);
    engineTick();
  }
}

describe('engineTicker', () => {
  const stops: (() => void)[] = [];
  /** A started ticker whose runs are counted; stopped after each test. */
  function counted(ms: number) {
    const fn = jest.fn();
    const t = engineTicker(fn, ms);
    stops.push(() => t.stop());
    return { fn, t };
  }

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    stops.splice(0).forEach((stop) => stop());
    jest.useRealTimers();
  });

  it('runs from engine events alone, once per interval', () => {
    const { fn, t } = counted(5_000);
    t.start();
    eventsOnly(4);
    expect(fn).not.toHaveBeenCalled();
    eventsOnly(16);
    expect(fn).toHaveBeenCalledTimes(4);
  });

  it('never runs twice in one interval when the interval and the events both fire', () => {
    const { fn, t } = counted(1_000);
    t.start();
    for (let i = 0; i < 10; i++) {
      jest.advanceTimersByTime(500);
      engineTick();
      jest.advanceTimersByTime(500); // the interval's turn
    }
    expect(fn).toHaveBeenCalledTimes(10);
  });

  it('runs on every event of a jittery cadence of about the interval', () => {
    const { fn, t } = counted(1_000);
    t.start();
    // Events about a second apart, some a little short of it (bridge latency varies).
    for (const gap of [1_000, 990, 1_010, 980, 1_000, 995]) {
      jest.setSystemTime(Date.now() + gap);
      engineTick();
    }
    expect(fn).toHaveBeenCalledTimes(6);
  });

  it('keeps the others running when one throws', () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    const first = counted(1_000);
    const second = counted(1_000);
    first.fn.mockImplementation(() => {
      throw new Error('boom');
    });
    first.t.start();
    second.t.start();
    expect(() => eventsOnly(1)).not.toThrow();
    expect(second.fn).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it('runs nothing before a start or after a stop, and a second start does not re-base', () => {
    const { fn, t } = counted(1_000);
    eventsOnly(3);
    expect(fn).not.toHaveBeenCalled();
    t.start();
    jest.setSystemTime(Date.now() + 600);
    t.start(); // already running: the next run is still 1 s after the first start
    jest.setSystemTime(Date.now() + 400);
    engineTick();
    expect(fn).toHaveBeenCalledTimes(1);
    t.stop();
    eventsOnly(3);
    jest.advanceTimersByTime(3_000);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  describe('with a period that changes while it runs', () => {
    let every = 1_000;
    function paced() {
      const fn = jest.fn();
      const t = engineTicker(fn, 1_000, () => every);
      stops.push(() => t.stop());
      return { fn, t };
    }
    beforeEach(() => {
      every = 1_000;
    });

    it('waits the longer period from the last run, by events or by the interval alone', () => {
      const events = paced();
      events.t.start();
      eventsOnly(2);
      expect(events.fn).toHaveBeenCalledTimes(2);
      every = 4_000;
      eventsOnly(3);
      expect(events.fn).toHaveBeenCalledTimes(2);
      eventsOnly(1);
      expect(events.fn).toHaveBeenCalledTimes(3);
      events.t.stop();

      const timers = paced();
      timers.t.start();
      jest.advanceTimersByTime(8_000);
      expect(timers.fn).toHaveBeenCalledTimes(2);
    });

    it('runs at the first check once a shorter period is already past', () => {
      every = 4_000;
      const { fn, t } = paced();
      t.start();
      eventsOnly(2);
      expect(fn).not.toHaveBeenCalled();
      every = 1_000;
      eventsOnly(1);
      expect(fn).toHaveBeenCalledTimes(1);
      // From that run on, not from the start: no second run inside the new period.
      jest.setSystemTime(Date.now() + 500);
      engineTick();
      expect(fn).toHaveBeenCalledTimes(1);
    });

    it('check() runs it when due, and only while it is running', () => {
      every = 4_000;
      const { fn, t } = paced();
      expect(t.check()).toBe(false);
      expect(fn).not.toHaveBeenCalled();
      expect(t.running()).toBe(false);
      t.start();
      expect(t.running()).toBe(true);
      jest.setSystemTime(Date.now() + 2_000);
      expect(t.check()).toBe(false);
      expect(fn).not.toHaveBeenCalled();
      every = 1_000;
      // It answers whether it ran.
      expect(t.check()).toBe(true);
      expect(t.check()).toBe(false);
      expect(fn).toHaveBeenCalledTimes(1);
      t.stop();
      expect(t.running()).toBe(false);
    });
  });

  it('skips one that an earlier one stopped in the same pass', () => {
    const second = counted(1_000);
    const first = counted(1_000);
    first.fn.mockImplementation(() => second.t.stop());
    first.t.start();
    second.t.start();
    eventsOnly(1);
    expect(first.fn).toHaveBeenCalledTimes(1);
    expect(second.fn).not.toHaveBeenCalled();
  });
});

describe('engineTimeout', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('runs once from its timer', () => {
    const fn = jest.fn();
    engineTimeout(fn, 3_000);
    jest.advanceTimersByTime(2_999);
    expect(fn).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    eventsOnly(5);
    jest.advanceTimersByTime(10_000);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  // fe#158: Android pauses the timer with the screen off; an engine event past the deadline
  // runs it, and the timer does not run it again.
  it('runs once from the first engine event past its deadline', () => {
    const fn = jest.fn();
    engineTimeout(fn, 3_000);
    eventsOnly(2);
    expect(fn).not.toHaveBeenCalled();
    eventsOnly(1);
    expect(fn).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(10_000);
    eventsOnly(3);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('never runs once cancelled', () => {
    const fn = jest.fn();
    engineTimeout(fn, 3_000).cancel();
    eventsOnly(5);
    jest.advanceTimersByTime(10_000);
    expect(fn).not.toHaveBeenCalled();
  });

  // The store's late landing: its tickers wait a turn, the stall watchdog does not.
  it('runs a timeout past its deadline from engineTimeoutsTick, and no ticker', () => {
    const fn = jest.fn();
    const tick = jest.fn();
    const ticker = engineTicker(tick, 1_000);
    ticker.start();
    engineTimeout(fn, 3_000);
    jest.setSystemTime(Date.now() + 3_000);
    engineTimeoutsTick();
    expect(fn).toHaveBeenCalledTimes(1);
    expect(tick).not.toHaveBeenCalled();
    ticker.stop();
  });

  it('does not run one an earlier timeout cancelled in the same pass', () => {
    const second = jest.fn();
    let later: { cancel(): void } | undefined;
    engineTimeout(() => later?.cancel(), 3_000);
    later = engineTimeout(second, 3_000);
    eventsOnly(3);
    jest.advanceTimersByTime(10_000);
    expect(second).not.toHaveBeenCalled();
  });
});

// Android with the screen off and the loaded book over: no JS timer, and no engine event either.
describe('the native tick (fe#723)', () => {
  const ask = jest.fn((_ms: number) => {});
  beforeEach(() => {
    jest.useFakeTimers();
    ask.mockClear();
    tickNatively(ask);
  });
  afterEach(() => {
    tickNatively(() => {});
    jest.useRealTimers();
  });

  it('is asked for the earliest limit, and for none once none is left', () => {
    const late = engineTimeout(() => {}, 35_000);
    const early = engineTimeout(() => {}, 10_000);
    engineTimeout(() => {}, 20_000).cancel();
    expect(ask.mock.calls).toEqual([[35_000], [10_000]]);
    jest.setSystemTime(Date.now() + 4_000);
    early.cancel();
    // The earlier tick stands, and asks for the next as it lands.
    expect(ask).toHaveBeenCalledTimes(2);
    jest.setSystemTime(Date.now() + 6_000);
    nativeTick();
    expect(ask).toHaveBeenLastCalledWith(25_000);
    late.cancel();
    expect(ask).toHaveBeenLastCalledWith(0);
  });

  it('runs what is due and asks for the next; one that came early is asked for again', () => {
    const first = jest.fn();
    const second = jest.fn();
    engineTimeout(first, 3_000);
    const rest = engineTimeout(second, 10_000);
    jest.setSystemTime(Date.now() + 2_990);
    nativeTick();
    expect(first).not.toHaveBeenCalled();
    expect(ask).toHaveBeenLastCalledWith(10);
    jest.setSystemTime(Date.now() + 10);
    nativeTick();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
    expect(ask).toHaveBeenLastCalledWith(7_000);
    rest.cancel();
  });
});
