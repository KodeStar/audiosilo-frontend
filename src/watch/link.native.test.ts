const mockCancelPair = jest.fn();
const mockNative: { isSupported: () => boolean; cancelPair?: typeof mockCancelPair } = {
  isSupported: () => true,
};
jest.mock('../../modules/audiosilo-watch', () => ({ __esModule: true, default: mockNative }));

function readLink() {
  jest.resetModules();
  return jest.requireActual<typeof import('./link.native')>('./link.native').watchLink;
}

describe('native pair cancellation', () => {
  it('passes just the canonical account to the native link', async () => {
    mockNative.cancelPair = mockCancelPair;
    await readLink().cancelPair?.('srv.7');
    expect(mockCancelPair.mock.calls).toEqual([['srv.7']]);
  });

  it('works with a binary that predates cancellation', () => {
    delete mockNative.cancelPair;
    const link = readLink();
    expect(link.supported).toBe(true);
    expect(link.cancelPair).toBeUndefined();
  });
});
