// Under concurrent coverage the first load of the session and profiles took up to 19 s.
export const COLD_MODULE_LOAD_MS = 60_000;

/** Build the dependency graph once before any test starts its clock. Each call then
 * evaluates a fresh copy, with any mocks for that particular tab or launch. */
export function freshModules<T>(load: () => T) {
  beforeAll(() => {
    jest.isolateModules(load);
  }, COLD_MODULE_LOAD_MS);

  return (setup?: () => void): T => {
    let modules!: T;
    jest.isolateModules(() => {
      setup?.();
      modules = load();
    });
    return modules;
  };
}
