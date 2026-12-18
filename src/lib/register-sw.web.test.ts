/**
 * @jest-environment ./src/testing/jsdom-environment.js
 */

function setup(
  readyState: DocumentReadyState,
  dev: boolean,
  language = 'en',
  secure = true,
  registration: object = Object.assign(new EventTarget(), { installing: null }),
) {
  jest.resetModules();
  const register = jest.fn(() => Promise.resolve(registration));
  Object.defineProperty(navigator, 'serviceWorker', { value: { register }, configurable: true });
  Object.defineProperty(window, 'isSecureContext', { value: secure, configurable: true });
  Object.defineProperty(document, 'readyState', { value: readyState, configurable: true });
  jest.isolateModules(() => {
    jest.doMock('./base-url', () => ({ BASE_URL: dev ? '' : '/web', IS_DEV: dev }));
    jest.doMock('@/i18n/language-provider', () => ({
      readLanguagePref: () => Promise.resolve('system'),
      resolveLanguage: () => language,
    }));
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('./register-sw.web');
  });
  return register;
}

/** Let the registration's awaits (the saved language) settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

it('registers even if the export has already fired load', async () => {
  const register = setup('complete', false);
  await settle();
  expect(register).toHaveBeenCalledWith('/web/sw.js');
});

it('waits for load, registering with the resolved language for the offline precache', async () => {
  const register = setup('loading', false, 'fr');
  expect(register).not.toHaveBeenCalled();
  window.dispatchEvent(new Event('load'));
  await settle();
  expect(register).toHaveBeenCalledWith('/web/sw.js?lang=fr');
});

it('uses media-only mode in dev, whatever the language', () => {
  expect(setup('complete', true, 'es')).toHaveBeenCalledWith('/sw.js?dev=1');
});

it('skips registration on an insecure page', async () => {
  const register = setup('complete', false, 'en', false);
  await settle();
  expect(register).not.toHaveBeenCalled();
});

/** A worker installing, and its failure. */
function newWorker() {
  const worker = Object.assign(new EventTarget(), { state: 'installing' });
  const fail = () => {
    worker.state = 'redundant';
    worker.dispatchEvent(new Event('statechange'));
  };
  return { worker, fail };
}

/** A registration whose new worker is installing over `activeUrl`'s. */
function updating(activeUrl: string) {
  const { worker: installing, fail } = newWorker();
  const active = { scriptURL: activeUrl, postMessage: jest.fn() };
  const registration = Object.assign(new EventTarget(), {
    installing: installing as EventTarget | null,
    active,
  });
  return { registration, active, fail };
}

it('asks a worker from before the build manifest to precache when the new one fails to install', async () => {
  const { registration, active, fail } = updating('https://h/web/sw.js?build=old');
  setup('complete', false, 'en', true, registration);
  await settle();
  expect(active.postMessage).not.toHaveBeenCalled();
  fail();
  expect(active.postMessage).toHaveBeenCalledWith({ type: 'precache' });
});

it('asks nothing of a current worker kept after a failed update', async () => {
  const { registration, active, fail } = updating('https://h/web/sw.js?lang=fr');
  setup('complete', false, 'en', true, registration);
  await settle();
  fail();
  expect(active.postMessage).not.toHaveBeenCalled();
});

// fe#469 polish: a tab left open past a deploy finds the new worker by the browser's own
// update check, after the registration this page made.
it("asks the old worker after a later update check's install fails too (a long-open tab)", async () => {
  const { registration, active } = updating('https://h/web/sw.js?build=old');
  registration.installing = null;
  setup('complete', false, 'en', true, registration);
  await settle();
  const { worker, fail } = newWorker();
  registration.installing = worker;
  registration.dispatchEvent(new Event('updatefound'));
  // The same install found twice is watched once.
  registration.dispatchEvent(new Event('updatefound'));
  fail();
  expect(active.postMessage).toHaveBeenCalledTimes(1);
  expect(active.postMessage).toHaveBeenCalledWith({ type: 'precache' });
});
