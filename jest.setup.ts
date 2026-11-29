// Global test setup: in-memory mocks for the native storage modules, so the
// storage / session / sync layers run unchanged without a device or browser.

// Initialise i18next (English) so components using `useTranslation` and the
// locale-aware formatters resolve strings under the fallback catalog in tests.
import '@/i18n';

// React 19 gates act(...) support behind this flag; @testing-library/react-native's
// render/renderHook need it so component + hook tests flush state updates. The
// pure-logic suites are unaffected (they render nothing).
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

jest.mock('@react-native-async-storage/async-storage', () => {
  const store = new Map<string, string>();
  return {
    __esModule: true,
    default: {
      getItem: jest.fn((k: string) => Promise.resolve(store.has(k) ? store.get(k)! : null)),
      setItem: jest.fn((k: string, v: string) => {
        store.set(k, v);
        return Promise.resolve();
      }),
      removeItem: jest.fn((k: string) => {
        store.delete(k);
        return Promise.resolve();
      }),
      clear: jest.fn(() => {
        store.clear();
        return Promise.resolve();
      }),
      // AsyncStorage 3's batch calls (the identity migration reads and writes its documents
      // in one go).
      getMany: jest.fn((keys: string[]) =>
        Promise.resolve(Object.fromEntries(keys.map((k) => [k, store.get(k) ?? null]))),
      ),
      setMany: jest.fn((entries: Record<string, string>) => {
        for (const [k, v] of Object.entries(entries)) store.set(k, v);
        return Promise.resolve();
      }),
      removeMany: jest.fn((keys: string[]) => {
        for (const k of keys) store.delete(k);
        return Promise.resolve();
      }),
    },
  };
});

// react-native-reanimated 4's own `mock` entry imports the real index, which
// eagerly initialises the native Worklets module and throws under Node. So we
// provide a small self-contained mock: animations resolve synchronously (timing
// callbacks fire with `finished: true`) so the UI primitives' enter/exit logic is
// deterministic in tests, and `Animated.*` map to plain RN components. Reduced
// motion defaults to false; a test can flip it via
// `(useReducedMotion as jest.Mock).mockReturnValue(true)`.
jest.mock('react-native-reanimated', () => {
  const { View, Text, ScrollView } = require('react-native');
  const identity = <T>(v: T) => v;
  const easingCurve = (t: number) => t;
  const easingFactory = () => easingCurve;
  const Easing = {
    linear: easingCurve,
    ease: easingCurve,
    quad: easingCurve,
    cubic: easingCurve,
    in: easingFactory,
    out: easingFactory,
    inOut: easingFactory,
    bezier: () => ({ factory: easingFactory }),
  };
  return {
    __esModule: true,
    default: { View, Text, ScrollView, createAnimatedComponent: identity },
    View,
    Text,
    ScrollView,
    createAnimatedComponent: identity,
    // `get`/`set` too: the React Compiler-safe accessors the Slider uses. One object per
    // component instance, like the real hook (a memo that lists it stays stable).
    useSharedValue: <V>(init: V) =>
      require('react').useState(() => {
        const sv = {
          _isReanimatedSharedValue: true,
          value: init,
          get: () => sv.value,
          set: (next: unknown) => {
            sv.value = (typeof next === 'function' ? next(sv.value) : next) as V;
          },
        };
        return sv;
      })[0],
    // Gesture Handler 3 reads shared-value config and composes UI-thread handlers.
    // Its Jest controller delivers events on JS.
    isSharedValue: (v: { _isReanimatedSharedValue?: boolean } | null | undefined) =>
      v?._isReanimatedSharedValue === true,
    useComposedEventHandler: () => undefined,
    // A module-level shared value (the skeletons' shared shimmer clock).
    makeMutable: <V>(init: V) => ({ value: init, _isReanimatedSharedValue: true }),
    useAnimatedStyle: (fn: () => unknown) => (typeof fn === 'function' ? fn() : {}),
    useDerivedValue: (fn: () => unknown) => ({
      _isReanimatedSharedValue: true,
      value: typeof fn === 'function' ? fn() : undefined,
    }),
    useReducedMotion: jest.fn(() => false),
    withTiming: (to: unknown, _c?: unknown, cb?: (finished: boolean) => void) => {
      if (typeof cb === 'function') cb(true);
      return to;
    },
    withSpring: (to: unknown, _c?: unknown, cb?: (finished: boolean) => void) => {
      if (typeof cb === 'function') cb(true);
      return to;
    },
    withDelay: (_d: number, anim: unknown) => anim,
    withRepeat: (anim: unknown) => anim,
    withSequence: (...anims: unknown[]) => anims[anims.length - 1],
    cancelAnimation: () => {},
    runOnJS:
      <A extends unknown[]>(fn: (...args: A) => unknown) =>
      (...args: A) =>
        fn(...args),
    runOnUI:
      <A extends unknown[]>(fn: (...args: A) => unknown) =>
      (...args: A) =>
        fn(...args),
    interpolate: (x: number) => x,
    Extrapolation: { CLAMP: 'clamp', EXTEND: 'extend', IDENTITY: 'identity' },
    Easing,
    ReduceMotion: { System: 'system', Never: 'never', Always: 'always' },
    // Layout-animation builders (`FadeIn.duration(200).reduceMotion(...)`): every
    // modifier returns the same chainable stub; the mocked Animated views ignore them.
    // `<LayoutAnimationConfig skipEntering>`: renders its children (no animations here).
    LayoutAnimationConfig: ({ children }: { children: unknown }) => children,
    ...Object.fromEntries(
      [
        'FadeIn',
        'FadeOut',
        'FadeInUp',
        'FadeInDown',
        'SlideInDown',
        'SlideOutDown',
        'SlideInUp',
        'SlideOutUp',
        'LinearTransition',
      ].map((n) => {
        const builder: Record<string, unknown> = {};
        for (const m of [
          'duration',
          'delay',
          'reduceMotion',
          'withInitialValues',
          'easing',
          'springify',
          'damping',
        ])
          builder[m] = () => builder;
        return [n, builder];
      }),
    ),
  };
});

jest.mock('expo-secure-store', () => {
  const store = new Map<string, string>();
  return {
    __esModule: true,
    getItemAsync: jest.fn((k: string) => Promise.resolve(store.has(k) ? store.get(k)! : null)),
    setItemAsync: jest.fn((k: string, v: string) => {
      store.set(k, v);
      return Promise.resolve();
    }),
    deleteItemAsync: jest.fn((k: string) => {
      store.delete(k);
      return Promise.resolve();
    }),
  };
});

// FlashList v2 measures its parent and items natively (nothing under Node). Fixed
// measurements - a 400x900 viewport of 100x100 items, the values of the package's own
// `jestSetup.js`, whose FlashList -> RecyclerView swap no longer matches its exports -
// let a list render its first items in tests.
jest.mock('@shopify/flash-list/dist/recyclerview/utils/measureLayout', () => {
  const viewport = { x: 0, y: 0, width: 400, height: 900 };
  return {
    ...jest.requireActual('@shopify/flash-list/dist/recyclerview/utils/measureLayout'),
    measureParentSize: jest.fn(() => viewport),
    measureFirstChildLayout: jest.fn(() => viewport),
    measureItemLayout: jest.fn(() => ({ x: 0, y: 0, width: 100, height: 100 })),
  };
});

// React Native's jest preset reports a system font scale of 2, which every layout that reads
// the text scale (`@/lib/text-scale`) would take for large text. Tests start at the default
// size (1); a large-text test sets its own with `setFontScale` (`@/testing/font-scale`).
{
  const { Dimensions } = require('react-native') as typeof import('react-native');
  const set = (Dimensions as unknown as { set: (dims: object) => void }).set;
  set({
    window: { ...Dimensions.get('window'), fontScale: 1 },
    screen: { ...Dimensions.get('screen'), fontScale: 1 },
  });
}
