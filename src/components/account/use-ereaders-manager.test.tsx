import { act, render } from '@testing-library/react-native';

// The manager over mocked hooks: what it does with the name, the made token and End,
// without a query client (the card's own test drives the real hooks).
const mockList = { data: undefined, isPending: false, isPaused: false, error: null };
const mockCreate = { mutateAsync: jest.fn(), reset: jest.fn(), isPending: false };
const mockRevoke = { mutate: jest.fn(), isPending: false, variables: undefined };
jest.mock('@/api/hooks', () => ({
  CapabilityError: jest.requireActual('@/api/hooks').CapabilityError,
  useCapability: () => true,
  useReaderTokens: () => mockList,
  useCreateReaderToken: () => mockCreate,
  useRevokeReaderToken: () => mockRevoke,
}));
jest.mock('@/api/provider', () => ({
  useOptionalApi: () => ({ baseUrl: 'https://h' }),
}));

/* eslint-disable import/first */
import { useEreadersManager } from './use-ereaders-manager';
/* eslint-enable import/first */

async function mountHook<T>(useHook: () => T): Promise<() => T> {
  const ref: { value: T | null } = { value: null };
  function Probe() {
    ref.value = useHook();
    return null;
  }
  await render(<Probe />);
  return () => ref.value as T;
}

beforeEach(() => {
  mockCreate.mutateAsync.mockReset();
  mockCreate.reset.mockReset();
});

describe('useEreadersManager', () => {
  it('makes one token when the name is submitted twice before the first answers', async () => {
    let answer: (v: unknown) => void = () => {};
    mockCreate.mutateAsync.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    const hook = await mountHook(() => useEreadersManager('s.1'));
    await act(async () => hook().setName('Kobo Clara'));
    // Both from the same render: `isPending` has not moved yet.
    const create = hook().create;
    let first: Promise<boolean> = Promise.resolve(false);
    let second: Promise<boolean> = Promise.resolve(false);
    await act(async () => {
      first = create();
      second = create();
    });
    expect(mockCreate.mutateAsync).toHaveBeenCalledTimes(1);
    await act(async () =>
      answer({
        secret: 's',
        username: 'evie',
        kosync_path: '/kosync',
        opds_path: '/opds',
        reader: { id: 1, name: 'Kobo Clara', created_at: '', last_seen: null },
      }),
    );
    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(false);
    expect(hook().made).toEqual({
      name: 'Kobo Clara',
      username: 'evie',
      secret: 's',
      sync: 'https://h/kosync',
      opds: 'https://h/opds',
    });
    // The write's own copy of the answer is dropped at once; dismissed, nothing holds the
    // secret.
    expect(mockCreate.reset).toHaveBeenCalledTimes(1);
    await act(async () => hook().dismissMade());
    expect(hook().made).toBeNull();
  });

  it('asks nothing for a blank name', async () => {
    const hook = await mountHook(() => useEreadersManager('s.1'));
    await act(async () => hook().setName('   '));
    expect(hook().canCreate).toBe(false);
    await act(async () => {
      await hook().create();
    });
    expect(mockCreate.mutateAsync).not.toHaveBeenCalled();
  });
});
