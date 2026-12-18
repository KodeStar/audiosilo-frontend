import { useCallback, useState } from 'react';

import { ApiError, apiErrorKind } from '@/api/client';
import { useApiKeys, useCreateApiKey, useRevokeApiKey } from '@/api/hooks';
import type { ApiKey, ApiKeyCreated } from '@/api/types';
import i18n from '@/i18n';
import { useUnreadQuery } from '@/lib/offline-state';

/**
 * Owns the API-keys section's UI state (name input, the one-time secret reveal, and
 * the revoke confirmation) on top of the connection-scoped React Query hooks, so the
 * account screen owns the reveal dialog and the revoke confirmation while the section
 * just reads/drives this state.
 *
 * `enabled` allows the list for this account. The query checks the server's capability.
 */
export function useApiKeysManager(connectionId: string, enabled: boolean) {
  const list = useApiKeys(enabled, connectionId);
  const unread = useUnreadQuery(list);
  const createMut = useCreateApiKey(connectionId);
  const revokeMut = useRevokeApiKey(connectionId);

  const [label, setLabelState] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  const [created, setCreated] = useState<ApiKeyCreated | null>(null);
  const [pendingRevoke, setPendingRevoke] = useState<ApiKey | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  // Editing the name clears a stale "could not create" error so it can't linger under a
  // field the user has since corrected (it only re-shows on the next failed create).
  const setLabel = useCallback((value: string) => {
    setLabelState(value);
    setCreateError(null);
  }, []);

  /** Mints a key from the typed name; resolves true once it exists (the secret is then
   * in `created`), false when nothing was made (no name, one already in flight, or a
   * failure, which `createError` explains). */
  const create = useCallback(async (): Promise<boolean> => {
    const name = label.trim();
    // Guard an empty label (server 400s) AND an in-flight create: the Create button is
    // disabled while pending, but the keyboard-submit path (onSubmitEditing) is not, so
    // without the isPending check a second Return before the round-trip resolves would
    // mint a duplicate key.
    if (!name || createMut.isPending) return false;
    setCreateError(null);
    try {
      const res = await createMut.mutateAsync(name);
      setCreated(res); // reveal the one-time secret; the list refresh happens onSuccess
      setLabelState('');
      return true;
    } catch (e) {
      setCreateError(createErrorText(e));
      return false;
    }
  }, [label, createMut]);

  const requestRevoke = useCallback((key: ApiKey) => {
    setRevokeError(null);
    setPendingRevoke(key);
  }, []);
  const cancelRevoke = useCallback(() => setPendingRevoke(null), []);
  const confirmRevoke = useCallback(() => {
    const key = pendingRevoke;
    setPendingRevoke(null);
    if (!key) return;
    setRevokeError(null);
    // Fire-and-forget, but surface a failure: a silently-failed revoke of a leaked key
    // would leave the user believing a still-live credential is dead.
    revokeMut.mutate(key.id, {
      onError: (e) =>
        setRevokeError(e instanceof ApiError ? e.message : i18n.t('settings.apiKeys.revokeError')),
    });
  }, [pendingRevoke, revokeMut]);

  return {
    keys: list.data ?? [],
    isLoading: list.isPending,
    unread,
    error: list.error,
    /** Read the list again (the load error's Retry). */
    refetch: list.refetch,
    label,
    setLabel,
    canCreate: label.trim().length > 0 && !createMut.isPending,
    createBusy: createMut.isPending,
    createError,
    create,
    created,
    dismissCreated: useCallback(() => setCreated(null), []),
    pendingRevoke,
    requestRevoke,
    confirmRevoke,
    cancelRevoke,
    revokeError,
  };
}

export type ApiKeysManager = ReturnType<typeof useApiKeysManager>;

/** Why a key wasn't made: a kid's account can't have one (8b-1, a coded 403 the page
 * never offers, `kid_account`), in the app's words; else the server's own line (the label
 * rules it alone knows), or a generic one with no answer at all. */
function createErrorText(e: unknown): string {
  if (apiErrorKind(e) === 'kid_account') return i18n.t('settings.apiKeys.kidError');
  return e instanceof ApiError ? e.message : i18n.t('settings.apiKeys.createError');
}
