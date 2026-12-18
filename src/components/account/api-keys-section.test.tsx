import { fireEvent, render, screen, within } from '@testing-library/react-native';

import { ApiError } from '@/api/client';

import { ApiKeysSection } from './api-keys-section';
import type { ApiKeysManager } from './use-api-keys-manager';

// The section is the view over its manager (`useApiKeysManager`, tested on its own).
function manager(over: Partial<ApiKeysManager> = {}): ApiKeysManager {
  return {
    keys: [],
    isLoading: false,
    unread: null,
    error: null,
    refetch: jest.fn(),
    label: '',
    setLabel: jest.fn(),
    canCreate: false,
    createBusy: false,
    createError: null,
    create: jest.fn(async () => false),
    created: null,
    dismissCreated: jest.fn(),
    pendingRevoke: null,
    requestRevoke: jest.fn(),
    confirmRevoke: jest.fn(),
    cancelRevoke: jest.fn(),
    revokeError: null,
    ...over,
  } as unknown as ApiKeysManager;
}

// fe#461: the list's load error offers Retry, as the other Account cards' do.
it('says a list it could not read, with Retry', async () => {
  const m = manager({ unread: 'failed', error: new ApiError(500, 'database is locked') });
  await render(<ApiKeysSection manager={m} supported connectionId="s.1" />);
  const failed = screen.getByTestId('api-keys-error');
  expect(within(failed).getByText('Could not load your API keys.')).toBeTruthy();
  await fireEvent.press(within(failed).getByRole('button', { name: 'Retry' }));
  expect(m.refetch).toHaveBeenCalledTimes(1);
});
