import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react-native';

import { qk } from '@/api/query-keys';
import { type Connection, useSession } from '@/stores/session';

import { ServerRefusal } from './server-refusal-state';

const hearthside = {
  id: 'c',
  name: 'Hearthside',
  serverUrl: 'https://books.example',
  token: 't',
  user: { username: 'chris' },
} as unknown as Connection;

afterEach(() => useSession.setState({ connections: [] }));

// fe#461: the proxy's notice offers Retry, which asks the server's /server again (the gated
// reads follow once it answers).
it("asks /server again from a proxy's notice", async () => {
  useSession.setState({ connections: [hearthside] });
  const qc = new QueryClient();
  const refetch = jest.spyOn(qc, 'refetchQueries').mockResolvedValue();
  await render(
    <QueryClientProvider client={qc}>
      <ServerRefusal connectionId="c" proxy />
    </QueryClientProvider>,
  );
  expect(screen.getByText(/sign-in proxy for Hearthside turned this device away/)).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Retry' }));
  expect(refetch).toHaveBeenCalledWith({ queryKey: qk.server('c') });
  // And the connection's reads on screen that failed (a list the proxy refused while /server
  // got through, which /server answering never asks again); never another server's.
  const filters = refetch.mock.calls
    .map(([f]) => f as { type?: string; predicate?: (q: unknown) => boolean })
    .find((f) => f.predicate);
  expect(filters?.type).toBe('active');
  const query = (key: unknown[], status: string) => ({ queryKey: key, state: { status } });
  expect(filters?.predicate?.(query(['history', 'c'], 'error'))).toBe(true);
  expect(filters?.predicate?.(query(['history', 'c'], 'success'))).toBe(false);
  expect(filters?.predicate?.(query(['history', 'other'], 'error'))).toBe(false);
  expect(filters?.predicate?.(query(['server', 'c'], 'error'))).toBe(false);
});

it('asks to sign in again instead once the sign-in has ended, with no Retry', async () => {
  useSession.setState({ connections: [{ ...hearthside, needsReconnect: 'auth' }] });
  await render(
    <QueryClientProvider client={new QueryClient()}>
      <ServerRefusal connectionId="c" proxy />
    </QueryClientProvider>,
  );
  expect(screen.queryByText(/turned this device away/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
});
