import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { useCid } from '@/api/provider';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Icon } from '@/components/ui/icon';
import { ErrorNote } from '@/components/ui/query-state';
import { Text } from '@/components/ui/text';
import { useServerAway } from '@/lib/server-away';
import { cn } from '@/lib/utils';
import type { Connection } from '@/stores/session';
import { useThemeColors } from '@/theme/use-theme-colors';

import { OfflineState } from './offline-state';
import { ServerAwayState } from './server-away';
import { signInAgainCopy } from './sign-in-again-copy';
import { reconnectConnection, useSignedOutConnections } from './reconnect-banner';

export { useSignedOutConnections } from './reconnect-banner';

/** `cid`'s connection while it needs signing in again (else undefined): a page of that
 * server whose load failed shows `SignInAgainState` for it, not an error with a Retry
 * that cannot work (CONNECT-03). */
export function useSignedOutConnection(cid: string | undefined): Connection | undefined {
  return useSignedOutConnections().find((c) => c.id === cid);
}

/** A page's load error for `cid`'s server: the sign-in state while that server needs
 * signing in again (CONNECT-03), else `message` with its Retry. `cid` is resolved as the
 * page's own reads resolve theirs (`useCid`): a route scope of '' (a link without
 * `?connection=`) is the default server. `className` styles the sign-in card only.
 * `offline` is the page's offline hint while its read waits for the network or failed
 * without one (`useUnreadQuery`): the offline state then, with no Retry, but never in
 * place of the sign-in state (a signed-out refusal is decided first). `error`: the page's
 * read error; when it failed because the server isn't answering (`useServerAway`), it says
 * that, with no Retry either (fe#603); `kept` when the page shows its last copy above it. */
export function LoadFailedNote({
  cid,
  message,
  onRetry,
  className,
  offline,
  error,
  kept = false,
}: {
  cid: string | undefined;
  message: string;
  onRetry: () => void;
  className?: string;
  offline?: string;
  error?: unknown;
  kept?: boolean;
}) {
  const scoped = useCid(cid || undefined);
  const signedOut = useSignedOutConnection(scoped);
  const away = useServerAway(scoped, error);
  if (signedOut) return <SignInAgainState connection={signedOut} className={className} />;
  if (offline !== undefined) return <OfflineState hint={offline} />;
  if (away) return <ServerAwayState cid={scoped} kept={kept} className={className} />;
  return <ErrorNote message={message} onRetry={onRetry} />;
}

/** The first of `signedOut` whose list failed among `groups` (one per server): its
 * screen shows the sign-in state for it, not a load error or "no libraries". */
export function refusedConnection(
  signedOut: readonly Connection[],
  groups: readonly { connectionId: string; status: string }[],
): Connection | undefined {
  return signedOut.find((c) => groups.some((g) => g.connectionId === c.id && g.status === 'error'));
}

/**
 * The one state a screen shows for a connection that needs signing in again: "Sign in
 * again to <server>" with the Reconnect action (the banner's own flow,
 * `reconnectConnection`), never a Retry, in words that follow why (`signInAgainCopy`).
 * `compact`: a slim row for a panel (Up next); else a card in the page. `onReconnect`
 * runs first when Reconnect is pressed: a dialog closes itself there, so the sign-in
 * page is not opened under it.
 */
export function SignInAgainState({
  connection,
  compact = false,
  className,
  onReconnect,
}: {
  connection: Connection;
  compact?: boolean;
  className?: string;
  onReconnect?: () => void;
}) {
  const { t } = useTranslation();
  const themed = useThemeColors();
  const { title, hint } = signInAgainCopy(connection, t);
  const action = t('reconnect.connect.heading');
  const reconnect = () => {
    onReconnect?.();
    void reconnectConnection(connection);
  };
  if (compact) {
    return (
      <View
        role="alert"
        className={cn('flex-row items-center gap-2 rounded-xl bg-muted px-3 py-2.5', className)}
      >
        <Icon name="server" size={13} color={themed.brand} />
        <Text variant="caption" className="flex-1">
          {title}
        </Text>
        <Button size="sm" variant="outline" title={action} onPress={reconnect} />
      </View>
    );
  }
  return (
    <EmptyState
      variant="card"
      icon="server"
      title={title}
      hint={hint}
      action={{ label: action, onPress: reconnect }}
      className={className}
    />
  );
}
