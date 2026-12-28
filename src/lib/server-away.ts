import { useCallback } from 'react';

import { ApiError, isServerAwayError } from '@/api/client';
import { useReachability } from '@/api/reachability';
import { ServerReadError } from '@/api/server-read-error';

import { useDeviceOnline } from './device-online';

/** Whether a connection's server can't be reached now: this device has no network, or the
 * server is marked down. Its downloads are then all there is of its books. */
export function useOutOfReach(): (cid: string) => boolean {
  const servers = useReachability((s) => s.online);
  const deviceOnline = useDeviceOnline();
  return useCallback(
    (cid: string) => !deviceOnline || servers[cid] === false,
    [servers, deviceOnline],
  );
}

/**
 * Whether a read of `cid`'s server failed because that server isn't answering while this
 * device has a network (fe#603): the server is marked down (`useReachability`, the shell's
 * "isn't answering") and the failure is no answer of its own (none at all, its start gate,
 * a gateway's 502 or 504: `isServerAwayError`, or anything but an `ApiError`). The page
 * says so and keeps what it has, with no Retry: the server's recovery reads its queries
 * again (`onReconnect`, provider.tsx). Only once it is marked down, so that promise holds: a
 * single failed read whose check found the server up keeps its Retry. Never with no
 * network (`offline-state.ts`'s `offline`) nor for an answer the server gave itself (any other
 * `ApiError`: a refusal, a 404, a 500).
 */
export function useServerAway(cid: string, error: unknown): boolean {
  const down = useReachability((s) => s.online[cid] === false);
  const deviceOnline = useDeviceOnline();
  if (!down || !error || !deviceOnline) return false;
  const e = error instanceof ServerReadError ? error.cause : error;
  return isServerAwayError(e) || !(e instanceof ApiError);
}
