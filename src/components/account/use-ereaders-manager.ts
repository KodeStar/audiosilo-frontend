import { useCallback, useRef, useState } from 'react';

import {
  CapabilityError,
  useCapability,
  useCreateReaderToken,
  useReaderTokens,
  useRevokeReaderToken,
} from '@/api/hooks';
import { useOptionalApi } from '@/api/provider';
import type { ReaderToken } from '@/api/types';
import i18n from '@/i18n';
import { ereaderErrorKind, ereaderUrls, MAX_EREADERS, validEreaderName } from '@/lib/ereader';
import { useUnreadQuery } from '@/lib/offline-state';
import { useSession } from '@/stores/session';

/** A token just made, what the made dialog shows once: its name, what KOReader signs in
 * with (the username and the secret) and the full addresses. Held in this hook's state
 * only, never stored: dismissed, it is gone. */
export type EreaderMade = {
  name: string;
  username: string;
  secret: string;
  sync: string;
  /** The OPDS catalog's address, null on a server without the catalog. */
  opds: string | null;
};

/**
 * Owns the E-readers card's state (the name being typed, the token just made, the End
 * confirmation) on top of the connection-scoped hooks, as `useApiKeysManager` does for API
 * keys. Mounted only for an account the server gives tokens to (not a demo one); the query
 * also checks the server's `kosync`.
 */
export function useEreadersManager(connectionId: string) {
  const list = useReaderTokens(connectionId);
  const unread = useUnreadQuery(list);
  const createMut = useCreateReaderToken(connectionId);
  const revokeMut = useRevokeReaderToken(connectionId);
  const api = useOptionalApi(connectionId);
  const opds = useCapability('opds', connectionId) === true;

  const [name, setNameState] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  const [made, setMade] = useState<EreaderMade | null>(null);
  const [pendingEnd, setPendingEnd] = useState<ReaderToken | null>(null);
  const [endError, setEndError] = useState<string | null>(null);
  // Set before the request, so a second Return (the field's submit is not disabled while
  // the first is in flight) can't make a second token before `isPending` re-renders.
  const creating = useRef(false);

  // Editing the name clears a stale "couldn't connect" under the field.
  const setName = useCallback((value: string) => {
    setNameState(value);
    setCreateError(null);
  }, []);

  /** Makes a token from the typed name; resolves true once it exists (it is then in
   * `made`), false when nothing was made (a name the server would refuse, one already in
   * flight, or a failure, which `createError` says). */
  const create = useCallback(async (): Promise<boolean> => {
    const typed = name.trim();
    if (!validEreaderName(typed) || creating.current) return false;
    if (!api) {
      setCreateError(i18n.t('account.ereaders.createError'));
      return false;
    }
    creating.current = true;
    setCreateError(null);
    try {
      const res = await createMut.mutateAsync(typed);
      // The address an e-reader should reach this server at, as the calendar link's.
      const addresses = useSession
        .getState()
        .connections.find((c) => c.id === connectionId)?.addresses;
      setMade({
        name: res.reader.name,
        username: res.username,
        secret: res.secret,
        ...ereaderUrls(res, addresses, api.baseUrl, opds),
      });
      // The secret now lives only in `made`: drop the write's copy of the answer.
      createMut.reset();
      setNameState('');
      return true;
    } catch (e) {
      setCreateError(createErrorText(e));
      return false;
    } finally {
      creating.current = false;
    }
  }, [name, api, createMut, connectionId, opds]);

  const requestEnd = useCallback((reader: ReaderToken) => {
    setEndError(null);
    setPendingEnd(reader);
  }, []);
  const cancelEnd = useCallback(() => setPendingEnd(null), []);
  const confirmEnd = useCallback(() => {
    const reader = pendingEnd;
    setPendingEnd(null);
    if (!reader) return;
    setEndError(null);
    // Say a failure: a token believed ended but still live would keep the e-reader syncing.
    // Each End's own promise, not `mutate`'s per-call `onError`: that one is dropped once a
    // second End starts before the first is answered.
    void revokeMut.mutateAsync(reader.id).catch((e: unknown) => {
      const kind = ereaderErrorKind(e);
      // Ended already (elsewhere): the list is read again and the row goes.
      if (kind === 'gone' || e instanceof CapabilityError) return;
      setEndError(
        i18n.t(kind === 'tooMany' ? 'common.tooManyTries' : 'account.ereaders.endError', {
          name: reader.name,
        }),
      );
    });
  }, [pendingEnd, revokeMut]);

  const valid = validEreaderName(name);
  return {
    readers: list.data?.readers ?? [],
    isLoading: list.isPending,
    unread,
    error: list.error,
    refetch: list.refetch,
    name,
    setName,
    /** Forget a refusal under the name (the Connect dialog opened again). */
    clearCreateError: useCallback(() => setCreateError(null), []),
    nameTooLong: !valid && name.trim().length > 0,
    canCreate: valid && !createMut.isPending,
    createBusy: createMut.isPending,
    createError,
    create,
    made,
    dismissMade: useCallback(() => setMade(null), []),
    pendingEnd,
    requestEnd,
    confirmEnd,
    cancelEnd,
    endBusyId: revokeMut.isPending ? revokeMut.variables : undefined,
    endError,
  };
}

export type EreadersManager = ReturnType<typeof useEreadersManager>;

/** Why no token was made, in the app's words (never the server's English). */
function createErrorText(e: unknown): string {
  switch (ereaderErrorKind(e)) {
    case 'limit':
      return i18n.t('account.ereaders.limit', { max: MAX_EREADERS });
    case 'tooMany':
      return i18n.t('common.tooManyTries');
    default:
      return i18n.t('account.ereaders.createError');
  }
}
