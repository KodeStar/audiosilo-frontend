// Jest config for the Expo SDK 58 app. The jest-expo preset (jest 30 runtime)
// resolves and transforms React Native / Expo modules; jest.setup.ts installs
// in-memory mocks for the native storage modules. Run with `npm test`.
const path = require('path');

const [babelJest, babelOptions] = require('jest-expo/jest-preset').transform['\\.[jt]sx?$'];

// This checkout's `src/`, as the start of a transform pattern (a `src` folder above the
// checkout is not the app's).
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SRC = escapeRegExp(path.join(__dirname, 'src') + path.sep);
const SEP = escapeRegExp(path.sep);
// Whether the app is built with the React Compiler (`app.json`).
const REACT_COMPILER = require('./app.json').expo.experiments?.reactCompiler === true;
// The compiler with the options babel-preset-expo gives it for the app's code (the preset
// adds it under the `supportsReactCompiler` caller flag, as plugin `react-forget`).
function reactCompilerPlugin() {
  const { plugins } = require('@babel/core').loadOptions({
    ...babelOptions,
    filename: path.join(__dirname, 'src', 'index.ts'),
    caller: { ...babelOptions.caller, supportsReactCompiler: true },
  });
  const compiler = plugins.find((plugin) => plugin.key === 'react-forget');
  if (!compiler) throw new Error('babel-preset-expo added no React Compiler plugin');
  // The preset's own copy of the compiler (the app doesn't list it), so Jest runs what ships.
  const preset = require.resolve('babel-preset-expo');
  return [require.resolve('babel-plugin-react-compiler', { paths: [preset] }), compiler.options];
}

module.exports = {
  preset: 'jest-expo',
  // gesture-handler's own mocks of its native module (gesture-handler 3 calls it on
  // every detector mount); the preset's setup files run first.
  setupFiles: ['react-native-gesture-handler/jestSetup.js'],
  setupFilesAfterEnv: ['<rootDir>/jest.setup.ts'],
  // Recycle a worker whose heap passed 1 GiB after a suite. Under coverage a worker
  // grew past 3.5 GiB and a 5 s garbage collection pause timed out a cleanup hook
  // (#591); recycled workers stayed near 1 GiB with pauses under 0.5 s.
  workerIdleMemoryLimit: '1GiB',
  moduleNameMapper: {
    '^@/assets/(.*)$': '<rootDir>/assets/$1',
    '^@/(.*)$': '<rootDir>/src/$1',
  },
  // The app's own code is built as the app ships it: with the React Compiler on (`app.json`
  // `experiments.reactCompiler`), which memoises what a render computes against its inputs.
  // The compiler is a plugin here, not the preset's: plugins run in order and before any
  // preset, so it builds the file before `--coverage` adds istanbul's counters, which wrap
  // each default parameter or prop in an expression the compiler can't build. The tests and
  // their helpers (`src/testing/`) are not the app's and stay as written; everything else
  // takes the preset's own transform.
  transform: {
    [`^${SRC}(?!testing${SEP})(?!.*\\.test\\.).*\\.[jt]sx?$`]: [
      babelJest,
      { ...babelOptions, plugins: REACT_COMPILER ? [reactCompilerPlugin()] : [] },
    ],
  },
  // jest-expo excludes node_modules from transform; re-include the ESM packages
  // this app imports so they're transpiled rather than failing on `import`.
  transformIgnorePatterns: [
    'node_modules/(?!((jest-)?react-native|@react-native(-community)?|expo(nent)?|@expo(nent)?/.*|@expo-google-fonts/.*|@rn-primitives/.*|@react-navigation/.*|react-native-.*|uniwind|@tanstack/.*|zustand|standard-navigation|@shopify/flash-list))',
  ],
  collectCoverageFrom: ['src/**/*.{ts,tsx}', '!src/**/*.d.ts', '!src/app/**'],
  testMatch: ['**/*.test.ts', '**/*.test.tsx'],
};
