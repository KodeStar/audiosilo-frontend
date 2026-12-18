import { useQueryClient } from '@tanstack/react-query';
import { useGlobalSearchParams, usePathname, useSegments } from 'expo-router';
import { type ReactNode, useSyncExternalStore } from 'react';

import { useApis, useCid } from '@/api/provider';
import { queueConnectionId } from '@/components/upnext/up-next-model';
import { firstParam } from '@/lib/paths';
import { usePlayer } from '@/playback/store';
import { useLibrarySelection } from '@/stores/library-selection';

import {
  startPage,
  startStartupQueries,
  startupQueries,
  startupQueriesComplete,
  subscribeStartupQueries,
} from './startup-queries';

/**
 * Mounts the first signed-in app page (`children`) once its queries settle or the wait
 * expires, `fallback` until then. Rendered by the gate once it is open (signed in, the
 * person chosen). It reads the route, so it renders again at each navigation, but alone:
 * the gate around the shell does not (fe#469), and `children`, the same element each
 * time, is not rendered again.
 */
export function StartupGate({ children, fallback }: { children: ReactNode; fallback: ReactNode }) {
  const client = useQueryClient();
  const apis = useApis();
  const defaultCid = useCid();
  const [root] = useSegments();
  const pathname = usePathname();
  const { mode } = useGlobalSearchParams<{ mode?: string | string[] }>();
  // Connect, demo and profile choice lead to another page. Keep the anchored Home from
  // mounting beneath them. A direct link to a player or reader modal still needs the shell.
  // Asked while rendering, so answers already cached open the page in this very render.
  if (root && root !== 'connect' && root !== 'demo' && root !== 'profiles') {
    startStartupQueries(client, () => {
      const queueCid = queueConnectionId(
        usePlayer.getState().nowPlaying?.connectionId,
        defaultCid,
        apis.map(({ connection }) => connection),
      );
      return startupQueries(
        startPage(pathname, firstParam(mode)),
        apis,
        useLibrarySelection.getState().selection,
        defaultCid,
        queueCid,
      );
    });
  }
  const complete = useSyncExternalStore(
    subscribeStartupQueries,
    startupQueriesComplete,
    startupQueriesComplete,
  );
  return complete ? children : fallback;
}
