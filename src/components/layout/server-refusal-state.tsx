import { QueryClientContext } from '@tanstack/react-query';
import { useContext } from 'react';
import { useTranslation } from 'react-i18next';

import { isSignedOutError } from '@/api/client';
import { qk } from '@/api/query-keys';
import { type RefusedServer, refusedServer, ServerReadError } from '@/api/server-read-error';
import { EmptyState } from '@/components/ui/empty-state';
import { useSession } from '@/stores/session';

import { SignInAgainState } from './sign-in-again';

/** Recovery for a gated read whose /server check was refused. A refused resource keeps
 * its own error handling, and a proxy's refusal leaves its sign-in with AudioSilo alone,
 * unless that sign-in has ended too: then signing in again comes first, as on the shell's
 * banners (`useProxyRefused`). `onReconnect`: see `SignInAgainState` (a dialog closes). */
export function serverRefusalState(
  error: unknown,
  connectionId: string | undefined,
  onReconnect?: () => void,
) {
  const refusal =
    error instanceof ServerReadError && connectionId
      ? refusedServer(connectionId, error.cause)
      : undefined;
  return refusal ? <ServerRefusal {...refusal} onReconnect={onReconnect} /> : null;
}

/** `serverRefusalState` for a dialog's own read, which also takes the server's 401 on that
 * read: a revoked token. `/server` answers anyone, so its check never refuses one, and a
 * Retry could never work; signing in again (with the dialog closed first) can. */
export function readRefusalState(
  error: unknown,
  connectionId: string | undefined,
  onReconnect?: () => void,
) {
  if (connectionId && isSignedOutError(error)) {
    return <ServerRefusal connectionId={connectionId} proxy={false} onReconnect={onReconnect} />;
  }
  return serverRefusalState(error, connectionId, onReconnect);
}

/** One recovery per refused server, on a page that reads every server. */
export function ServerRefusals({ refusals }: { refusals: readonly RefusedServer[] }) {
  return refusals.map((r) => <ServerRefusal key={r.connectionId} {...r} />);
}

/** A refused server's recovery: signing in again, or while only a proxy in front of it turns
 * the device away, the proxy's notice with Retry, which asks the server's `/server` again (the
 * gated reads follow once it answers, fe#461). */
export function ServerRefusal({
  connectionId,
  proxy,
  onReconnect,
}: RefusedServer & { onReconnect?: () => void }) {
  const { t } = useTranslation();
  // The app's query client (read without throwing: a surface rendered outside one, as in a
  // component test, has nothing to ask again).
  const qc = useContext(QueryClientContext);
  const connection = useSession((s) => s.connections.find((c) => c.id === connectionId));
  if (!connection) return null;
  if (proxy && !connection.needsReconnect) {
    return (
      <EmptyState
        icon="key"
        title={t('proxyHeaders.refusedRetry', { name: connection.name })}
        action={
          qc && {
            label: t('common.retry'),
            onPress: () => void qc.refetchQueries({ queryKey: qk.server(connectionId) }),
          }
        }
      />
    );
  }
  return <SignInAgainState connection={connection} compact onReconnect={onReconnect} />;
}
